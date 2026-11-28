// The JSON edge of the `storage/v2` client (spec
// `docs/designs/grpc-processes.md`, T4.29): a store's JSON values mapped to
// and from the messages its files declare, and today's `storage/v1` shape over
// a `storage/v2` `Storage`. No top-level side effects: `core` and `postgres`
// import the storage entry. The codec is in `json/codec.ts`, the storage in
// `json/storage.ts`.

import type { DescMessage, MessageShape } from '@bufbuild/protobuf';
import type { Storage as JsonStorageShape } from 'bundle/contracts';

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
 * Today's `storage/v1` `Storage` (`bundle/contracts` `basic/storage.ts`)
 * without `defineType`. S85a moves its JSON types here.
 */
export type JsonStorage = Omit<JsonStorageShape, 'defineType'>;

export { jsonCodec } from './json/codec.js';
export { jsonStorage } from './json/storage.js';
