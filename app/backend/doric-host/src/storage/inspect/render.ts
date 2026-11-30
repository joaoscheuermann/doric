// The inspection tool's reads and decodings (spec "The storage scripts"; plan
// Q8). It never decodes a key: the engine answers every key decoded
// (`InspectItem.prefix` and `tuple`), and the platform keeps one
// implementation of the layout (A79). It decodes values with the descriptor
// sets the store holds, read through `Inspect`, so it needs no staged
// descriptors.

import {
  createFileRegistry,
  type DescField,
  type DescMessage,
  type FileRegistry,
  fromBinary,
  fromJson,
  getOption,
  type JsonObject,
  type JsonValue,
  type MessageInitShape,
  toJson,
} from '@bufbuild/protobuf';
import { FileDescriptorSetSchema, ValueSchema } from '@bufbuild/protobuf/wkt';
import type { Client } from '@connectrpc/connect';
import { field as fieldOption } from 'bundle/contracts/gen/doric/platform/v1/options_pb.js';
import type {
  InspectItem,
  InspectRequestSchema,
  StorageService,
} from 'bundle/contracts/gen/doric/storage/v2/storage_pb.js';
import {
  HostHeartbeatSchema,
  hostHeartbeatKey,
  identityKey,
  LayoutMarkerSchema,
  layoutMarkerKey,
  MigrationProgressSchema,
  migrationKey,
  StorageIdentitySchema,
} from 'bundle/platform';

import {
  credentialType,
  type StoredMessages,
  storedMessages,
  streamPrefix,
} from '../persisted-json.js';

/** What a set secret field prints as (spec 1726, V2). */
export const redactedMarker = '[redacted]';
/** What a non-empty `sealedSecret` of a `core.credential/v1` document prints as (AC4.11). */
export const sealedMarker = '[sealed]';

/** `bytes` as lowercase hex, two digits per byte. `hex(new Uint8Array())` is `''`. Pure and total. */
export const hex = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');

/**
 * The bytes of `text`, which may mix upper and lower case. It returns
 * `undefined` for an odd length or a non-hex character. `''` gives the empty
 * array. Pure.
 */
export const fromHex = (text: string): Uint8Array | undefined =>
  /^(?:[0-9a-fA-F]{2})*$/.test(text)
    ? Uint8Array.from(Buffer.from(text, 'hex'))
    : undefined;

/** One answered key, with its value's chunks joined. */
export interface ReadItem {
  readonly item: InspectItem;
  /** The concatenation of the item's chunks. It is empty when no chunk followed. */
  readonly value: Uint8Array;
}

/**
 * Each item of `storage.inspect(request)`, in the order answered, with the
 * chunks that follow it joined. An item is yielded once its next item, or the
 * end, arrives. Chunks before the first item are ignored. It rejects with
 * `inspect`'s error unchanged. Items yielded before an error stay yielded.
 * Breaking out of the loop cancels the call. It writes nothing.
 */
export async function* readItems(
  storage: Client<typeof StorageService>,
  request: MessageInitShape<typeof InspectRequestSchema>,
): AsyncGenerator<ReadItem> {
  let current: { item: InspectItem; chunks: Uint8Array[] } | undefined;
  const joined = (held: {
    item: InspectItem;
    chunks: Uint8Array[];
  }): ReadItem => ({
    item: held.item,
    value: Uint8Array.from(Buffer.concat(held.chunks)),
  });

  for await (const { part } of storage.inspect(request)) {
    if (part.case === 'item') {
      if (current !== undefined) yield joined(current);
      current = { item: part.value, chunks: [] };
    } else if (part.case === 'chunk' && current !== undefined) {
      current.chunks.push(part.value);
    }
  }

  if (current !== undefined) yield joined(current);
}

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether `field` has `(doric.platform.v1.field).secret = true`. */
const isSecret = (field: DescField): boolean => {
  try {
    return getOption(field, fieldOption).secret;
  } catch {
    return false;
  }
};

const anyTypeName = 'google.protobuf.Any';

/** `json`, an `Any` in the JSON mapping, redacted through the message its `@type` names. */
const redactAny = (json: JsonObject, registry: FileRegistry): JsonValue => {
  const url = json['@type'];

  if (typeof url !== 'string') return json;

  const schema = registry.getMessage(url.slice(url.lastIndexOf('/') + 1));

  // A well-known type inside an `Any` keeps its own form (`"value"`).
  if (schema === undefined || schema.typeName.startsWith('google.protobuf.')) {
    return json;
  }

  const { '@type': type, ...fields } = json;
  const redacted = redactMessage(schema, fields, registry);

  return isObject(redacted) ? { '@type': type, ...redacted } : json;
};

const redactMessage = (
  schema: DescMessage,
  json: JsonValue,
  registry: FileRegistry,
): JsonValue => {
  if (!isObject(json)) return json;
  if (schema.typeName === anyTypeName) return redactAny(json, registry);
  // `Struct`, `Value`, `ListValue` and the other well-known types hold no
  // declared secret.
  if (schema.typeName.startsWith('google.protobuf.')) return json;

  const result: JsonObject = { ...json };

  for (const field of schema.fields) {
    const name = field.jsonName;

    if (!Object.hasOwn(result, name)) continue;

    const value = result[name];

    if (isSecret(field)) {
      result[name] = redactedMarker;
    } else if (field.fieldKind === 'message' && value !== undefined) {
      result[name] = redactMessage(field.message, value, registry);
    } else if (
      field.fieldKind === 'list' &&
      field.listKind === 'message' &&
      Array.isArray(value)
    ) {
      result[name] = value.map((element) =>
        redactMessage(field.message, element, registry),
      );
    } else if (
      field.fieldKind === 'map' &&
      field.mapKind === 'message' &&
      isObject(value)
    ) {
      result[name] = Object.fromEntries(
        Object.entries(value).map(([key, element]) => [
          key,
          redactMessage(field.message, element, registry),
        ]),
      );
    }
  }

  return result;
};

/**
 * `json`, which is `schema`'s message in protobuf's JSON mapping, with the
 * value of every field that has `(doric.platform.v1.field).secret = true`
 * (`getOption(field, field).secret`) and is present in `json` replaced, whole,
 * by `redactedMarker`. That holds for a singular field, a list and a map alike.
 * A field absent from `json` stays absent.
 *
 * It descends at any depth into:
 * - non-secret message fields;
 * - the elements of message lists;
 * - the values of message maps;
 * - `google.protobuf.Any` values whose `@type` `registry` resolves.
 * An `Any` it cannot resolve is left as is. `Struct`, `Value` and `ListValue`
 * hold no declared fields, so they are left as is. Other fields are unchanged.
 * It returns a new value, does not mutate `json`, and never throws. Pure.
 */
export const redact = (
  schema: DescMessage,
  json: JsonValue,
  registry: FileRegistry,
): JsonValue => {
  try {
    return redactMessage(schema, json, registry);
  } catch {
    return json;
  }
};

/**
 * Decodes `value` as `messageType`, which `registry` resolves, and returns
 * `redact(schema, toJson(schema, message, { registry }), registry)`.
 *
 * It returns `undefined` when `registry` holds no message `messageType`, or
 * when `fromBinary` throws. It never throws. Pure.
 */
export const decodeValue = (
  registry: FileRegistry,
  messageType: string,
  value: Uint8Array,
): JsonValue | undefined => {
  const schema = registry.getMessage(messageType);

  if (schema === undefined) return undefined;

  try {
    const message = fromBinary(schema, value);

    return redact(schema, toJson(schema, message, { registry }), registry);
  } catch {
    return undefined;
  }
};

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean =>
  hex(left) === hex(right);

/** The platform's keys under `doric/` and their messages. */
const platformMessages: readonly (readonly [Uint8Array, DescMessage])[] = [
  [layoutMarkerKey, LayoutMarkerSchema],
  [migrationKey, MigrationProgressSchema],
  [identityKey, StorageIdentitySchema],
  [hostHeartbeatKey, HostHeartbeatSchema],
];

/**
 * The decoded value of a key under `doric/`. It returns `toJson` of
 * `LayoutMarker`, `MigrationProgress`, `StorageIdentity` or `HostHeartbeat`
 * for `key` equal to `layoutMarkerKey`, `migrationKey`, `identityKey` or
 * `hostHeartbeatKey`. It returns `undefined` for any other key, or when the
 * value does not decode. It never throws. Pure.
 */
export const renderPlatform = (
  key: Uint8Array,
  value: Uint8Array,
): JsonValue | undefined => {
  const schema = platformMessages.find(([known]) => sameBytes(known, key))?.[1];

  if (schema === undefined) return undefined;

  try {
    return toJson(schema, fromBinary(schema, value));
  } catch {
    return undefined;
  }
};

/** The text before `name`'s first `.`. */
const namespaceOf = (name: string): string => name.split('.', 1)[0] ?? '';

/** A type's declaration, as its `record_json` gives it. */
interface Declaration {
  readonly messageType: string;
  readonly schema: string;
}

/**
 * The store's descriptor sets, read through `Inspect` as the caller `doric`.
 * It keeps one registry per schema hash, and one declaration per type, for its
 * life (a run of the tool). It never writes.
 */
export class Schemas {
  readonly #storage: Client<typeof StorageService>;
  readonly #registries = new Map<string, Promise<FileRegistry | undefined>>();
  readonly #messages = new WeakMap<FileRegistry, StoredMessages>();
  readonly #declarations = new Map<string, Promise<Declaration | undefined>>();

  constructor(storage: Client<typeof StorageService>) {
    this.#storage = storage;
  }

  /** The first item of `tuple` under `bundle`, or `undefined`. */
  async #first(
    bundle: string,
    ...tuple: JsonValue[]
  ): Promise<ReadItem | undefined> {
    for await (const read of readItems(this.#storage, {
      scope: {
        case: 'tuples',
        value: {
          bundle,
          tuple: tuple.map((element) => fromJson(ValueSchema, element)),
          limit: 1,
        },
      },
    })) {
      return read;
    }

    return undefined;
  }

  /** The registry of `("schema", hash)` under `bundle`, once per hash. */
  #registry(bundle: string, hash: string): Promise<FileRegistry | undefined> {
    const key = `${bundle}/${hash}`;
    let registry = this.#registries.get(key);

    if (registry === undefined) {
      registry = this.#first(bundle, 'schema', hash).then((read) => {
        if (read === undefined) return undefined;

        try {
          return createFileRegistry(
            fromBinary(FileDescriptorSetSchema, read.value),
          );
        } catch {
          return undefined;
        }
      });
      this.#registries.set(key, registry);
    }

    return registry;
  }

  /** The declaration of `type`, once per type. */
  #declaration(type: string): Promise<Declaration | undefined> {
    let declaration = this.#declarations.get(type);

    if (declaration === undefined) {
      declaration = this.#first(namespaceOf(type), 'type', type).then(
        (read) => {
          if (read === undefined) return undefined;

          try {
            const record = JSON.parse(read.item.recordJson) as JsonValue;

            if (
              isObject(record) &&
              typeof record.messageType === 'string' &&
              typeof record.schema === 'string'
            ) {
              return {
                messageType: record.messageType,
                schema: record.schema,
              };
            }
          } catch {
            // A record that does not parse has no declaration.
          }

          return undefined;
        },
      );
      this.#declarations.set(type, declaration);
    }

    return declaration;
  }

  /**
   * The value of a document of `type` (`<namespace>.<name>/v<major>`). With
   * `namespace` the text before the type's first `.`, it reads:
   * 1. `("type", type)` (`tuples`, bundle `namespace`, limit 1). Its
   *    `record_json` gives `messageType` and `schema`.
   * 2. `("schema", schema)` (`tuples`, same bundle, limit 1). Its joined value
   *    is a `FileDescriptorSet`, and `createFileRegistry` of it is the
   *    registry.
   * It returns `decodeValue(registry, messageType, value)`. For `type`
   * `credentialType`, a non-empty string `sealedSecret` in the result is
   * replaced by `sealedMarker`. An empty or absent one is kept as stored.
   *
   * It resolves `undefined` when the declaration or the set is absent, does
   * not decode, or lacks `messageType`, and when `decodeValue` gives
   * `undefined`. It rejects only with `inspect`'s errors.
   */
  async document(
    type: string,
    value: Uint8Array,
  ): Promise<JsonValue | undefined> {
    const declaration = await this.#declaration(type);

    if (declaration === undefined) return undefined;

    const registry = await this.#registry(
      namespaceOf(type),
      declaration.schema,
    );

    if (registry === undefined) return undefined;

    const decoded = decodeValue(registry, declaration.messageType, value);

    if (
      type === credentialType &&
      isObject(decoded) &&
      typeof decoded.sealedSecret === 'string' &&
      decoded.sealedSecret !== ''
    ) {
      return { ...decoded, sealedSecret: sealedMarker };
    }

    return decoded;
  }

  /**
   * The value of an entry on `stream` (`<owner>.<family>/<key>`). With `owner`
   * the text before the stream's first `.`, it reads:
   * 1. `("schema.current")` under `owner` (`tuples`, limit 1). Its value is a
   *    hash in UTF-8.
   * 2. That `("schema", hash)`, which gives the registry.
   * The message is that of `streamPrefix(storedMessages(registry), stream)`:
   * the set's message whose `(doric.platform.v1.stream_entry).prefix` is the
   * longest prefix of `stream`. It returns `decodeValue` of that message.
   *
   * It resolves `undefined` when a read finds nothing, the set does not
   * decode, `storedMessages` throws, or no prefix matches. It rejects only
   * with `inspect`'s errors.
   */
  async entry(
    stream: string,
    value: Uint8Array,
  ): Promise<JsonValue | undefined> {
    const owner = namespaceOf(stream);
    const current = await this.#first(owner, 'schema.current');

    if (current === undefined) return undefined;

    const registry = await this.#registry(
      owner,
      Buffer.from(current.value).toString('utf8'),
    );

    if (registry === undefined) return undefined;

    let message: DescMessage | undefined;

    try {
      const messages = this.#messages.get(registry) ?? storedMessages(registry);

      this.#messages.set(registry, messages);

      const prefix = streamPrefix(messages, stream);

      message = prefix === undefined ? undefined : messages.streams.get(prefix);
    } catch {
      return undefined;
    }

    return message === undefined
      ? undefined
      : decodeValue(registry, message.typeName, value);
  }
}
