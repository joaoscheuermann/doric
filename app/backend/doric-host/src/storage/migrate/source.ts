// The walk over a 1.x database (spec "Persisted data": `check-source` runs
// steps 3, 4 and the conversion of step 6). It reads every row once and
// converts it. It writes nothing and starts no bundle. `check-source` (S86)
// prints its report. `copy` (S87) reuses the walk.

import { createHash } from 'node:crypto';

import type {
  LegacyBlob,
  LegacyCredential,
  LegacyDocument,
  LegacyEntry,
  LegacySource,
  LegacyStream,
  LegacyTruncation,
} from '../legacy/read.js';
import {
  ConversionError,
  type Converted,
  convertCredential,
  convertDocument,
  convertEntry,
  credentialType,
  type StoredMessages,
  streamPrefix,
} from '../persisted-json.js';
import { type Cut, documentLimit, fitEntry } from './cut.js';

/** One key a conversion dropped. */
export interface DroppedKey {
  /** The document's type, or the entry's stream (the full stream name, not the prefix). */
  readonly at: string;
  /** The document's id, or the entry's sequence in decimal. */
  readonly key: string;
  /** One path of `Converted.dropped`. */
  readonly path: string;
}

/** One row that does not convert. */
export interface FailedRow {
  /**
   * The document's type (`core.credential/v1` for a credential), the entry's
   * full stream name, or `'blob'`.
   */
  readonly what: string;
  /** The document's or credential's id, the entry's sequence in decimal, or the blob's hash. */
  readonly key: string;
  /**
   * One line: `ConversionError.message`, followed by ` at <path>` when the
   * error has a `path`; for a blob, `bytes hash to sha256:<hex>`.
   */
  readonly error: string;
}

/** One cut of one entry, with the entry's key. */
export interface CutRecord extends Cut {
  /** The entry's full stream name, e.g. `runtime.thread.events/<id>`. */
  readonly stream: string;
  /** The entry's sequence. */
  readonly sequence: number;
}

/** What the walk found. Counts cover only rows that converted. */
export interface SourceReport {
  /** Converted documents per type; converted credentials count under `core.credential/v1`. */
  readonly types: ReadonlyMap<string, number>;
  /**
   * Per stream prefix: the `storage_stream` rows whose stream has that
   * prefix, and the entries that converted. A stream with no prefix is not
   * counted, and each of its entries is a `FailedRow`.
   */
  readonly streams: ReadonlyMap<
    string,
    { readonly streams: number; readonly entries: number }
  >;
  /** Blobs whose bytes hash to their key. */
  readonly blobs: number;
  /** Every dropped key, in walk order: documents, credentials, entries. */
  readonly dropped: readonly DroppedKey[];
  /**
   * Every row that does not convert, in walk order: documents, credentials,
   * entries, blobs. It is empty when every row converts. Without `failFast`
   * the walk never stops at a failure (Q4).
   */
  readonly failures: readonly FailedRow[];
  /**
   * Every cut of an entry that converted, in walk order (by stream, then
   * sequence), an entry's `output` cut before its `event` cut. An entry that
   * fails records no cut. It is empty when no entry was cut.
   */
  readonly cuts: readonly CutRecord[];
}

/**
 * One row that converted, as `walkSource` hands it to `visit`, in walk order:
 * documents, credentials, streams, entries, blobs, then truncation marks.
 */
export type WalkedRow =
  /** A document within `documentLimit`. */
  | {
      readonly kind: 'document';
      readonly row: LegacyDocument;
      readonly converted: Converted;
    }
  /** A credential as a `core.credential/v1` document within `documentLimit`. */
  | {
      readonly kind: 'credential';
      readonly row: LegacyCredential;
      readonly converted: Converted;
    }
  /** A `storage_stream` row whose stream has a prefix. */
  | {
      readonly kind: 'stream';
      readonly row: LegacyStream;
      readonly prefix: string;
    }
  /** An entry after `fitEntry`: its `converted.bytes` is at most `eventLimit`. */
  | {
      readonly kind: 'entry';
      readonly row: LegacyEntry;
      readonly converted: Converted & { readonly prefix: string };
    }
  /** A blob whose bytes hash to its key. */
  | { readonly kind: 'blob'; readonly row: LegacyBlob }
  /**
   * A `storage_truncation` row whose stream has a prefix
   * (`streamPrefix(messages, row.stream)`). It needs no conversion: its three
   * numbers are imported as they are.
   */
  | {
      readonly kind: 'truncation';
      readonly row: LegacyTruncation;
      readonly prefix: string;
    };

/**
 * The first failing row of a `failFast` walk. `message` is the row's report
 * line without its `failed ` prefix: `<what> <key>: <error>`. `report` is the
 * walk up to and including that row: its `failures` holds exactly `failure`,
 * and its counts, `dropped` and `cuts` cover the rows before it.
 */
export class RowFailure extends Error {
  readonly failure: FailedRow;
  readonly report: SourceReport;

  constructor(failure: FailedRow, report: SourceReport) {
    super(`${failure.what} ${failure.key}: ${failure.error}`);
    this.failure = failure;
    this.report = report;
  }
}

/**
 * The key of the failure of a `storage_stream` row whose stream has no
 * prefix: no entry has sequence 0, so it never shares an entry's key.
 */
const streamRowKey = '0';

/** The failure text of `error`, on one line (`FailedRow.error`). */
const errorText = (error: unknown): string => {
  const text =
    error instanceof ConversionError && error.path !== undefined
      ? `${error.message} at ${error.path}`
      : error instanceof Error
        ? error.message
        : String(error);

  return text.replace(/\s*\n\s*/g, '; ');
};

/**
 * Reads, through `source`, every document (by type, id), credential (by id),
 * stream, entry (by stream, sequence), blob (by hash) and truncation mark (by
 * stream, position), in that order, and converts each as `checkSource` did in
 * S86, with the size limits of S87b.
 *
 * A truncation mark is visited when its stream has a prefix. A mark whose
 * stream has none is skipped. It is not a failure, because that stream's
 * `storage_stream` row already failed (key `0`). Marks change no count, no
 * `dropped` and no `cuts` of the report.
 *
 * After each conversion it applies the size limits (`migrate/cut.ts`):
 * - a document or credential whose `converted.bytes` is over `documentLimit`
 *   fails with `The document is <n> bytes, over 16777216.` (`what` the type,
 *   `core.credential/v1` for a credential; `key` the id);
 * - an entry goes through `fitEntry`: its cuts are recorded in `cuts` with the
 *   entry's stream and sequence, and its stops fail the entry (`what` the
 *   stream, `key` the sequence in decimal) with `fitEntry`'s message.
 *
 * A row that fails is not counted, records no dropped key and no cut, and is
 * not visited. A row that converts records its dropped keys (as in S86) and
 * its cuts, is counted, and is then passed to `visit`, which is awaited before
 * the next row is read. `visit` sees rows in walk order and sees each row once.
 *
 * Without `failFast`, every failure is collected in `failures` and the walk
 * goes on (`check-source`). With `failFast`, the first failure rejects with
 * `RowFailure`, and no later row is read (`copy`).
 *
 * It does not check migrations (the caller runs `source.missingMigrations()`
 * first) and does not close `source`. It rejects with the reader's error when
 * a read fails, and with `visit`'s error when `visit` rejects; neither is
 * recorded as a failed row. Nothing it does writes; `visit` may.
 */
export const walkSource = async (input: {
  readonly source: LegacySource;
  readonly messages: StoredMessages;
  readonly visit?: (row: WalkedRow) => Promise<void>;
  readonly failFast?: boolean;
}): Promise<SourceReport> => {
  const { source, messages, failFast = false } = input;
  const visit = input.visit ?? (() => Promise.resolve());
  const types = new Map<string, number>();
  const streams = new Map<string, { streams: number; entries: number }>();
  const dropped: DroppedKey[] = [];
  const cuts: CutRecord[] = [];
  const failures: FailedRow[] = [];
  let blobs = 0;

  /** Records `failure`; with `failFast`, rejects with it instead. */
  const fail = (failure: FailedRow): void => {
    if (failFast) {
      throw new RowFailure(failure, {
        types: new Map(types),
        streams: new Map(
          [...streams].map(([prefix, counts]) => [prefix, { ...counts }]),
        ),
        blobs,
        dropped: [...dropped],
        cuts: [...cuts],
        failures: [failure],
      });
    }

    failures.push(failure);
  };

  /** Runs `convert`; records its dropped keys and cuts, or its failure. */
  const attempt = <T extends Converted>(
    at: string,
    key: string,
    convert: () => { readonly converted: T; readonly cuts: readonly Cut[] },
  ): T | undefined => {
    let result: { readonly converted: T; readonly cuts: readonly Cut[] };

    try {
      result = convert();
    } catch (error) {
      fail({ what: at, key, error: errorText(error) });

      return undefined;
    }

    for (const path of result.converted.dropped) {
      dropped.push({ at, key, path });
    }

    for (const cut of result.cuts) {
      cuts.push({ ...cut, stream: at, sequence: Number(key) });
    }

    return result.converted;
  };

  /** `converted` within `documentLimit`, without cuts; throws `ConversionError` over it. */
  const fitDocument = (
    converted: Converted,
  ): { readonly converted: Converted; readonly cuts: readonly Cut[] } => {
    if (converted.bytes.length > documentLimit) {
      throw new ConversionError(
        `The document is ${converted.bytes.length} bytes, over ${documentLimit}.`,
      );
    }

    return { converted, cuts: [] };
  };

  const count = (type: string): void => {
    types.set(type, (types.get(type) ?? 0) + 1);
  };

  const streamCount = (prefix: string) => {
    const counts = streams.get(prefix) ?? { streams: 0, entries: 0 };

    streams.set(prefix, counts);

    return counts;
  };

  for await (const row of source.documents()) {
    const { type, id, value } = row;
    const converted = attempt(type, id, () =>
      fitDocument(convertDocument(messages, type, id, value)),
    );

    if (converted !== undefined) {
      count(type);
      await visit({ kind: 'document', row, converted });
    }
  }

  for await (const row of source.credentials()) {
    const converted = attempt(credentialType, row.id, () =>
      fitDocument(convertCredential(messages, row)),
    );

    if (converted !== undefined) {
      count(credentialType);
      await visit({ kind: 'credential', row, converted });
    }
  }

  for await (const row of source.streams()) {
    const { stream } = row;
    const prefix = streamPrefix(messages, stream);

    if (prefix === undefined) {
      fail({
        what: stream,
        key: streamRowKey,
        error: `No stream_entry message declares a prefix of ${stream}.`,
      });
    } else {
      streamCount(prefix).streams += 1;
      await visit({ kind: 'stream', row, prefix });
    }
  }

  for await (const row of source.entries()) {
    const { stream, sequence, value } = row;
    const converted = attempt(stream, String(sequence), () =>
      fitEntry(messages, convertEntry(messages, stream, value)),
    );

    if (converted !== undefined) {
      streamCount(converted.prefix).entries += 1;
      await visit({ kind: 'entry', row, converted });
    }
  }

  for await (const row of source.blobs()) {
    const { hash, bytes } = row;
    const actual = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

    if (actual === hash) {
      blobs += 1;
      await visit({ kind: 'blob', row });
    } else {
      fail({
        what: 'blob',
        key: hash,
        error: `bytes hash to ${actual}`,
      });
    }
  }

  for await (const row of source.truncations()) {
    const prefix = streamPrefix(messages, row.stream);

    if (prefix !== undefined) await visit({ kind: 'truncation', row, prefix });
  }

  return { types, streams, blobs, dropped, cuts, failures };
};

/**
 * `walkSource` without `visit` and without `failFast`: it resolves with the
 * report whatever rows fail, and rejects only with the reader's error. No call
 * writes.
 */
export const checkSource = (input: {
  readonly source: LegacySource;
  readonly messages: StoredMessages;
}): Promise<SourceReport> =>
  walkSource({ source: input.source, messages: input.messages });

/** Bytewise order of two strings (their UTF-8 bytes). */
export const bytewise = (left: string, right: string): number =>
  Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));

/**
 * The report's lines (S86's Q8, S87's Q10), without newlines, in this order:
 * 1. `<type>: <n> documents`, one per key of `types`, in bytewise order.
 * 2. `<prefix>: <s> streams, <n> entries`, one per key of `streams`, in
 *    bytewise order.
 * 3. `blobs: <n>`.
 * 4. `dropped <at> <key> <path>`, one per `dropped` item, in its order.
 * 5. One per `cuts` item, in its order:
 *    - `cut output <stream> <sequence>: <from> characters` for an `output` cut;
 *    - `cut event <stream> <sequence>: <from> bytes to <to> bytes` for an
 *      `event` cut.
 * 6. `tool outputs cut: <n>`, `n` the `output` cuts; always printed, `0`
 *    included.
 * 7. `events cut: <n>`, `n` the `event` cuts; always printed, `0` included.
 * 8. `failed <what> <key>: <error>`, one per `failures` item, in its order.
 * 9. The last line: `ending` when given; otherwise S86's,
 *    `Every 1.x row converts; nothing was written.` when `failures` is empty,
 *    or else `<failures.length> rows do not convert; nothing was written.`.
 *
 * Numbers are decimal with no separators. It is pure and total.
 */
export const formatReport = (
  report: SourceReport,
  ending?: string,
): readonly string[] => [
  ...[...report.types.keys()]
    .sort(bytewise)
    .map((type) => `${type}: ${report.types.get(type) ?? 0} documents`),
  ...[...report.streams.entries()]
    .sort(([left], [right]) => bytewise(left, right))
    .map(
      ([prefix, { streams, entries }]) =>
        `${prefix}: ${streams} streams, ${entries} entries`,
    ),
  `blobs: ${report.blobs}`,
  ...report.dropped.map(({ at, key, path }) => `dropped ${at} ${key} ${path}`),
  ...report.cuts.map(({ kind, stream, sequence, from, to }) =>
    kind === 'output'
      ? `cut output ${stream} ${sequence}: ${from} characters`
      : `cut event ${stream} ${sequence}: ${from} bytes to ${to} bytes`,
  ),
  `tool outputs cut: ${report.cuts.filter(({ kind }) => kind === 'output').length}`,
  `events cut: ${report.cuts.filter(({ kind }) => kind === 'event').length}`,
  ...report.failures.map(
    ({ what, key, error }) => `failed ${what} ${key}: ${error}`,
  ),
  ending ??
    (report.failures.length === 0
      ? 'Every 1.x row converts; nothing was written.'
      : `${report.failures.length} rows do not convert; nothing was written.`),
];
