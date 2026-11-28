// The JSON codec of one message (`../json.ts`): the store's flat JSON walked
// beside the message's descriptor, then protobuf-es `fromJson`/`toJson`.

import {
  type DescField,
  type DescMessage,
  type DescOneof,
  fromJson,
  getOption,
  hasOption,
  type JsonValue,
  toJson,
} from '@bufbuild/protobuf';
import { ContractError } from 'bundle/contracts';
import { oneof as oneofOption } from 'bundle/contracts/gen/doric/platform/v1/options_pb.js';

import type { JsonCodec } from '../json.js';

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The well-known messages, whose JSON form is their own: never entered, so a
 * `Struct` keeps every key and every `null`.
 */
const isWellKnown = (message: DescMessage): boolean =>
  message.typeName.startsWith('google.protobuf.');

/** The ordinary message a field holds, alone, in a list or as map values. */
const entered = (field: DescField): DescMessage | undefined => {
  const message =
    field.fieldKind === 'message'
      ? field.message
      : field.fieldKind === 'list' && field.listKind === 'message'
        ? field.message
        : field.fieldKind === 'map' && field.mapKind === 'message'
          ? field.message
          : undefined;

  return message === undefined || isWellKnown(message) ? undefined : message;
};

/** The oneofs of `message` with a discriminator, and its JSON key. */
const discriminated = (
  message: DescMessage,
): { readonly oneof: DescOneof; readonly key: string }[] =>
  message.oneofs.flatMap((oneof) => {
    const key = hasOption(oneof, oneofOption)
      ? getOption(oneof, oneofOption).discriminator
      : '';

    return key === '' ? [] : [{ oneof, key }];
  });

const join = (path: string, key: string): string =>
  path === '' ? key : `${path}.${key}`;

/** `value` without its `undefined` keys, at any depth; nothing else changes. */
const withoutUndefined = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(withoutUndefined);
  }

  if (!isRecord(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, withoutUndefined(item)]),
  );
};

/** The JSON `fromJson` reads for `value`, a field's value at `path`. */
const fieldToWire = (
  field: DescField,
  value: unknown,
  path: string,
  dropped: string[] | undefined,
): unknown => {
  const message = entered(field);

  if (message === undefined) {
    return withoutUndefined(value);
  }

  const each = (item: unknown, at: string): unknown =>
    isRecord(item) ? toWire(message, item, at, dropped) : item;

  if (field.fieldKind === 'list') {
    return Array.isArray(value)
      ? value.map((item) => each(item, `${path}[]`))
      : value;
  }

  if (field.fieldKind === 'map') {
    return isRecord(value)
      ? Object.fromEntries(
          Object.entries(value).map(([key, item]) => [
            key,
            each(item, `${path}[]`),
          ]),
        )
      : value;
  }

  return each(value, path);
};

/**
 * The JSON `fromJson` reads for `value`, the flat JSON of `message` at
 * `path`: unions nested, nulls and `undefined` removed, unknown keys refused
 * or pushed to `dropped`.
 */
const toWire = (
  message: DescMessage,
  value: JsonRecord,
  path: string,
  dropped: string[] | undefined,
): JsonRecord => {
  const wire: JsonRecord = {};
  const rest = new Map<string, unknown>();

  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) {
      continue;
    }

    const field = message.fields.find(
      ({ jsonName, name }) => jsonName === key || name === key,
    );

    if (field === undefined) {
      rest.set(key, item);
    } else if (
      item !== null ||
      (field.fieldKind === 'message' &&
        field.message.typeName === 'google.protobuf.Value')
    ) {
      wire[key] = fieldToWire(field, item, join(path, key), dropped);
    }
  }

  for (const { oneof, key } of discriminated(message)) {
    if (!rest.has(key)) {
      continue;
    }

    const name = rest.get(key);
    const chosen = oneof.fields.find((field) => field.name === name);

    rest.delete(key);

    if (chosen === undefined || chosen.fieldKind !== 'message') {
      throw new ContractError(
        'invalid_input',
        `${JSON.stringify(name)} names no case of ${message.typeName}.${oneof.name}.`,
        { path: join(path, key) },
      );
    }

    wire[chosen.jsonName] = fieldToWire(
      chosen,
      Object.fromEntries(rest),
      path,
      dropped,
    );
    rest.clear();
  }

  for (const [key, item] of rest) {
    if (item === null) {
      continue;
    }

    if (dropped === undefined) {
      throw new ContractError(
        'invalid_input',
        `${join(path, key)} is not a field of ${message.typeName}.`,
        { path: join(path, key) },
      );
    }

    dropped.push(join(path, key));
  }

  return wire;
};

/** Moves each discriminated case of `value`, `message`'s JSON, up a level. */
const flatten = (message: DescMessage, value: JsonRecord): void => {
  for (const field of message.fields) {
    const inner = entered(field);
    const item = value[field.jsonName];

    if (inner === undefined || item === undefined) {
      continue;
    }

    const items =
      field.fieldKind === 'list' && Array.isArray(item)
        ? item
        : field.fieldKind === 'map' && isRecord(item)
          ? Object.values(item)
          : [item];

    for (const each of items) {
      if (isRecord(each)) {
        flatten(inner, each);
      }
    }
  }

  for (const { oneof, key } of discriminated(message)) {
    for (const field of oneof.fields) {
      const item = value[field.jsonName];

      if (field.fieldKind === 'message' && isRecord(item)) {
        delete value[field.jsonName];
        Object.assign(value, item);
        value[key] = field.name;
      }
    }
  }
};

/** One segment of a `nullFields` path, resolved against the message. */
interface NullStep {
  /** The JSON name of the field in the flat JSON. */
  readonly key: string;
  /** Whether the path continues in each item of a repeated field. */
  readonly each: boolean;
  /** For a field of a flattened case: the discriminator and the case name. */
  readonly when?: { readonly key: string; readonly name: string };
}

/** The field named `key` of `message`'s flat JSON, with its case if any. */
const flatField = (
  message: DescMessage,
  key: string,
): { field: DescField; when?: NullStep['when'] } | undefined => {
  const field = message.fields.find(({ jsonName }) => jsonName === key);

  if (field !== undefined) {
    return { field };
  }

  for (const { oneof, key: discriminator } of discriminated(message)) {
    for (const chosen of oneof.fields) {
      const inner = chosen.fieldKind === 'message' ? chosen.message : undefined;
      const found = inner?.fields.find(({ jsonName }) => jsonName === key);

      if (found !== undefined) {
        return {
          field: found,
          when: { key: discriminator, name: chosen.name },
        };
      }
    }
  }

  return undefined;
};

/** `path` resolved against `schema`; throws when it names no field. */
const nullSteps = (schema: DescMessage, path: string): NullStep[] => {
  const fail = (): never => {
    throw new Error(
      `The nullFields path ${path} names no field of ${schema.typeName}.`,
    );
  };
  const segments = path.split('.');
  const steps: NullStep[] = [];
  let message: DescMessage | undefined = schema;

  for (const [index, segment] of segments.entries()) {
    const each = segment.endsWith('[]');
    const found =
      message === undefined
        ? undefined
        : flatField(message, each ? segment.slice(0, -2) : segment);
    const last = index === segments.length - 1;

    if (found === undefined) {
      return fail();
    }

    const repeated =
      found.field.fieldKind === 'list' || found.field.fieldKind === 'map';

    if (each !== repeated && !(last && !each)) {
      return fail();
    }

    message = entered(found.field);
    steps.push({ key: found.field.jsonName, each, when: found.when });
  }

  return steps;
};

/** Writes `null` at the end of `steps` in `value` where it is absent. */
const writeNull = (value: unknown, steps: readonly NullStep[]): void => {
  const [step, ...rest] = steps;

  if (step === undefined || !isRecord(value)) {
    return;
  }

  if (step.when !== undefined && value[step.when.key] !== step.when.name) {
    return;
  }

  const item = value[step.key];

  if (rest.length === 0) {
    if (item === undefined) {
      value[step.key] = null;
    }

    return;
  }

  const items = !step.each
    ? [item]
    : Array.isArray(item)
      ? item
      : isRecord(item)
        ? Object.values(item)
        : [];

  for (const each of items) {
    writeNull(each, rest);
  }
};

/**
 * The codec of `schema`; `nullFields` are the paths, in the codec's path
 * syntax, that read back `null` when absent. Throws an `Error` at
 * construction for a `nullFields` path that names no field of `schema`.
 */
export const jsonCodec = <Desc extends DescMessage>(
  schema: Desc,
  options?: { readonly nullFields?: readonly string[] },
): JsonCodec<Desc> => {
  const nulls = (options?.nullFields ?? []).map((path) =>
    nullSteps(schema, path),
  );

  return {
    schema,
    toMessage(value, dropped) {
      const wire = isRecord(value) ? toWire(schema, value, '', dropped) : value;

      try {
        // `fromJson` checks at run time that `wire` is JSON of `schema`.
        return fromJson(schema, wire as JsonValue, {
          ignoreUnknownFields: dropped !== undefined,
        });
      } catch (error) {
        throw new ContractError(
          'invalid_input',
          error instanceof Error ? error.message : String(error),
        );
      }
    },
    fromMessage(message) {
      const json: unknown = toJson(schema, message, {
        alwaysEmitImplicit: true,
      });

      if (isRecord(json)) {
        flatten(schema, json);

        for (const steps of nulls) {
          writeNull(json, steps);
        }
      }

      return json;
    },
  };
};
