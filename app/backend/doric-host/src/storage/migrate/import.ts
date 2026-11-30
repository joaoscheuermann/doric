// Packs the walk's rows into `storage/v2.Import` calls (spec "Persisted data",
// "The copy" steps 9 and 10; plan Q7, Q8). Each call holds the records of one
// owner, at most `maxRecords` records and about `maxBytes` of values. Each is
// read back by `verifyCall` before the next row is taken, so at most one
// call is in memory.

import {
  create,
  type DescFile,
  type FileRegistry,
  getOption,
  hasOption,
  type MessageInitShape,
  toBinary,
} from '@bufbuild/protobuf';
import { FileDescriptorSetSchema } from '@bufbuild/protobuf/wkt';
import { type Client, ConnectError } from '@connectrpc/connect';
import { closure, fromConnectError, isContractError } from 'bundle/contracts';
import {
  storage_type as storageTypeOption,
  stream_entry as streamEntryOption,
} from 'bundle/contracts/gen/doric/platform/v1/options_pb.js';
import type {
  ImportRequestSchema,
  ImportResponse,
  StorageService,
} from 'bundle/contracts/gen/doric/storage/v2/storage_pb.js';
import { type LayoutCounts, LayoutCountsSchema } from 'bundle/platform';

import type { LegacyDeclaredType } from '../legacy/read.js';
import { credentialType, type StoredMessages } from '../persisted-json.js';
import { bytewise, type FailedRow, type WalkedRow } from './source.js';
import { type SentRecord, verifyCall } from './verify.js';

/** The owner of every blob (spec "The copy" step 9). */
export const blobOwner = 'runtime';

/** The text of `name` before its first `.`. */
const namespaceOf = (name: string): string => name.slice(0, name.indexOf('.'));

/**
 * The bundle id whose prefix holds `row`:
 * - for a document, the type's namespace, which is the text before the first
 *   `.` (`runtime.thread/v1` → `runtime`);
 * - for a credential, `core`, the namespace of `core.credential/v1`;
 * - for a stream, an entry or a truncation, the text of the stream before its
 *   first `.` (`runtime.thread.events/<id>` → `runtime`);
 * - for a blob, `blobOwner`.
 *
 * Pure. Every walked row has a `.` in its type or stream, because its type or
 * prefix matched a staged message.
 */
export const rowOwner = (row: WalkedRow): string => {
  switch (row.kind) {
    case 'document':
      return namespaceOf(row.row.type);
    case 'credential':
      return namespaceOf(credentialType);
    case 'stream':
    case 'entry':
    case 'truncation':
      return namespaceOf(row.row.stream);
    case 'blob':
      return blobOwner;
  }
};

/**
 * The binary `google.protobuf.FileDescriptorSet` an owner's first `Import`
 * sends in `ImportStart` (plan Q8). It holds the files of `registry` that
 * declare a message with `(storage_type).type` of namespace `owner`, or with
 * `(stream_entry).prefix` starting with `` `${owner}.` ``, together with every
 * file they import (`closure`), imports first.
 *
 * It returns an empty array when no file qualifies (an empty set registers
 * nothing). Pure: the same registry and owner give the same bytes, so the
 * bundle's first `Register` after the migration finds the same hash.
 */
export const importDescriptorSet = (
  registry: FileRegistry,
  owner: string,
): Uint8Array => {
  const files = new Set<DescFile>();

  for (const desc of registry) {
    if (desc.kind !== 'message') continue;

    const owned =
      (hasOption(desc, storageTypeOption) &&
        namespaceOf(getOption(desc, storageTypeOption).type) === owner) ||
      (hasOption(desc, streamEntryOption) &&
        getOption(desc, streamEntryOption).prefix.startsWith(`${owner}.`));

    if (owned) files.add(desc.file);
  }

  if (files.size === 0) return new Uint8Array();

  return toBinary(
    FileDescriptorSetSchema,
    create(FileDescriptorSetSchema, {
      file: closure(files).map((file) => file.proto),
    }),
  );
};

/** One index, normalized for comparison. */
interface NormalIndex {
  readonly name: string;
  readonly fields: readonly string[];
  readonly unique: boolean;
}

/** `indexes` normalized, sorted by name, as JSON. */
const indexesJson = (indexes: readonly NormalIndex[]): string =>
  JSON.stringify(
    [...indexes]
      .sort((left, right) => bytewise(left.name, right.name))
      .map(({ name, fields, unique }) => ({ name, fields, unique })),
  );

/** 1.x's `indexes` normalized, or `undefined` when it is not of that shape. */
const legacyIndexes = (value: unknown): readonly NormalIndex[] | undefined => {
  if (!Array.isArray(value)) return undefined;

  const indexes: NormalIndex[] = [];

  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return undefined;
    }

    const { name, fields, unique } = item as Record<string, unknown>;

    if (
      typeof name !== 'string' ||
      !Array.isArray(fields) ||
      !(fields as unknown[]).every((field) => typeof field === 'string') ||
      (unique !== undefined && typeof unique !== 'boolean')
    ) {
      return undefined;
    }

    indexes.push({
      name,
      fields: fields as string[],
      unique: unique === true,
    });
  }

  return indexes;
};

/**
 * The report lines of the `storage_type` rows whose indexes differ from the
 * descriptors' (spec step 8; plan Q10), in `declared` order:
 * `indexes differ <type>: 1.x <json>; descriptors <json>`.
 *
 * Each side is normalized to `[{ "name", "fields", "unique" }]`, sorted by
 * `name` bytewise, with `unique` a boolean (absent is `false`), and written
 * with `JSON.stringify`. The descriptors' side is the `(storage_type)`
 * option's `indexes` of `messages.types.get(type)`, or the word `none` when no
 * message declares the type; such a type always gets a line. A 1.x
 * `indexes` that is not an array of that shape is written as
 * `JSON.stringify` of the value as read, and differs. Pure.
 */
export const indexDifferences = (
  declared: readonly LegacyDeclaredType[],
  messages: StoredMessages,
): readonly string[] =>
  declared.flatMap(({ type, indexes }) => {
    const legacy = legacyIndexes(indexes);
    const left =
      legacy === undefined ? JSON.stringify(indexes) : indexesJson(legacy);
    const schema = messages.types.get(type);
    const right =
      schema === undefined
        ? 'none'
        : indexesJson(
            getOption(schema, storageTypeOption).indexes.map((index) => ({
              name: index.name,
              fields: index.fields,
              unique: index.unique ?? false,
            })),
          );

    return schema !== undefined && legacy !== undefined && left === right
      ? []
      : [`indexes differ ${type}: 1.x ${left}; descriptors ${right}`];
  });

/**
 * An `Import` that the engine refused: its `ContractError`, mapped to the row
 * it names through its `details` (S87a, contracts §4).
 * - `type` and `id`: `what` is the type and `key` the id. This covers
 *   `unique_conflict`, which names the imported document, `unknown_type`,
 *   `indexKey`, and index values.
 * - `stream` and `sequence`: `what` is the stream and `key` the sequence in
 *   decimal.
 * - `stream` alone (a head or a mark): `what` is the stream and `key` is `0`.
 * - `hash`: `what` is `blob` and `key` is the hash.
 * - none of these: `what` is `` `${owner}/` `` and `key` is `Import`.
 *
 * `failure.error` is `` `${message} (${code})` ``, e.g.
 * `… (unique_conflict)`. `message` is `` `${what} ${key}: ${error}` ``, as for
 * `RowFailure`.
 */
export class ImportFailure extends Error {
  readonly failure: FailedRow;
  /** The `ContractError` code, e.g. `unique_conflict`. */
  readonly code: string;

  constructor(failure: FailedRow, code: string) {
    super(`${failure.what} ${failure.key}: ${failure.error}`);
    this.failure = failure;
    this.code = code;
  }
}

/** The row a refusal's `details` names (see {@link ImportFailure}). */
const namedRow = (
  details: unknown,
  owner: string,
): { readonly what: string; readonly key: string } => {
  const fields =
    typeof details === 'object' && details !== null
      ? (details as Record<string, unknown>)
      : {};
  const { type, id, stream, sequence, hash } = fields;

  if (typeof type === 'string' && typeof id === 'string') {
    return { what: type, key: id };
  }

  if (typeof stream === 'string') {
    return {
      what: stream,
      key:
        typeof sequence === 'number' || typeof sequence === 'string'
          ? String(sequence)
          : '0',
    };
  }

  if (typeof hash === 'string') return { what: 'blob', key: hash };

  return { what: `${owner}/`, key: 'Import' };
};

/** The options of an {@link Importer}. */
export interface ImporterOptions {
  /** `storage/v2` as `doric`: `import`, then `inspect` for the read-back. A test wraps it (Y7, Y8). */
  readonly storage: Client<typeof StorageService>;
  /** The staged registry, for `importDescriptorSet`. */
  readonly registry: FileRegistry;
  /** The most records of one call; 500. */
  readonly maxRecords?: number;
  /** The value bytes after which a call is sent; 33,554,432. */
  readonly maxBytes?: number;
}

type ImportItem = MessageInitShape<typeof ImportRequestSchema>;

/** The most bytes of one chunk. */
const chunkBytes = 1_048_576;

/** The call being filled. */
interface OpenCall {
  readonly owner: string;
  readonly items: ImportItem[];
  readonly records: SentRecord[];
  readonly truncated: Set<string>;
  bytes: number;
}

/** One row as the items it sends. */
interface Packed {
  readonly owner: string;
  readonly item: ImportItem;
  readonly record: SentRecord;
  /** The value that follows the item in chunks, if any. */
  readonly value?: Uint8Array;
}

/** `row` as one record of a call. */
const pack = (row: WalkedRow): Packed => {
  const owner = rowOwner(row);

  switch (row.kind) {
    case 'document':
    case 'credential': {
      const type = row.kind === 'document' ? row.row.type : credentialType;
      const { id, updatedAt } = row.row;
      const bytes = row.converted.bytes;

      return {
        owner,
        item: {
          item: {
            case: 'document',
            value: {
              type,
              id,
              revision: row.kind === 'document' ? row.row.revision : 1,
              updatedAt: updatedAt.toISOString(),
            },
          },
        },
        record: { kind: 'document', type, id, bytes },
        value: bytes,
      };
    }
    case 'entry': {
      const { stream, sequence, createdAt } = row.row;
      const bytes = row.converted.bytes;

      return {
        owner,
        item: {
          item: {
            case: 'entry',
            value: { stream, sequence, createdAt: createdAt.toISOString() },
          },
        },
        record: { kind: 'entry', stream, sequence, bytes },
        value: bytes,
      };
    }
    case 'stream': {
      const { stream, lastSequence } = row.row;

      return {
        owner,
        item: { item: { case: 'streamHead', value: { stream, lastSequence } } },
        record: { kind: 'streamHead', stream },
      };
    }
    case 'truncation': {
      const { stream, afterSequence, atSequence } = row.row;

      return {
        owner,
        item: {
          item: {
            case: 'truncation',
            value: { stream, afterSequence, atSequence },
          },
        },
        record: { kind: 'truncation', stream },
      };
    }
    case 'blob': {
      const { hash, bytes } = row.row;

      return {
        owner,
        item: { item: { case: 'blob', value: { hash } } },
        record: { kind: 'blob', hash },
        value: bytes,
      };
    }
  }
};

/**
 * Turns walked rows into `Import` calls. Rows must come in walk order
 * (`walkSource`'s `visit`). Each row becomes one record under `rowOwner(row)`:
 * - a document becomes `ImportDocument { type, id, revision, updatedAt }`;
 * - a credential becomes `ImportDocument { type: core.credential/v1, id,
 *   revision: 1, updatedAt }`;
 * - a stream becomes `ImportStreamHead { stream, lastSequence }`;
 * - an entry becomes `ImportEntry { stream, sequence, createdAt }`;
 * - a truncation becomes `ImportTruncation { stream, afterSequence, atSequence }`;
 * - a blob becomes `ImportBlob { hash }`.
 *
 * Times are `toISOString()`. A document, entry or blob is followed by its
 * bytes (`converted.bytes`, or the blob's `bytes`) in chunks of at most
 * 1,048,576 bytes, and a document with empty bytes has no chunk.
 *
 * A call is the records of one owner. Its `ImportStart` carries
 * `importDescriptorSet(registry, owner)` on that owner's first call and an
 * empty set afterwards. The open call is sent first, and the row starts a new
 * call, when any of these holds:
 * - the row's owner differs from the call's;
 * - the call holds `maxRecords` records;
 * - the call's value bytes plus the row's would pass `maxBytes` (a row larger
 *   than `maxBytes` goes alone);
 * - the row is a truncation of a stream that already has one in the call (Q7).
 *
 * After each `storage.import` it calls `verifyCall` with what it sent and the
 * response, and it drops the call before taking the next row.
 *
 * Failure: a `ContractError` from `import` (a `ConnectError` through
 * `fromConnectError`) rejects with `ImportFailure`, and `verifyCall`'s
 * `VerifyError` passes through. Any other error passes through unchanged.
 * After a rejection the `Importer` is unusable.
 */
export class Importer {
  readonly #storage: Client<typeof StorageService>;
  readonly #registry: FileRegistry;
  readonly #maxRecords: number;
  readonly #maxBytes: number;
  readonly #started = new Set<string>();
  readonly #counts = new Map<
    string,
    { documents: number; entries: number; blobs: number }
  >();
  #open: OpenCall | undefined;

  constructor(options: ImporterOptions) {
    this.#storage = options.storage;
    this.#registry = options.registry;
    this.#maxRecords = options.maxRecords ?? 500;
    this.#maxBytes = options.maxBytes ?? 33_554_432;
  }

  /** Adds one walked row; it may send and verify the open call first. */
  async add(row: WalkedRow): Promise<void> {
    const packed = pack(row);
    const size = packed.value?.length ?? 0;
    const open = this.#open;

    if (
      open !== undefined &&
      (open.owner !== packed.owner ||
        open.records.length >= this.#maxRecords ||
        open.bytes + size > this.#maxBytes ||
        (packed.record.kind === 'truncation' &&
          open.truncated.has(packed.record.stream)))
    ) {
      await this.#send();
    }

    const call: OpenCall = this.#open ?? {
      owner: packed.owner,
      items: [],
      records: [],
      truncated: new Set(),
      bytes: 0,
    };

    this.#open = call;

    call.items.push(packed.item);

    if (packed.value !== undefined) {
      for (let at = 0; at < packed.value.length; at += chunkBytes) {
        call.items.push({
          item: {
            case: 'chunk',
            value: packed.value.subarray(at, at + chunkBytes),
          },
        });
      }
    }

    call.records.push(packed.record);
    call.bytes += size;

    if (packed.record.kind === 'truncation') {
      call.truncated.add(packed.record.stream);
    }
  }

  /**
   * Sends and verifies the open call, if any, and answers the sums of every
   * call's `ImportResponse` per owner: `documents`, `entries` and `blobs`
   * (blobs already stored included). Owners with no call are absent. Call it
   * once, after the last `add`.
   */
  async finish(): Promise<ReadonlyMap<string, LayoutCounts>> {
    await this.#send();

    return new Map(
      [...this.#counts].map(([owner, counts]) => [
        owner,
        create(LayoutCountsSchema, counts),
      ]),
    );
  }

  /** Sends the open call, verifies it, adds its counts, and drops it. */
  async #send(): Promise<void> {
    const call = this.#open;

    if (call === undefined) return;

    this.#open = undefined;

    const { owner, items } = call;
    const descriptorSet = this.#started.has(owner)
      ? new Uint8Array()
      : importDescriptorSet(this.#registry, owner);

    this.#started.add(owner);

    async function* requests(): AsyncGenerator<ImportItem> {
      yield { item: { case: 'start', value: { owner, descriptorSet } } };
      yield* items;
    }

    let response: ImportResponse;

    try {
      response = await this.#storage.import(requests());
    } catch (error) {
      const contract =
        error instanceof ConnectError ? fromConnectError(error) : error;

      if (!isContractError(contract)) throw error;

      const { what, key } = namedRow(contract.details, owner);

      throw new ImportFailure(
        { what, key, error: `${contract.message} (${contract.code})` },
        contract.code,
      );
    }

    await verifyCall(this.#storage, { owner, records: call.records }, response);

    const counts = this.#counts.get(owner) ?? {
      documents: 0,
      entries: 0,
      blobs: 0,
    };

    counts.documents += response.documents;
    counts.entries += response.entries;
    counts.blobs += response.blobs;
    this.#counts.set(owner, counts);
  }
}
