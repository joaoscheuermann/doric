// The JSON edge of the `storage/v2` client (spec
// `docs/designs/grpc-processes.md`, T4.29): a store's JSON values mapped to
// and from the messages its files declare, and today's `storage/v1` shape over
// a `storage/v2` `Storage`. No top-level side effects: `core` and `postgres`
// import the storage entry. The codec is in `json/codec.ts`, the storage in
// `json/storage.ts`.

import type { DescMessage, MessageShape } from '@bufbuild/protobuf';
import type { CallArg } from 'bundle/contracts';

import type {
  CommitResult,
  DocumentKey,
  StorageHealth,
  StorageQuery,
  StreamRead,
  TruncationMark,
} from './types.js';

/** Maps a store's JSON value to and from one message. */
export interface JsonCodec<Desc extends DescMessage = DescMessage> {
  readonly schema: Desc;
  /**
   * Nests each flat union into its oneof case: a oneof with the
   * `(doric.platform.v1.oneof).discriminator` option D; the value of D names
   * the case by its proto field name; the object's keys that are not fields
   * of the parent message move under the case. Removes keys whose value is
   * `null` or `undefined`, except a `null` in a `google.protobuf.Value`
   * field. Never enters `Value`/`Struct`/`ListValue`. Then
   * `fromJson(schema, json, { ignoreUnknownFields: dropped !== undefined })`.
   * An unknown key is `ContractError('invalid_input', …, { path })`, or, with
   * `dropped`, left out and its path pushed. A discriminator naming no case
   * is `invalid_input` with the discriminator's path. Any other `fromJson`
   * failure is `invalid_input` carrying protobuf-es's message. Paths are
   * dotted JSON names of the store's flat JSON, with `[]` after a repeated
   * field.
   */
  toMessage(value: unknown, dropped?: string[]): MessageShape<Desc>;
  /**
   * `toJson(schema, message, { alwaysEmitImplicit: true })`, then flattens
   * each discriminated oneof back (case keys move up, D = case name), then
   * writes `null` at each absent `nullFields` path.
   */
  fromMessage(message: MessageShape<Desc>): unknown;
}

/** The codecs of a store's JSON values. */
export interface JsonCodecs {
  /** By type id. */
  readonly types: Readonly<Record<string, JsonCodec>>;
  /** By stream prefix, `<owner>.<family>/`. */
  readonly streams: Readonly<Record<string, JsonCodec>>;
}

/**
 * A stored document with its value as JSON: what its type's codec answers
 * for the stored message (`JsonCodec.fromMessage`). The shape of
 * `storage/v1`'s `StoredDocument`, mutable as it was.
 */
export interface JsonStoredDocument {
  type: string;
  id: string;
  /** A whole number from 1, raised by each commit that writes the document. */
  revision: number;
  value: unknown;
}

/**
 * One page of a query, read from one snapshot. `cursor` is present exactly
 * when the list goes on, and continues the same query strictly after the
 * page's last document; its absence is the end of the list. A shorter page
 * never means the end by itself.
 */
export interface JsonStoragePage {
  items: JsonStoredDocument[];
  cursor?: string;
}

/** One stored stream entry with its value as JSON (its prefix's codec). */
export interface JsonStreamEntry {
  /** A whole number from 1, the stream's counter when it was appended. */
  sequence: number;
  value: unknown;
  /** ISO-8601 with milliseconds, UTC, set by the engine at commit. */
  createdAt: string;
}

/** One page of a stream read, its values as JSON. */
export interface JsonStreamPage {
  entries: JsonStreamEntry[];
  /** The stream's counter: it never decreases, even after a truncation. */
  lastSequence: number;
  /**
   * The marks with `afterSequence < request.afterSequence <= atSequence`:
   * the truncations that removed entries this reader may already hold.
   */
  truncations: TruncationMark[];
}

/**
 * One atomic batch with JSON values. It applies in this order, all or
 * nothing: expect, delete, put, dropStreams, truncate, append. Each
 * `put.value` must be accepted by its type's codec and each event by its
 * stream prefix's codec (`JsonCodec.toMessage`). An expected `revision` of
 * 0 means the document must not exist.
 */
export interface JsonCommitBatch {
  expect?: { type: string; id: string; revision: number }[];
  put?: { type: string; id: string; value: unknown }[];
  delete?: { type: string; id: string }[];
  truncate?: { stream: string; afterSequence: number };
  /** Each append holds at least one event. */
  append?: {
    stream: string;
    /** The stream's `lastSequence` the append expects; absent checks none. */
    expectedSequence?: number;
    events: unknown[];
  }[];
  /** Removes whole streams, their entries and truncation marks. */
  dropStreams?: string[];
}

/**
 * A bundle's storage with JSON values, as its stores use it (`jsonStorage`
 * over a `storage/v2` `Storage`). Every refusal is a `ContractError` of
 * `bundle/contracts`, never a `ConnectError`: a type or stream prefix with
 * no codec, or a value its codec refuses, is `invalid_input` before any
 * call; the engine's codes (`revision_conflict`, `sequence_conflict`,
 * `unique_conflict`, `limit_exceeded`, `not_owner`, …) pass through as it
 * answered them; a transport failure is `cancelled`, `deadline_exceeded` or
 * `unavailable` (`clientFailure`).
 */
export interface JsonStorage {
  /** The document at `key`, or `undefined` when it is absent. */
  get(
    key: DocumentKey,
    call?: CallArg,
  ): Promise<JsonStoredDocument | undefined>;
  /** One page of `query` (see `JsonStoragePage`). */
  query(query: StorageQuery, call?: CallArg): Promise<JsonStoragePage>;
  /** The entries of `request.stream` after `request.afterSequence`. */
  read(request: StreamRead, call?: CallArg): Promise<JsonStreamPage>;
  /** Applies `batch` atomically; answers once it is durable. */
  commit(batch: JsonCommitBatch, call?: CallArg): Promise<CommitResult>;
  /** The engine's measurements; the low-storage policy is the caller's. */
  health(call?: CallArg): Promise<StorageHealth>;
  /** Base64 bytes in, `sha256:<hex>` of the bytes out. */
  putBlob(bytes: string, call?: CallArg): Promise<{ hash: string }>;
  /** The blob's bytes as base64, or `undefined` when it is absent. */
  getBlob(hash: string, call?: CallArg): Promise<string | undefined>;
  /** Removes the blob; an absent or malformed hash is a no-op. */
  deleteBlob(hash: string, call?: CallArg): Promise<void>;
}

export { jsonCodec } from './json/codec.js';
export { jsonStorage } from './json/storage.js';
