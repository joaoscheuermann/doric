// The conversion of one 1.x stored value into its 2.0 message (spec
// "Persisted data", step 6, and the table at 1765-1772). It uses `storage`'s
// `jsonCodec(schema).toMessage(value, dropped)`, then protovalidate, then
// `toBinary`. It is shared by `check-source` (S86) and `copy` (S87, which
// adds the A34 cut and the A36 limit).

import {
  type DescMessage,
  type FileRegistry,
  getOption,
  hasOption,
  type Message,
  type Registry,
  toBinary,
  toJson,
} from '@bufbuild/protobuf';
import type { Path } from '@bufbuild/protobuf/reflect';
import { createValidator, type Validator } from '@bufbuild/protovalidate';
import { isContractError } from 'bundle/contracts';
import {
  event as eventOption,
  settings as settingsOption,
  storage_type as storageTypeOption,
  stream_entry as streamEntryOption,
} from 'bundle/contracts/gen/doric/platform/v1/options_pb.js';
import { jsonCodec } from 'storage';

import type { LegacyCredential } from './legacy/read.js';

/**
 * The messages the staged descriptors declare, keyed by the option values of
 * `doric/platform/v1/options.proto` (37-46), with one validator over
 * `registry`. It is built once per run and never changes.
 */
export interface StoredMessages {
  /** The staged bundles' registry; `toJson`/`fromJson` resolve `Any` and well-known types through it. */
  readonly registry: Registry;
  /** `(storage_type).type` → its message, e.g. `runtime.thread/v1`. */
  readonly types: ReadonlyMap<string, DescMessage>;
  /** `(stream_entry).prefix` → its message, e.g. `runtime.thread.events/`. */
  readonly streams: ReadonlyMap<string, DescMessage>;
  /** `(event).type` → its message, e.g. `comments.added/v1`. */
  readonly events: ReadonlyMap<string, DescMessage>;
  /** `(settings).id` → its message, e.g. `host-config.configuration/v1`. */
  readonly settings: ReadonlyMap<string, DescMessage>;
  /** `createValidator({ registry })`. */
  readonly validator: Validator;
}

/** Adds `message` under `key` to `map`; throws when another message holds `key`. */
const declare = (
  map: Map<string, DescMessage>,
  what: string,
  key: string,
  message: DescMessage,
): void => {
  const other = map.get(key);

  if (other !== undefined) {
    throw new Error(
      `Both ${other.typeName} and ${message.typeName} declare the ${what} ${key}.`,
    );
  }

  map.set(key, message);
};

/**
 * Reads every message of `registry` (for example
 * `readStagedCatalogIndex(bundlesPath, ids).registry`) for the four options
 * and builds `StoredMessages`. It reads nothing else.
 *
 * It throws an `Error` naming both messages when two messages declare the
 * same type, prefix, event type or settings id. A message with none of the
 * options is ignored.
 */
export const storedMessages = (registry: FileRegistry): StoredMessages => {
  const types = new Map<string, DescMessage>();
  const streams = new Map<string, DescMessage>();
  const events = new Map<string, DescMessage>();
  const settings = new Map<string, DescMessage>();

  for (const desc of registry) {
    if (desc.kind !== 'message') continue;

    if (hasOption(desc, storageTypeOption)) {
      declare(
        types,
        'storage type',
        getOption(desc, storageTypeOption).type,
        desc,
      );
    }

    if (hasOption(desc, streamEntryOption)) {
      declare(
        streams,
        'stream prefix',
        getOption(desc, streamEntryOption).prefix,
        desc,
      );
    }

    if (hasOption(desc, eventOption)) {
      declare(events, 'event type', getOption(desc, eventOption).type, desc);
    }

    if (hasOption(desc, settingsOption)) {
      declare(
        settings,
        'settings id',
        getOption(desc, settingsOption).id,
        desc,
      );
    }
  }

  return {
    registry,
    types,
    streams,
    events,
    settings,
    validator: createValidator({ registry }),
  };
};

/** A value that converted. */
export interface Converted {
  /** The message the value converted to: the type's, the prefix's, or `core.credential/v1`'s. */
  readonly schema: DescMessage;
  /** The message. It passed `validator.validate`, and `fromBinary(schema, bytes)` equals it. */
  readonly message: Message;
  /** `toBinary(schema, message)`. */
  readonly bytes: Uint8Array;
  /**
   * The paths of the keys the conversion dropped, in the order it met them,
   * in `jsonCodec`'s syntax (dotted JSON names, `[]` after a repeated field):
   * - inside a `core.settings/v1` document's `value`, the paths start with
   *   `value.`;
   * - inside a thread event's `event`, they start with `event.`;
   * - inside a `runtime.thread/v1` pending prompt, they start with
   *   `pending[].` (1.x's array shape, Q9) and never with `pending.prompts`.
   *
   * It is empty when nothing was dropped. A `null` that is removed is not a
   * dropped key.
   */
  readonly dropped: readonly string[];
}

/**
 * A row that does not convert:
 * - no message for its document type, no prefix for its stream, or no
 *   `settings` message for a `core.settings/v1` id;
 * - a discriminator naming no case;
 * - a value `fromJson` rejects;
 * - a protovalidate violation.
 *
 * `message` names the type, prefix or settings id, or the violation, on one
 * line. `path` is the `jsonCodec` path of the offending field when known (a
 * discriminator or a violation's field path), with the same `value.`/`event.`
 * prefix as `Converted.dropped`. The row's key (id, sequence) is not in the
 * error: the caller holds it.
 */
export class ConversionError extends Error {
  readonly path?: string;

  constructor(
    message: string,
    options?: { readonly path?: string; readonly cause?: unknown },
  ) {
    super(message, { cause: options?.cause });

    if (options?.path !== undefined) {
      this.path = options.path;
    }
  }
}

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The settings document's type, whose `value` holds a settings message's JSON. */
const settingsType = 'core.settings/v1';

/** The thread document's type, whose 1.x `pending` is an array (Q9). */
const threadType = 'runtime.thread/v1';

/** The credential document's type (Q35). */
export const credentialType = 'core.credential/v1';

/**
 * The 1.x shapes the descriptors cannot know, by document type (Q9): the
 * value 1.x wrote turned into the message's JSON, and a path of that JSON
 * mapped back to 1.x's shape.
 */
const legacyShapes: ReadonlyMap<
  string,
  {
    readonly toWire: (value: unknown) => unknown;
    readonly path: (path: string) => string;
  }
> = new Map([
  [
    threadType,
    {
      toWire: (value: unknown): unknown =>
        isRecord(value) && Array.isArray(value.pending)
          ? { ...value, pending: { prompts: value.pending } }
          : value,
      path: (path: string): string =>
        path.startsWith('pending.prompts')
          ? `pending${path.slice('pending.prompts'.length)}`
          : path,
    },
  ],
]);

/** A protovalidate field path in `jsonCodec`'s syntax. */
export const pathOf = (path: Path): string =>
  path.reduce((text, element) => {
    switch (element.kind) {
      case 'field':
        return text === '' ? element.jsonName : `${text}.${element.jsonName}`;
      case 'extension':
        return text === ''
          ? `[${element.typeName}]`
          : `${text}.[${element.typeName}]`;
      case 'list_sub':
      case 'map_sub':
        return `${text}[]`;
      default:
        return text;
    }
  }, '');

/** The message `schema` reads from `value`, validated, and the keys it dropped. */
const toMessage = (
  messages: StoredMessages,
  schema: DescMessage,
  value: unknown,
): { readonly message: Message; readonly dropped: readonly string[] } => {
  const dropped: string[] = [];
  let message: Message;

  try {
    message = jsonCodec(schema).toMessage(value, dropped);
  } catch (error) {
    if (!isContractError(error)) throw error;

    const { details } = error;
    const path =
      isRecord(details) && typeof details.path === 'string'
        ? details.path
        : undefined;

    throw new ConversionError(error.message, { path, cause: error });
  }

  const result = messages.validator.validate(schema, message);

  if (result.kind === 'invalid') {
    const [violation] = result.violations;

    throw new ConversionError(result.error.message, {
      path: violation === undefined ? undefined : pathOf(violation.field),
      cause: result.error,
    });
  }

  if (result.kind === 'error') {
    throw new ConversionError(result.error.message, { cause: result.error });
  }

  return { message, dropped };
};

/** `convert` with `prefix` and `map` applied to the paths it reports. */
const within = <T>(
  prefix: string,
  map: (path: string) => string,
  convert: () => T,
): T => {
  try {
    return convert();
  } catch (error) {
    if (error instanceof ConversionError && error.path !== undefined) {
      throw new ConversionError(error.message, {
        path: `${prefix}${map(error.path)}`,
        cause: error.cause,
      });
    }

    throw error;
  }
};

const unchanged = (path: string): string => path;

/**
 * `value` with its field `key`, the JSON of `schema`, rewritten as message
 * JSON (`alwaysEmitImplicit`); the inner keys it dropped are prefixed with
 * `key.`. A `value` without the field is returned as it is.
 */
const withInner = (
  messages: StoredMessages,
  schema: DescMessage,
  value: JsonRecord,
  key: string,
): { readonly value: JsonRecord; readonly dropped: readonly string[] } => {
  const inner = value[key];

  if (inner === undefined || inner === null) return { value, dropped: [] };

  const converted = within(`${key}.`, unchanged, () =>
    toMessage(messages, schema, inner),
  );

  return {
    value: {
      ...value,
      [key]: toJson(schema, converted.message, {
        alwaysEmitImplicit: true,
        registry: messages.registry,
      }),
    },
    dropped: converted.dropped.map((path) => `${key}.${path}`),
  };
};

/** The full conversion of `value` to `schema`, with `inner` dropped keys first. */
const converted = (
  messages: StoredMessages,
  schema: DescMessage,
  value: unknown,
  inner: readonly string[],
  map: (path: string) => string,
): Converted => {
  const { message, dropped } = within('', map, () =>
    toMessage(messages, schema, value),
  );

  return {
    schema,
    message,
    bytes: toBinary(schema, message),
    dropped: [...inner, ...dropped.map(map)],
  };
};

/**
 * Converts the `value` of the document `(type, id)` to the message of
 * `messages.types.get(type)`.
 * - For `core.settings/v1`, the document's `value` field is first rewritten
 *   through `messages.settings.get(id)`. It is written back as
 *   `toJson(…, { alwaysEmitImplicit: true, registry })`, the form 2.0
 *   stores.
 * - For `runtime.thread/v1`, the 1.x `pending` array is read as
 *   `PendingPrompts { prompts }` (Q9).
 *
 * It throws `ConversionError` when there is no message for `type`, no
 * settings message for a `core.settings/v1` id, or when the value does not
 * parse or validate. It never throws anything else for a JSON `value`, and it
 * does not mutate `value`.
 */
export const convertDocument = (
  messages: StoredMessages,
  type: string,
  id: string,
  value: unknown,
): Converted => {
  const schema = messages.types.get(type);

  if (schema === undefined) {
    throw new ConversionError(`No storage_type message declares ${type}.`);
  }

  if (type === settingsType) {
    const settings = messages.settings.get(id);

    if (settings === undefined) {
      throw new ConversionError(`No settings message declares ${id}.`);
    }

    if (isRecord(value)) {
      const inner = withInner(messages, settings, value, 'value');

      return converted(messages, schema, inner.value, inner.dropped, unchanged);
    }
  }

  const shape = legacyShapes.get(type);

  return converted(
    messages,
    schema,
    shape === undefined ? value : shape.toWire(value),
    [],
    shape?.path ?? unchanged,
  );
};

/**
 * Whether `schema` is an event envelope: a field whose JSON name is `type` and
 * which is a scalar, and a field whose JSON name is `event` and whose message
 * is `google.protobuf.Struct`.
 *
 * It is pure and total, and reads only `schema.fields`. `convertEntry` rewrites
 * `event` only inside such a message, and `fitEntry` (`migrate/cut.ts`) cuts
 * only such a message (the S86 coordinator's shape rule).
 */
export const isEnvelope = (schema: DescMessage): boolean =>
  schema.fields.some(
    (field) => field.jsonName === 'type' && field.fieldKind === 'scalar',
  ) &&
  schema.fields.some(
    (field) =>
      field.jsonName === 'event' &&
      field.fieldKind === 'message' &&
      field.message.typeName === 'google.protobuf.Struct',
  );

/** The longest prefix of `messages.streams` that `stream` starts with. */
export const streamPrefix = (
  messages: StoredMessages,
  stream: string,
): string | undefined => {
  let prefix: string | undefined;

  for (const candidate of messages.streams.keys()) {
    if (
      stream.startsWith(candidate) &&
      (prefix === undefined || candidate.length > prefix.length)
    ) {
      prefix = candidate;
    }
  }

  return prefix;
};

/**
 * Converts the `value` of an entry on `stream` to the message of the longest
 * prefix in `messages.streams` that `stream` starts with; `prefix` is that
 * prefix.
 *
 * In a thread event envelope, an `event` whose envelope `type` is in
 * `messages.events` is rewritten through that message (nesting, dropping and
 * validating as above) and written back as message JSON inside the `Struct`.
 * An `event` of any other type is kept whole, `null` included (Q3: it never
 * fails for lacking a message). Values S62 already wrote as message JSON
 * convert to the same message as their flat 1.x form.
 *
 * It throws `ConversionError` when no prefix matches `stream`, or when the
 * envelope or a rewritten `event` does not parse or validate.
 */
export const convertEntry = (
  messages: StoredMessages,
  stream: string,
  value: unknown,
): Converted & { readonly prefix: string } => {
  const prefix = streamPrefix(messages, stream);
  const schema =
    prefix === undefined ? undefined : messages.streams.get(prefix);

  if (prefix === undefined || schema === undefined) {
    throw new ConversionError(
      `No stream_entry message declares a prefix of ${stream}.`,
    );
  }

  const event =
    isRecord(value) && typeof value.type === 'string' && isEnvelope(schema)
      ? messages.events.get(value.type)
      : undefined;
  const inner =
    event !== undefined && isRecord(value) && isRecord(value.event)
      ? withInner(messages, event, value, 'event')
      : { value, dropped: [] };

  return {
    ...converted(messages, schema, inner.value, inner.dropped, unchanged),
    prefix,
  };
};

/**
 * Converts a `credential` row to a `core.credential/v1` document (Q35):
 * - `id`, `kind`, `name` are copied;
 * - `username` and `email` are copied when not `null` and absent when
 *   `null`;
 * - `secret` becomes `sealedSecret`, the same string, and is absent when
 *   `null`;
 * - `createdAt` and `updatedAt` become `Date.toISOString()`.
 *
 * `dropped` is always empty. It throws `ConversionError` when the staged
 * descriptors declare no `core.credential/v1`, or when the result does not
 * validate. It never decrypts.
 */
export const convertCredential = (
  messages: StoredMessages,
  row: LegacyCredential,
): Converted => {
  const schema = messages.types.get(credentialType);

  if (schema === undefined) {
    throw new ConversionError(
      `No storage_type message declares ${credentialType}.`,
    );
  }

  return converted(
    messages,
    schema,
    {
      id: row.id,
      kind: row.kind,
      name: row.name,
      ...(row.username === null ? {} : { username: row.username }),
      ...(row.email === null ? {} : { email: row.email }),
      ...(row.secret === null ? {} : { sealedSecret: row.secret }),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    },
    [],
    unchanged,
  );
};
