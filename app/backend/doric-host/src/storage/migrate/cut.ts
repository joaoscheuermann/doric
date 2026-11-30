// The limits the migration applies to a converted value (spec "Persisted
// data", step 6 and the stops; A34, A36): the output a tool's record keeps is
// cut at 524,288 characters, a Thread event is cut under 3 MiB, and an entry
// that is not an event over 3 MiB, or a document over 16 MiB, stops the row.
// `walkSource` (`source.ts`) applies them for `check-source` and `copy` alike.

import {
  fromJson,
  type JsonValue,
  type Message,
  toBinary,
  toJson,
} from '@bufbuild/protobuf';

import {
  ConversionError,
  type Converted,
  isEnvelope,
  pathOf,
  type StoredMessages,
} from '../persisted-json.js';

/**
 * The most UTF-16 code units a `tool.finished` event's `record.output` keeps
 * (A34; `AgentOptions.maxRecordOutputChars`'s 2.0 value). An output of exactly
 * this length is not cut.
 */
export const outputLimit = 524_288;

/**
 * The most bytes of an entry's binary (`toBinary`), the engine's
 * `maxAppendBytes` (spec 1528; A34). A binary of exactly this size passes.
 */
export const eventLimit = 3_145_728;

/**
 * The most bytes of a document's binary (`toBinary`), credentials included,
 * the engine's `maxDocumentBytes` (spec 1528; A36). A binary of exactly this
 * size passes.
 */
export const documentLimit = 16_777_216;

/**
 * The shortest a string becomes under the event cut, in UTF-16 code units.
 * A string whose content holds this many units or fewer is never cut, and the
 * event stop names it.
 */
export const cutFloor = 1_024;

/**
 * `capOutput`'s form, copied from `packages/agent/src/lib/utils/run.ts:297-301`
 * because `agent` does not export it (the implementation cites those lines):
 * - when `value.length <= keep`, `value` itself;
 * - otherwise the first `keep` UTF-16 code units of `value`, then
 *   `\n… [truncated <value.length - keep> of <value.length> characters]`.
 *
 * `keep` is a whole number from 0. It is pure and total; it does not move
 * `keep` off a surrogate pair (the caller does, where the cut asks for it).
 *
 * Example: `cutMarker('x'.repeat(600_000), 524_288)` is 524,288 `x`, then
 * `\n… [truncated 75712 of 600000 characters]`.
 */
export const cutMarker = (value: string, keep: number): string => {
  // packages/agent/src/lib/utils/run.ts:297-301 (`capOutput`).
  if (value.length <= keep) return value;

  const omitted = value.length - keep;

  return `${value.slice(0, keep)}\n… [truncated ${omitted} of ${value.length} characters]`;
};

/**
 * One cut of one entry.
 * - `output`: `event.record.output` of a `tool.finished` event. `from` is the
 *   output's length in UTF-16 code units before the cut; `to` is
 *   `outputLimit`, the units kept before the marker.
 * - `event`: the event cut. `from` is the entry's binary size in bytes when
 *   the event cut starts (after the output cut, when there was one); `to` is
 *   its binary size after the last string cut, at most `eventLimit`.
 *
 * An entry has at most one cut of each kind, `output` first.
 */
export interface Cut {
  readonly kind: 'output' | 'event';
  readonly from: number;
  readonly to: number;
}

type JsonObject = { [key: string]: JsonValue };

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The message `json` parses to under `schema`; throws `ConversionError`. */
const parse = (
  messages: StoredMessages,
  schema: Converted['schema'],
  json: JsonValue,
): Message => {
  try {
    return fromJson(schema, json, { registry: messages.registry });
  } catch (error) {
    throw new ConversionError(
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
};

/** `json` parsed, validated and encoded, as `convertEntry` does. */
const encode = (
  messages: StoredMessages,
  schema: Converted['schema'],
  json: JsonValue,
): { readonly message: Message; readonly bytes: Uint8Array } => {
  const message = parse(messages, schema, json);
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

  return { message, bytes: toBinary(schema, message) };
};

/**
 * One string value of the JSON form: where it stands, the value 1.x stored
 * (the cut's input), and its content in UTF-16 code units.
 */
interface Slot {
  readonly parent: JsonObject | JsonValue[];
  readonly key: string | number;
  readonly original: string;
  content: number;
}

/** The string values of `json`, depth first; object keys are not values. */
const slotsOf = (json: JsonValue): Slot[] => {
  const slots: Slot[] = [];

  const visit = (parent: JsonObject | JsonValue[], key: string | number) => {
    const value = (parent as Record<string | number, JsonValue>)[key];

    if (typeof value === 'string') {
      slots.push({ parent, key, original: value, content: value.length });
    } else if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) visit(value, index);
    } else if (isObject(value)) {
      for (const child of Object.keys(value)) visit(value, child);
    }
  };

  if (isObject(json)) {
    for (const key of Object.keys(json)) visit(json, key);
  }

  return slots;
};

/** Whether `value[index - 1]` is a high surrogate whose low surrogate is `value[index]`. */
const splitsPair = (value: string, index: number): boolean => {
  const high = value.charCodeAt(index - 1);
  const low = value.charCodeAt(index);

  return (
    index > 0 &&
    index < value.length &&
    high >= 0xd800 &&
    high <= 0xdbff &&
    low >= 0xdc00 &&
    low <= 0xdfff
  );
};

/**
 * Applies the entry limits to `converted`, the result of `convertEntry` for
 * one 1.x entry (plan Q9). `T` keeps the caller's extra fields (`prefix`).
 *
 * When `converted.schema` is not an envelope (`isEnvelope`):
 * - a binary over `eventLimit` throws
 *   `ConversionError('The entry is <n> bytes, over 3145728.')`, `<n>` being
 *   `converted.bytes.length`;
 * - otherwise it returns `{ converted, cuts: [] }`, `converted` being the same
 *   object.
 *
 * When it is an envelope, it works on the message's JSON form
 * (`toJson(schema, message, { alwaysEmitImplicit: true, registry })`):
 * 1. **The output cut.** When the envelope's `type` is `tool.finished` and
 *    `event.record.output` is a string of more than `outputLimit` code units,
 *    it becomes `cutMarker(output, outputLimit)`, and one `Cut` of kind
 *    `output` is recorded. The size of the event plays no part in this step.
 * 2. **The event cut.** While the binary is over `eventLimit`, the longest
 *    string value of the JSON form is cut:
 *    - "longest" compares each string's content: its length in UTF-16 code
 *      units, or, for a string an earlier step of this call cut, the units it
 *      kept before its marker;
 *    - a tie goes to the first string in a depth-first walk: the envelope's
 *      fields in field-number order (the order `toJson` emits), then a
 *      `Struct`'s keys in their stored order (PostgreSQL's JSONB order),
 *      array items in index order; object keys are never cut;
 *    - a string whose content is `n` units keeps
 *      `max(floor(n / 2), cutFloor)` units of its original value, one less
 *      when that count would end on a high surrogate whose low surrogate
 *      follows, so no lone surrogate remains; it is then
 *      `cutMarker(original, kept)`, the marker counting against the original
 *      string as 1.x stored it (this step's or step 1's input);
 *    - when the longest content is `cutFloor` units or fewer and the binary is
 *      still over `eventLimit`, it throws `ConversionError('The event is <n>
 *      bytes, over 3145728, and its longest string holds 1024 code units or
 *      fewer.')`, `<n>` being the binary size at that point.
 *
 *    When at least one string was cut, one `Cut` of kind `event` is recorded.
 * 3. After each step that changed the JSON form, the result is parsed back
 *    (`fromJson` with the registry), validated with `messages.validator` and
 *    encoded (`toBinary`). A failure there throws `ConversionError` as
 *    `convertEntry` does (with `path` when the violation has one).
 *
 * It returns `{ converted, cuts }`:
 * - with no cut, `converted` is the input object and `cuts` is empty;
 * - with a cut, `converted` is a new value of the same `schema` whose
 *   `message` passed validation, whose `bytes` is `toBinary(schema, message)`
 *   and at most `eventLimit` bytes, and whose `dropped` and other fields are
 *   the input's.
 *
 * It throws only `ConversionError`. It never mutates its input, and it reads
 * nothing but `messages.registry` and `messages.validator`.
 */
export const fitEntry = <T extends Converted>(
  messages: StoredMessages,
  converted: T,
): { readonly converted: T; readonly cuts: readonly Cut[] } => {
  const { schema } = converted;

  if (!isEnvelope(schema)) {
    if (converted.bytes.length > eventLimit) {
      throw new ConversionError(
        `The entry is ${converted.bytes.length} bytes, over ${eventLimit}.`,
      );
    }

    return { converted, cuts: [] };
  }

  const json = toJson(schema, converted.message, {
    alwaysEmitImplicit: true,
    registry: messages.registry,
  });
  const cuts: Cut[] = [];
  let message = converted.message;
  let bytes = converted.bytes;

  // 1. The output cut.
  const event = isObject(json) ? json.event : undefined;
  const record = isObject(event) ? event.record : undefined;
  const output = isObject(record) ? record.output : undefined;
  let cutOutput:
    | { readonly record: JsonObject; readonly original: string }
    | undefined;

  if (
    isObject(json) &&
    json.type === 'tool.finished' &&
    isObject(record) &&
    typeof output === 'string' &&
    output.length > outputLimit
  ) {
    record.output = cutMarker(output, outputLimit);
    cutOutput = { record, original: output };
    cuts.push({ kind: 'output', from: output.length, to: outputLimit });
    ({ message, bytes } = encode(messages, schema, json));
  }

  // 2. The event cut.
  if (bytes.length > eventLimit) {
    const from = bytes.length;
    const slots = slotsOf(json).map((slot) =>
      cutOutput !== undefined &&
      slot.parent === cutOutput.record &&
      slot.key === 'output'
        ? { ...slot, original: cutOutput.original, content: outputLimit }
        : slot,
    );

    while (bytes.length > eventLimit) {
      let longest: Slot | undefined;

      for (const slot of slots) {
        if (longest === undefined || slot.content > longest.content) {
          longest = slot;
        }
      }

      if (longest === undefined || longest.content <= cutFloor) {
        throw new ConversionError(
          `The event is ${bytes.length} bytes, over ${eventLimit}, and its longest string holds ${cutFloor} code units or fewer.`,
        );
      }

      const half = Math.max(Math.floor(longest.content / 2), cutFloor);
      const kept = splitsPair(longest.original, half) ? half - 1 : half;

      (longest.parent as Record<string | number, JsonValue>)[longest.key] =
        cutMarker(longest.original, kept);
      longest.content = kept;
      bytes = toBinary(schema, parse(messages, schema, json));
    }

    ({ message, bytes } = encode(messages, schema, json));
    cuts.push({ kind: 'event', from, to: bytes.length });
  }

  return cuts.length === 0
    ? { converted, cuts }
    : { converted: { ...converted, message, bytes }, cuts };
};
