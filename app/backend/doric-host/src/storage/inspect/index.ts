// `storage-inspect.mjs` (spec `docs/designs/grpc-processes.md`, "The storage
// scripts"; slice S88b): the inspection tool, built by
// `doric-host:build-storage-scripts` to
// `app/backend/doric-host/dist/storage-inspect.mjs`. It only reads (A25).
//
// Usage: `node storage-inspect.mjs get <type> <id> | keys [--bundle <id>]
// [--prefix <element> …] [--limit N] | raw <start hex> <end hex> [--limit N] |
// check`.
//
// Arguments are checked first. No command, an unknown command, or bad
// arguments print `usage` to stderr and exit 1, before the environment is read
// and before any bundle starts. Bad arguments are:
// - `get` with other than exactly two arguments;
// - `--limit` other than a decimal integer from 1 to 1000 (`0`, `1001`, `x`
//   and `1.5` included), or given twice;
// - `--bundle` without a value, or given twice;
// - `--prefix` without `--bundle`, followed by no element, or followed by an
//   element that is not JSON;
// - `raw` without exactly two hex arguments before its options, or with an
//   argument `fromHex` rejects;
// - `check` with any argument;
// - any other argument.
// `--prefix` takes exactly one element, the next argument, and may be
// repeated; the elements form the tuple in order. Each element is
// `JSON.parse(arg)`: `--prefix 1` is the number 1 and `--prefix '"1"'` the
// string "1". The default `--limit` is 100.
//
// Environment:
// - `DORIC_STORAGE_PATH` is the store's directory. When it is unset or empty,
//   the tool prints `DORIC_STORAGE_PATH is not set.` to stderr and exits 1.
// - `DORIC_BUNDLES_PATH` is the staging directory, or `bundles/` beside the
//   script when it is unset or empty.
// The tool opens `openEngineSession({ bundlesPath, storagePath, readOnly:
// true })`: the engine runs with `DORIC_SQLITE_READ_ONLY=1`, so the session
// writes no key, and a running host may hold the same store (Q12). A store
// that is absent or not of format 1 fails the engine's activation, and the
// tool exits 1 with that message. The session is closed in a `finally`, on
// every path that opened it.
//
// Output: one JSON object per line on stdout (`JSON.stringify`, with keys in
// the order shown), printed as it is produced. Keys and values in hex are
// `hex` (lowercase). Values are in protobuf's JSON mapping, decoded with the
// sets the store holds (`render.ts`, `Schemas`), not with staged descriptors.
// - `get <type> <id>`: `Inspect` `document` `{ type, id }`. It prints one line,
//   `{"key","type","id","revision","size","updatedAt","indexKeys","value"}`:
//   - `revision` and `updatedAt` come from the header's `record_json`, and
//     `size` is the item's `value_size`;
//   - `indexKeys` holds one element for each base64 key of the header's
//     `indexKeys`, in order. Each is read by one `Inspect` `raw`
//     `[<prefix>/ ‖ key, <prefix>/ ‖ key ‖ 0x00)`, limit 1, and is that item's
//     `tuple` (for example `["idx", "byName", "a", "id"]`). When there is no
//     item, the element is `{"key":"<hex of the whole key>","absent":true}`;
//   - `value` is `Schemas.document(type, value)`. When that is `undefined`,
//     `value` is the value's hex, and the line ends with `"undecoded":true`.
//   No item: it prints `The document <type> <id> is not stored.` to stderr
//   and exits 1.
// - `keys --bundle <id> [--prefix …]`: `Inspect` `tuples` `{ bundle, tuple:
//   prefix elements, limit }`. `keys` without `--bundle`: `Inspect` `raw`
//   `{ start: empty, end: 0xFF, limit }`. One line per item, in key order,
//   `{"key","prefix","tuple","version"}`. Values are read and dropped (Q13).
//   It prints at most `limit` lines, and never continues past them.
// - `raw <start> <end>`: `Inspect` `raw` `{ start, end, limit }`. One line per
//   item, in key order, `{"key","prefix","tuple","version","value"}`, where
//   `value` is the joined value's hex (`""` for no chunk). Then:
//   - `"record":{…}` (the parsed `record_json`) when `record_json` is set;
//   - `"decoded":{…}` when one decoding succeeds, and `"undecoded":true`
//     otherwise. They are chosen this way:
//     - a `doc` header (`record_json` set, tuple `["doc", type, id]`):
//       `Schemas.document(type, value)`;
//     - a `stream.entry` header (`record_json` set, tuple
//       `["stream.entry", stream, n]`): `Schemas.entry(stream, value)`;
//     - prefix `doric`: `renderPlatform(key, value)`;
//     - a type, a stream head or a mark (`record_json` set, no value): neither
//       key;
//     - every other item (chunks, `idx`, `schema`, `schema.current`, a blob, a
//       key that does not decode): `"undecoded":true`.
// - `check`: `runCheck(storage, bundlesPath)` (`check.ts`), whose `lines` it
//   prints.
//
// Exit codes:
// - 0: the command printed what it read (`check`: nothing violated);
// - 1: usage, no `DORIC_STORAGE_PATH`, `get` of an absent document, `check`
//   with a violation, or any rejection (activation, transport, an engine
//   error such as `invalid_input` for a bad `--bundle`, or `internal` for a
//   record whose chunk is missing). A rejection prints its message to stderr.
//   The lines printed before it stay printed.
// The tool refuses no state, so it never exits 2.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  fromJson,
  type JsonObject,
  type JsonValue,
  toJson,
} from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import type { Client } from '@connectrpc/connect';
import {
  type InspectItem,
  StorageService,
} from 'bundle/contracts/gen/doric/storage/v2/storage_pb.js';

import { openEngineSession } from '../engine-session.js';
import { runCheck } from './check.js';
import { fromHex, hex, readItems, renderPlatform, Schemas } from './render.js';

/** stderr, exit 1: no command, an unknown command, or bad arguments. */
const usage =
  'usage: node storage-inspect.mjs get <type> <id> | keys [--bundle <id>] [--prefix <element> …] [--limit N] | raw <start hex> <end hex> [--limit N] | check';
/** stderr, exit 1: the migration's text, unchanged. */
const noStoragePathMessage = 'DORIC_STORAGE_PATH is not set.';
/** stderr, exit 1: `get` found no item. */
const notStoredMessage = (type: string, id: string): string =>
  `The document ${type} ${id} is not stored.`;
/** Default and bounds of `--limit` (`Inspect`'s `rangeLimit`). */
const defaultLimit = 100;
const maxLimit = 1000;

type Storage = Client<typeof StorageService>;

/** A parsed command line. */
type Command =
  | { readonly name: 'get'; readonly type: string; readonly id: string }
  | {
      readonly name: 'keys';
      readonly bundle: string | undefined;
      readonly prefix: readonly JsonValue[];
      readonly limit: number;
    }
  | {
      readonly name: 'raw';
      readonly start: Uint8Array;
      readonly end: Uint8Array;
      readonly limit: number;
    }
  | { readonly name: 'check' };

/** What a command ends with: its exit code and a stderr line. */
interface Outcome {
  readonly code: 0 | 1;
  readonly message?: string;
}

/** `--limit`'s value, or `undefined` when it is not a decimal from 1 to `maxLimit`. */
const limitOf = (text: string): number | undefined => {
  if (!/^[0-9]+$/.test(text)) return undefined;

  const limit = Number(text);

  return limit >= 1 && limit <= maxLimit ? limit : undefined;
};

/** `text` as JSON, or `undefined` when it is not JSON. */
const jsonOf = (text: string): { value: JsonValue } | undefined => {
  try {
    return { value: JSON.parse(text) as JsonValue };
  } catch {
    return undefined;
  }
};

/**
 * The options of `keys` (`allowed` all three) or `raw` (`--limit` only), or
 * `undefined` for a bad argument.
 */
const optionsOf = (
  args: readonly string[],
  allowed: 'keys' | 'raw',
):
  | { bundle: string | undefined; prefix: JsonValue[]; limit: number }
  | undefined => {
  let bundle: string | undefined;
  let limit: number | undefined;
  const prefix: JsonValue[] = [];

  for (let index = 0; index < args.length; index += 2) {
    const arg = args[index];
    const value = args[index + 1];

    if (value === undefined) return undefined;

    if (arg === '--limit' && limit === undefined) {
      limit = limitOf(value);
      if (limit === undefined) return undefined;
    } else if (
      allowed === 'keys' &&
      arg === '--bundle' &&
      bundle === undefined
    ) {
      bundle = value;
    } else if (allowed === 'keys' && arg === '--prefix') {
      const element = jsonOf(value);

      if (element === undefined) return undefined;
      prefix.push(element.value);
    } else {
      return undefined;
    }
  }

  if (prefix.length > 0 && bundle === undefined) return undefined;

  return { bundle, prefix, limit: limit ?? defaultLimit };
};

/** The command of `args`, or `undefined` for usage. */
const parse = (args: readonly string[]): Command | undefined => {
  const [name, ...rest] = args;

  switch (name) {
    case 'get': {
      const [type, id] = rest;

      return rest.length === 2 && type !== undefined && id !== undefined
        ? { name, type, id }
        : undefined;
    }
    case 'keys': {
      const options = optionsOf(rest, 'keys');

      return options === undefined ? undefined : { name, ...options };
    }
    case 'raw': {
      const [startText, endText, ...more] = rest;

      if (startText === undefined || endText === undefined) return undefined;

      const start = fromHex(startText);
      const end = fromHex(endText);
      const options = optionsOf(more, 'raw');

      return start === undefined || end === undefined || options === undefined
        ? undefined
        : { name, start, end, limit: options.limit };
    }
    case 'check':
      return rest.length === 0 ? { name } : undefined;
    default:
      return undefined;
  }
};

/** An item's tuple as JSON. */
const tupleOf = (item: InspectItem): JsonValue[] =>
  item.tuple.map((element) => toJson(ValueSchema, element));

/** `record_json` parsed, or `undefined` when it is empty. */
const recordOf = (item: InspectItem): JsonObject | undefined =>
  item.recordJson === ''
    ? undefined
    : (JSON.parse(item.recordJson) as JsonObject);

const print = (line: JsonObject): void => {
  console.log(JSON.stringify(line));
};

/** The decoded tuple of each of a document's index keys, by one `raw` read each. */
const indexKeysOf = async (
  storage: Storage,
  prefix: string,
  record: JsonObject | undefined,
): Promise<JsonValue[]> => {
  const keys = record?.indexKeys;
  const decoded: JsonValue[] = [];

  if (!Array.isArray(keys)) return decoded;

  for (const encoded of keys) {
    const key = Uint8Array.from(
      Buffer.concat([
        Buffer.from(`${prefix}/`),
        Buffer.from(String(encoded), 'base64'),
      ]),
    );
    let tuple: JsonValue | undefined;

    for await (const { item } of readItems(storage, {
      scope: {
        case: 'raw',
        value: { start: key, end: Uint8Array.from([...key, 0]), limit: 1 },
      },
    })) {
      tuple = tupleOf(item);
    }

    decoded.push(tuple ?? { key: hex(key), absent: true });
  }

  return decoded;
};

const get = async (
  storage: Storage,
  type: string,
  id: string,
): Promise<Outcome> => {
  const schemas = new Schemas(storage);

  for await (const { item, value } of readItems(storage, {
    scope: { case: 'document', value: { type, id } },
  })) {
    const record = recordOf(item);
    const decoded = await schemas.document(type, value);

    print({
      key: hex(item.key),
      type,
      id,
      revision: record?.revision ?? null,
      size: item.valueSize,
      updatedAt: record?.updatedAt ?? null,
      indexKeys: await indexKeysOf(storage, item.prefix, record),
      ...(decoded === undefined
        ? { value: hex(value), undecoded: true }
        : { value: decoded }),
    });

    return { code: 0 };
  }

  return { code: 1, message: notStoredMessage(type, id) };
};

const keys = async (
  storage: Storage,
  command: Command & { name: 'keys' },
): Promise<Outcome> => {
  const { bundle, prefix, limit } = command;
  let printed = 0;

  for await (const { item } of readItems(
    storage,
    bundle === undefined
      ? {
          scope: {
            case: 'raw',
            value: { start: new Uint8Array(), end: Uint8Array.of(0xff), limit },
          },
        }
      : {
          scope: {
            case: 'tuples',
            value: {
              bundle,
              tuple: prefix.map((element) => fromJson(ValueSchema, element)),
              limit,
            },
          },
        },
  )) {
    print({
      key: hex(item.key),
      prefix: item.prefix,
      tuple: tupleOf(item),
      version: item.version,
    });
    printed += 1;
    if (printed >= limit) break;
  }

  return { code: 0 };
};

/** The `decoded`/`undecoded` part of a `raw` line. */
const decodingOf = async (
  schemas: Schemas,
  item: InspectItem,
  value: Uint8Array,
): Promise<JsonObject> => {
  const tuple = tupleOf(item);
  const [kind, name] = tuple;
  let decoded: JsonValue | undefined;

  if (item.recordJson !== '' && kind === 'doc' && typeof name === 'string') {
    decoded = await schemas.document(name, value);
  } else if (
    item.recordJson !== '' &&
    kind === 'stream.entry' &&
    typeof name === 'string'
  ) {
    decoded = await schemas.entry(name, value);
  } else if (item.prefix === 'doric') {
    decoded = renderPlatform(item.key, value);
  } else if (
    item.recordJson !== '' &&
    (kind === 'type' || kind === 'stream.head' || kind === 'stream.mark')
  ) {
    return {};
  }

  return decoded === undefined ? { undecoded: true } : { decoded };
};

const raw = async (
  storage: Storage,
  command: Command & { name: 'raw' },
): Promise<Outcome> => {
  const { start, end, limit } = command;
  const schemas = new Schemas(storage);
  let printed = 0;

  for await (const { item, value } of readItems(storage, {
    scope: { case: 'raw', value: { start, end, limit } },
  })) {
    const record = recordOf(item);

    print({
      key: hex(item.key),
      prefix: item.prefix,
      tuple: tupleOf(item),
      version: item.version,
      value: hex(value),
      ...(record === undefined ? {} : { record }),
      ...(await decodingOf(schemas, item, value)),
    });
    printed += 1;
    if (printed >= limit) break;
  }

  return { code: 0 };
};

const check = async (
  storage: Storage,
  bundlesPath: string,
): Promise<Outcome> => {
  const { lines, violated } = await runCheck(storage, bundlesPath);

  for (const line of lines) console.log(line);

  return { code: violated ? 1 : 0 };
};

/** The staging directory: `DORIC_BUNDLES_PATH`, or `bundles/` beside the script. */
const bundlesPathOf = (): string =>
  process.env.DORIC_BUNDLES_PATH ||
  join(dirname(fileURLToPath(import.meta.url)), 'bundles');

const main = async (args: readonly string[]): Promise<Outcome> => {
  const command = parse(args);

  if (command === undefined) return { code: 1, message: usage };

  const storagePath = process.env.DORIC_STORAGE_PATH ?? '';

  if (storagePath === '') return { code: 1, message: noStoragePathMessage };

  const bundlesPath = bundlesPathOf();
  const session = await openEngineSession({
    bundlesPath,
    storagePath,
    readOnly: true,
  });

  try {
    const storage = session.doric.client(StorageService);

    switch (command.name) {
      case 'get':
        return await get(storage, command.type, command.id);
      case 'keys':
        return await keys(storage, command);
      case 'raw':
        return await raw(storage, command);
      case 'check':
        return await check(storage, bundlesPath);
    }
  } finally {
    await session.close();
  }
};

try {
  const { code, message } = await main(process.argv.slice(2));

  if (message !== undefined) console.error(message);
  process.exitCode = code;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
