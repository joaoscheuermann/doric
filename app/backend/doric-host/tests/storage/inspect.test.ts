// `storage-inspect.mjs` (spec `docs/designs/grpc-processes.md`, "The storage
// scripts"; slice S88b, T4.13, AC4.11; plan S88 Q7–Q9, Q11, Q12): the built
// `app/backend/doric-host/dist/storage-inspect.mjs` reads a store of its own
// (`DORIC_STORAGE_PATH`) with the bundles `doric-host:build` stages in
// `dist/bundles`. No database is needed.
//
// The store is made once (Q11): `storage-migrate.mjs init`, then one
// `Importer` over the staged registry imports a thread document, both
// credentials of `persisted-v1.ts` (one with a sealed secret), the thread's
// stream with three entries and a mark, and a blob of 1,500,000 bytes, so the
// blob has a chunk record. T1–T5 read that store; T9 then finds it unchanged.
// T6–T8, J1 and V1 damage or write a copy of it, through `storage.kv/v1` as
// `doric` (`withStore` of `support.ts`). V1 and V2 also call
// `src/storage/inspect/render.ts` in process. Build first: `doric-host:build`,
// `doric-host:build-storage-scripts` and `sqlite:compile`.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { after, before, describe, type TestContext } from 'node:test';

import {
  create,
  createFileRegistry,
  type DescFile,
  type FileRegistry,
  fromJson,
  type JsonObject,
  type JsonValue,
  type MessageInitShape,
  toBinary,
  toJson,
} from '@bufbuild/protobuf';
import {
  anyPack,
  FileDescriptorSetSchema,
  ValueSchema,
} from '@bufbuild/protobuf/wkt';
import type { Client } from '@connectrpc/connect';
import { discoverBundles, PLATFORM_VERSION } from 'bundle';
import {
  file_doric_secrets_v1_secrets,
  ListSecretsResponseSchema,
  RedactionsResponseSchema,
  ResolveByKindResponseSchema,
  SecretSchema,
} from 'bundle/contracts/gen/doric/secrets/v1/secrets_pb.js';
import {
  file_doric_settings_v1_settings,
  SettingsEntrySchema,
} from 'bundle/contracts/gen/doric/settings/v1/settings_pb.js';
import { KvService } from 'bundle/contracts/gen/doric/storage/kv/v1/kv_pb.js';
import {
  type InspectItem,
  type InspectRequestSchema,
  StorageService,
} from 'bundle/contracts/gen/doric/storage/v2/storage_pb.js';
import {
  type DoricCaller,
  identityKey,
  layoutMarkerKey,
  readStagedCatalogIndex,
} from 'bundle/platform';

import { Importer } from '../../src/storage/migrate/import.js';
import type { WalkedRow } from '../../src/storage/migrate/source.js';
import {
  type Converted,
  convertCredential,
  convertDocument,
  convertEntry,
  credentialType,
  type StoredMessages,
  storedMessages,
  streamPrefix,
} from '../../src/storage/persisted-json.js';
import {
  credentials,
  entries,
  gitCredentialId,
  thread,
  threadId,
  threadStream,
  tokenCredentialId,
} from './persisted-v1.js';
import {
  assertLine,
  hex,
  hostBundles,
  keysOf,
  linesOf,
  put,
  type Run,
  runInspect,
  runMigrate,
  tempDir,
  useStaging,
  withStore,
} from './support.js';

/** stderr, exit 1: no command, an unknown command, or bad arguments (Q7). */
const usage =
  'usage: node storage-inspect.mjs get <type> <id> | keys [--bundle <id>] [--prefix <element> …] [--limit N] | raw <start hex> <end hex> [--limit N] | check';
const noStoragePathMessage = 'DORIC_STORAGE_PATH is not set.';

const at = new Date('2026-10-20T09:30:00.000Z');

/** The thread document's revision as imported. */
const threadRevision = 3;
/** The entries imported on `threadStream`: sequences 1 to 3. */
const importedEntries = entries.slice(0, 3);
/** A blob larger than a header holds, so it has a chunk record. */
const blobBytes = Uint8Array.from({ length: 1_500_000 }, (_, i) => i % 251);
const blobHash = `sha256:${createHash('sha256').update(blobBytes).digest('hex')}`;

const [gitCredential, tokenCredential] = credentials;

assert.ok(gitCredential?.id === gitCredentialId);
assert.ok(tokenCredential?.id === tokenCredentialId);

useStaging();

let registry: FileRegistry;
let messages: StoredMessages;
/** The store T1–T5 and T9 read. */
let base = '';

/** One answered key with its value's chunks joined. */
interface Inspected {
  readonly item: InspectItem;
  readonly value: Uint8Array;
}

/** What the store holds, read in `before` through `storage/v2` and `storage.kv/v1`. */
interface Facts {
  /** Every key in hex, in key order (`keysOf`). */
  readonly keys: readonly string[];
  /** Every `<key hex>=<value hex>`, in key order. */
  readonly dump: readonly string[];
  readonly thread: Inspected;
  /** The thread's index entries (tuple's last element the id), in key order. */
  readonly threadIndexes: readonly Inspected[];
  readonly git: Inspected;
  readonly token: Inspected;
  /** The stream's entries, in sequence order. */
  readonly entries: readonly Inspected[];
  readonly blob: Inspected;
  readonly blobChunk: Inspected;
  /** One `("schema", hash)` record under `runtime/`. */
  readonly schema: Inspected;
  /** `("type", "runtime.thread/v1")` under `runtime/`. */
  readonly threadType: Inspected;
}

let facts: Facts;

/** `elements` as an `Inspect` tuple. */
const tupleOf = (...elements: JsonValue[]) =>
  elements.map((element) => fromJson(ValueSchema, element));

/** An answered item's tuple as JSON. */
const tupleJson = (item: InspectItem): JsonValue[] =>
  item.tuple.map((element) => toJson(ValueSchema, element));

/** Every item of `storage/v2.Inspect(request)` as `doric`, chunks joined. */
const inspected = async (
  doric: DoricCaller,
  request: MessageInitShape<typeof InspectRequestSchema>,
): Promise<Inspected[]> => {
  const items: { item: InspectItem; value: Uint8Array }[] = [];

  for await (const { part } of doric.client(StorageService).inspect(request)) {
    if (part.case === 'item') {
      items.push({ item: part.value, value: new Uint8Array() });
    } else if (part.case === 'chunk') {
      const last = items.at(-1);

      assert.ok(last, 'a chunk follows an item');
      last.value = Uint8Array.from([...last.value, ...part.value]);
    }
  }

  return items;
};

/** The one item of `request`. */
const inspectedOne = async (
  doric: DoricCaller,
  request: MessageInitShape<typeof InspectRequestSchema>,
): Promise<Inspected> => {
  const items = await inspected(doric, request);

  assert.equal(items.length, 1, JSON.stringify(request));

  return items[0] as Inspected;
};

/** The items under `bundle`'s prefix whose tuple starts with `tuple`. */
const tuples = (
  doric: DoricCaller,
  bundle: string,
  ...tuple: JsonValue[]
): Promise<Inspected[]> =>
  inspected(doric, {
    scope: {
      case: 'tuples',
      value: { bundle, tuple: tupleOf(...tuple), limit: 1000 },
    },
  });

/** Every key and value of the keyspace, `<key hex>=<value hex>`, in key order. */
const kvDump = async (doric: DoricCaller): Promise<string[]> => {
  const pairs: string[] = [];

  for await (const { key, value } of doric.client(KvService).range({
    start: new Uint8Array(),
    end: Uint8Array.of(0xff),
    limit: 1000,
  })) {
    pairs.push(`${hex(key)}=${hex(value)}`);
  }

  return pairs;
};

/** Commits a delete of `key` as `doric`. */
const remove = async (doric: DoricCaller, key: Uint8Array): Promise<void> => {
  async function* items() {
    yield { item: { case: 'delete' as const, value: key } };
  }

  await doric.client(KvService).commit(items());
};

/** The thread's message, converted as `copy` converts it. */
const threadConverted = (): Converted =>
  convertDocument(messages, thread.type, thread.id, thread.value);

/** The canonical JSON of a converted value. */
const jsonOf = (converted: Converted): JsonValue =>
  toJson(converted.schema, converted.message, { registry });

/** The rows the store is made of, in walk order. */
const rows = (): WalkedRow[] => {
  const prefix = streamPrefix(messages, threadStream);

  assert.ok(prefix, threadStream);

  return [
    {
      kind: 'document',
      row: {
        type: thread.type,
        id: thread.id,
        revision: threadRevision,
        value: thread.value,
        updatedAt: at,
      },
      converted: threadConverted(),
    },
    ...credentials.map(
      (row): WalkedRow => ({
        kind: 'credential',
        row,
        converted: convertCredential(messages, row),
      }),
    ),
    {
      kind: 'stream',
      row: { stream: threadStream, lastSequence: importedEntries.length },
      prefix,
    },
    ...importedEntries.map(
      ({ sequence, value }): WalkedRow => ({
        kind: 'entry',
        row: { stream: threadStream, sequence, value, createdAt: at },
        converted: convertEntry(messages, threadStream, value),
      }),
    ),
    {
      kind: 'blob',
      row: { hash: blobHash, bytes: blobBytes, size: blobBytes.length },
    },
    {
      kind: 'truncation',
      row: {
        stream: threadStream,
        position: 7,
        afterSequence: importedEntries.length,
        atSequence: importedEntries.length,
      },
      prefix,
    },
  ];
};

/**
 * Makes the base store and reads `facts`, once. Each suite's `before` awaits
 * it: the root `before` of `useStaging` runs beside the root's other hooks,
 * not before them.
 */
let made: Promise<void> | undefined;

const makeBase = async (): Promise<void> => {
  const ids = (await discoverBundles(hostBundles)).map(
    (bundle) => bundle.read?.manifest.id ?? basename(bundle.dir),
  );

  registry = (await readStagedCatalogIndex(hostBundles, ids)).registry;
  messages = storedMessages(registry);
  base = await mkdtemp(join(tmpdir(), 'doric-s88b-base-'));

  const init = await runMigrate(['init'], {
    DORIC_BUNDLES_PATH: hostBundles,
    DORIC_STORAGE_PATH: base,
  });

  assert.equal(init.code, 0, init.output);

  facts = await withStore(base, async (doric) => {
    const importer = new Importer({
      storage: doric.client(StorageService),
      registry,
    });

    for (const row of rows()) await importer.add(row);
    await importer.finish();

    const document = (type: string, id: string) =>
      inspectedOne(doric, {
        scope: { case: 'document', value: { type, id } },
      });
    const [blob, ...blobRest] = await tuples(doric, 'runtime', 'blob');
    const [blobChunk] = await tuples(doric, 'runtime', 'blob.chunk');
    const [schema] = await tuples(doric, 'runtime', 'schema');
    const [threadType] = await tuples(doric, 'runtime', 'type', thread.type);

    assert.ok(blob && blobRest.length === 0, 'one blob');
    assert.ok(blobChunk, 'the blob has a chunk record');
    assert.ok(schema, 'runtime has a schema record');
    assert.ok(threadType, 'runtime.thread/v1 is declared');

    return {
      keys: await keysOf(doric),
      dump: await kvDump(doric),
      thread: await document(thread.type, threadId),
      threadIndexes: (await tuples(doric, 'runtime', 'idx')).filter(
        ({ item }) => tupleJson(item).at(-1) === threadId,
      ),
      git: await document(credentialType, gitCredentialId),
      token: await document(credentialType, tokenCredentialId),
      entries: await tuples(doric, 'runtime', 'stream.entry', threadStream),
      blob,
      blobChunk,
      schema,
      threadType,
    };
  });

  assert.equal(facts.entries.length, importedEntries.length);
  assert.ok(facts.threadIndexes.length > 0, 'the thread has index entries');
};

const useBase = (): void => {
  before(async () => {
    made ??= makeBase();
    await made;
  });
};

after(async () => {
  if (base !== '') await rm(base, { recursive: true, force: true });
});

/** The tool over `storage` with the host's staged bundles. */
const inspectOn = (storage: string, args: readonly string[]): Promise<Run> =>
  runInspect(args, {
    DORIC_STORAGE_PATH: storage,
    DORIC_BUNDLES_PATH: hostBundles,
  });

/** stdout's lines, each one JSON object. */
const jsonLines = (run: Run): JsonObject[] =>
  linesOf(run.stdout).map((line) => JSON.parse(line) as JsonObject);

/** A copy of the base store, removed after `t`. */
const storeCopy = async (t: TestContext, name: string): Promise<string> => {
  const dir = await tempDir(t, name);

  await cp(base, dir, { recursive: true });

  return dir;
};

/** The violation lines of `check` (its own `marker_missing` and `unknown_prefix` included). */
const problems = (lines: readonly JsonObject[]): JsonObject[] =>
  lines.filter((line) => 'problem' in line);

/** The count lines of `check`. */
const counts = (lines: readonly JsonObject[]): JsonObject[] =>
  lines.filter((line) => !('problem' in line));

const doricPrefix = hex(Buffer.from('doric/'));

const sortedJson = (values: readonly unknown[]): string[] =>
  values.map((value) => JSON.stringify(value)).sort();

describe('storage-inspect.mjs get, keys and raw', () => {
  useBase();

  test('T1: get prints the document line with its revision, size, decoded index keys and value; an absent document exits 1', async () => {
    const run = await inspectOn(base, ['get', thread.type, threadId]);

    assert.equal(run.code, 0, run.output);

    const lines = jsonLines(run);

    assert.equal(lines.length, 1, run.stdout);

    const line = lines[0] as JsonObject;
    const record = JSON.parse(facts.thread.item.recordJson) as JsonObject;

    assert.deepEqual(Object.keys(line), [
      'key',
      'type',
      'id',
      'revision',
      'size',
      'updatedAt',
      'indexKeys',
      'value',
    ]);
    assert.equal(line.key, hex(facts.thread.item.key));
    assert.equal(line.type, thread.type);
    assert.equal(line.id, threadId);
    assert.deepEqual(line.revision, record.revision);
    assert.equal(Number(line.revision), threadRevision);
    assert.equal(line.size, threadConverted().bytes.length);
    assert.deepEqual(line.updatedAt, record.updatedAt);
    assert.ok(Array.isArray(line.indexKeys), JSON.stringify(line.indexKeys));
    for (const indexKey of line.indexKeys) {
      assert.ok(
        Array.isArray(indexKey) && indexKey[0] === 'idx',
        JSON.stringify(indexKey),
      );
    }
    assert.deepEqual(
      sortedJson(line.indexKeys),
      sortedJson(facts.threadIndexes.map(({ item }) => tupleJson(item))),
    );
    assert.deepEqual(line.value, jsonOf(threadConverted()));

    const absent = await inspectOn(base, ['get', thread.type, 'absent']);

    assert.equal(absent.code, 1, absent.output);
    assertLine(absent, 'The document runtime.thread/v1 absent is not stored.');
    assert.equal(absent.stdout, '');
  });

  test('T1: get of a credential prints a set sealedSecret as "[sealed]", and one without a secret as stored', async () => {
    assert.ok(gitCredential && tokenCredential);

    const git = await inspectOn(base, ['get', credentialType, gitCredentialId]);

    assert.equal(git.code, 0, git.output);
    assert.deepEqual(jsonLines(git)[0]?.value, {
      ...(jsonOf(convertCredential(messages, gitCredential)) as JsonObject),
      sealedSecret: '[sealed]',
    });

    const token = await inspectOn(base, [
      'get',
      credentialType,
      tokenCredentialId,
    ]);

    assert.equal(token.code, 0, token.output);

    const value = jsonLines(token)[0]?.value as JsonObject;

    assert.deepEqual(
      value,
      jsonOf(convertCredential(messages, tokenCredential)),
    );
    assert.equal('sealedSecret' in value, false);
  });

  test('T2: keys --bundle --prefix prints the stream entries with their tuples and versions, at most --limit', async () => {
    const prefix = [
      '--bundle',
      'runtime',
      '--prefix',
      '"stream.entry"',
      '--prefix',
      JSON.stringify(threadStream),
    ];
    const run = await inspectOn(base, ['keys', ...prefix]);

    assert.equal(run.code, 0, run.output);

    const lines = jsonLines(run);

    for (const line of lines) {
      assert.deepEqual(Object.keys(line), [
        'key',
        'prefix',
        'tuple',
        'version',
      ]);
      assert.equal(line.prefix, 'runtime');
      assert.ok(
        typeof line.version === 'number' &&
          Number.isInteger(line.version) &&
          line.version > 0,
        JSON.stringify(line),
      );
    }
    assert.deepEqual(
      lines.map(({ tuple }) => tuple),
      importedEntries.map(({ sequence }) => [
        'stream.entry',
        threadStream,
        sequence,
      ]),
    );
    assert.deepEqual(
      lines.map(({ key }) => key),
      facts.entries.map(({ item }) => hex(item.key)),
    );

    const limited = await inspectOn(base, ['keys', ...prefix, '--limit', '2']);

    assert.equal(limited.code, 0, limited.output);
    assert.deepEqual(jsonLines(limited), lines.slice(0, 2));

    const second = await inspectOn(base, ['keys', ...prefix, '--prefix', '2']);

    assert.equal(second.code, 0, second.output);
    assert.deepEqual(jsonLines(second), [lines[1]]);

    const text = await inspectOn(base, ['keys', ...prefix, '--prefix', '"2"']);

    assert.equal(text.code, 0, text.output);
    assert.deepEqual(jsonLines(text), [], 'the string "2" is not the number 2');
  });

  test('T2: keys without --bundle prints the keys of every prefix in key order, 100 by default', async () => {
    const all = await inspectOn(base, ['keys', '--limit', '1000']);

    assert.equal(all.code, 0, all.output);

    const lines = jsonLines(all);

    assert.deepEqual(
      lines.map(({ key }) => key),
      facts.keys,
    );
    assert.ok(lines.some(({ prefix }) => prefix === 'doric'));
    assert.ok(lines.some(({ prefix }) => prefix === 'runtime'));
    assert.ok(lines.some(({ prefix }) => prefix === 'core'));

    const three = await inspectOn(base, ['keys', '--limit', '3']);

    assert.equal(three.code, 0, three.output);
    assert.deepEqual(jsonLines(three), lines.slice(0, 3));

    const byDefault = await inspectOn(base, ['keys']);

    assert.equal(byDefault.code, 0, byDefault.output);
    assert.deepEqual(jsonLines(byDefault), lines.slice(0, 100));
  });

  test('T3: raw over doric/ prints the marker and the identity decoded', async () => {
    const run = await inspectOn(base, ['raw', doricPrefix, `${doricPrefix}ff`]);

    assert.equal(run.code, 0, run.output);

    const lines = jsonLines(run);

    assert.deepEqual(
      lines.map(({ key }) => key),
      facts.keys.filter((key) => key.startsWith(doricPrefix)),
    );

    const stored = (key: Uint8Array): string | undefined =>
      facts.dump
        .find((pair) => pair.startsWith(`${hex(key)}=`))
        ?.slice(hex(key).length + 1);
    const marker = lines.find(({ key }) => key === hex(layoutMarkerKey));
    const identity = lines.find(({ key }) => key === hex(identityKey));

    assert.ok(marker && identity, run.stdout);
    for (const line of [marker, identity]) {
      assert.deepEqual(Object.keys(line), [
        'key',
        'prefix',
        'tuple',
        'version',
        'value',
        'decoded',
      ]);
      assert.equal(line.prefix, 'doric');
    }
    assert.equal(marker.value, stored(layoutMarkerKey));
    assert.equal(identity.value, stored(identityKey));

    const decodedMarker = marker.decoded as JsonObject;
    const decodedIdentity = identity.decoded as JsonObject;

    assert.equal(decodedMarker.version, 1);
    assert.equal(decodedMarker.migratedFrom, 'none');
    assert.equal(decodedMarker.platformVersion, PLATFORM_VERSION);
    assert.equal(decodedIdentity.storageGeneration, 1);
    assert.match(
      String(decodedIdentity.hostId),
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  test('T3: raw over the credential prints its record and its value decoded, sealedSecret "[sealed]"', async () => {
    assert.ok(gitCredential);

    const key = hex(facts.git.item.key);
    const run = await inspectOn(base, ['raw', key, `${key}00`]);

    assert.equal(run.code, 0, run.output);

    const lines = jsonLines(run);
    const converted = convertCredential(messages, gitCredential);

    assert.equal(lines.length, 1, run.stdout);

    const line = lines[0] as JsonObject;

    assert.deepEqual(Object.keys(line), [
      'key',
      'prefix',
      'tuple',
      'version',
      'value',
      'record',
      'decoded',
    ]);
    assert.equal(line.key, key);
    assert.equal(line.prefix, 'core');
    assert.deepEqual(line.tuple, ['doc', credentialType, gitCredentialId]);
    assert.equal(line.value, hex(converted.bytes));
    assert.deepEqual(line.record, JSON.parse(facts.git.item.recordJson));
    assert.deepEqual(line.decoded, {
      ...(jsonOf(converted) as JsonObject),
      sealedSecret: '[sealed]',
    });
  });

  test("T3: raw over a stream entry prints its value decoded with the owner's current schema", async () => {
    const [first] = facts.entries;
    const [firstEntry] = importedEntries;

    assert.ok(first && firstEntry);

    const key = hex(first.item.key);
    const run = await inspectOn(base, ['raw', key, `${key}00`]);

    assert.equal(run.code, 0, run.output);

    const line = jsonLines(run)[0] as JsonObject;

    assert.deepEqual(line.tuple, ['stream.entry', threadStream, 1]);
    assert.deepEqual(line.record, JSON.parse(first.item.recordJson));
    assert.deepEqual(
      line.decoded,
      jsonOf(convertEntry(messages, threadStream, firstEntry.value)),
    );
  });

  test('T3: raw over a schema record prints its value with "undecoded":true', async () => {
    const key = hex(facts.schema.item.key);
    const run = await inspectOn(base, ['raw', key, `${key}00`]);

    assert.equal(run.code, 0, run.output);

    const lines = jsonLines(run);

    assert.equal(lines.length, 1, run.stdout);

    const line = lines[0] as JsonObject;

    assert.deepEqual(Object.keys(line), [
      'key',
      'prefix',
      'tuple',
      'version',
      'value',
      'undecoded',
    ]);
    assert.equal(line.undecoded, true);
    assert.equal(line.value, hex(facts.schema.value));
    assert.equal(line.prefix, 'runtime');
  });

  test('T4: bad arguments exit 1 with the usage before the environment is read; DORIC_STORAGE_PATH unset or empty exits 1', async () => {
    const bad: readonly (readonly string[])[] = [
      [],
      ['bogus'],
      ['get', thread.type],
      ['get', thread.type, threadId, 'extra'],
      ['keys', '--prefix', '"a"'],
      ['keys', '--limit', '0'],
      ['keys', '--limit', '1001'],
      ['keys', '--limit', 'x'],
      ['keys', '--limit', '1.5'],
      ['keys', '--limit', '5', '--limit', '6'],
      ['keys', '--bundle'],
      ['keys', '--bundle', 'runtime', '--bundle', 'core'],
      ['keys', '--bundle', 'runtime', '--prefix'],
      ['keys', '--bundle', 'runtime', '--prefix', 'stream.entry'],
      ['keys', '--other'],
      ['raw', 'zz', '00'],
      ['raw', '00'],
      ['raw', '0', '00'],
      ['raw', '00', 'ff', '--limit', '0'],
      ['check', 'extra'],
    ];

    for (const args of bad) {
      const run = await runInspect(args, {});

      assert.equal(run.code, 1, `${args.join(' ')}: ${run.output}`);
      assertLine(run, usage);
      assert.equal(run.stdout, '', args.join(' '));
    }

    for (const storage of [undefined, '']) {
      const run = await runInspect(['check'], {
        DORIC_BUNDLES_PATH: hostBundles,
        DORIC_STORAGE_PATH: storage,
      });

      assert.equal(run.code, 1, run.output);
      assertLine(run, noStoragePathMessage);
    }
  });
});

describe('storage-inspect.mjs check', () => {
  useBase();

  test('T5: on the made store check exits 0 with no violation and the counts of doric, core and runtime', async () => {
    const run = await inspectOn(base, ['check']);

    assert.equal(run.code, 0, run.output);

    const lines = jsonLines(run);

    assert.deepEqual(problems(lines), []);

    for (const line of counts(lines)) {
      assert.deepEqual(Object.keys(line), [
        'prefix',
        'keys',
        'documents',
        'entries',
        'blobs',
      ]);
    }

    const keysUnder = (prefix: string): number =>
      facts.keys.filter((key) => key.startsWith(hex(Buffer.from(`${prefix}/`))))
        .length;

    assert.deepEqual(counts(lines), [
      {
        prefix: 'core',
        keys: keysUnder('core'),
        documents: credentials.length,
        entries: 0,
        blobs: 0,
      },
      {
        prefix: 'doric',
        keys: keysUnder('doric'),
        documents: 0,
        entries: 0,
        blobs: 0,
      },
      {
        prefix: 'runtime',
        keys: keysUnder('runtime'),
        documents: 1,
        entries: importedEntries.length,
        blobs: 1,
      },
    ]);
  });

  test("T6: after one of the thread's index entries is deleted, check exits 1 with index_missing at the document", async (t) => {
    const storage = await storeCopy(t, 't6');
    const [entry] = facts.threadIndexes;

    assert.ok(entry);
    await withStore(storage, (doric) => remove(doric, entry.item.key));

    const run = await inspectOn(storage, ['check']);

    assert.equal(run.code, 1, run.output);

    const lines = jsonLines(run);

    assert.ok(
      problems(lines).some(
        (line) =>
          line.problem === 'index_missing' &&
          line.prefix === 'runtime' &&
          line.key === hex(facts.thread.item.key),
      ),
      run.output,
    );
    assert.ok(
      problems(lines).every(
        (line) => typeof line.message === 'string' && line.message !== '',
      ),
    );
    assert.ok(
      counts(lines).some(({ prefix }) => prefix === 'runtime'),
      'the counts follow the violations',
    );
  });

  test("T7: after the blob's chunk record is deleted, check exits 1 with chunk_missing at the blob", async (t) => {
    const storage = await storeCopy(t, 't7');

    await withStore(storage, (doric) =>
      remove(doric, facts.blobChunk.item.key),
    );

    const run = await inspectOn(storage, ['check']);

    assert.equal(run.code, 1, run.output);
    assert.ok(
      problems(jsonLines(run)).some(
        (line) =>
          line.problem === 'chunk_missing' &&
          line.prefix === 'runtime' &&
          line.key === hex(facts.blob.item.key),
      ),
      run.output,
    );
  });

  test('T8: a key under ghost/ makes check exit 1 with unknown_prefix ghost; a deleted marker with marker_missing', async (t) => {
    const ghost = await storeCopy(t, 't8-ghost');

    await withStore(ghost, (doric) =>
      put(doric, Buffer.from('ghost/x'), Buffer.from('boo')),
    );

    const ghostRun = await inspectOn(ghost, ['check']);

    assert.equal(ghostRun.code, 1, ghostRun.output);
    assert.ok(
      problems(jsonLines(ghostRun)).some(
        (line) => line.problem === 'unknown_prefix' && line.prefix === 'ghost',
      ),
      ghostRun.output,
    );

    const unmarked = await storeCopy(t, 't8-marker');

    await withStore(unmarked, (doric) => remove(doric, layoutMarkerKey));

    const unmarkedRun = await inspectOn(unmarked, ['check']);

    assert.equal(unmarkedRun.code, 1, unmarkedRun.output);
    assert.deepEqual(
      problems(jsonLines(unmarkedRun)).map(({ problem, prefix }) => ({
        problem,
        prefix,
      })),
      [{ problem: 'marker_missing', prefix: 'doric' }],
    );
  });

  test('T9: after the reads of T1–T8 and one of each command, the store holds the same keys and values, byte for byte', async () => {
    for (const args of [
      ['get', thread.type, threadId],
      ['get', thread.type, 'absent'],
      ['keys', '--limit', '1000'],
      ['raw', '', 'ff', '--limit', '1000'],
      ['check'],
    ]) {
      const run = await inspectOn(base, args);

      assert.equal(
        run.code,
        args[2] === 'absent' ? 1 : 0,
        `${args.join(' ')}: ${run.output}`,
      );
    }

    const dump = await withStore(base, kvDump);

    assert.deepEqual(dump, facts.dump);
  });
});

describe('storage-inspect.mjs beside a host and its renderer', () => {
  useBase();

  test('J1: with a read-write session on the store, keys sees its committed key and exits 0, and the session commits again', async (t) => {
    const storage = await storeCopy(t, 'j1');
    const first = Buffer.from('ghost/j1-first');
    const second = Buffer.from('ghost/j1-second');

    await withStore(storage, async (doric) => {
      await put(doric, first, Buffer.from('1'));

      const run = await inspectOn(storage, ['keys', '--limit', '1000']);

      assert.equal(run.code, 0, run.output);
      assert.ok(
        jsonLines(run).some(({ key }) => key === hex(first)),
        run.output,
      );

      await put(doric, second, Buffer.from('2'));

      assert.ok((await keysOf(doric)).includes(hex(second)));
    });
  });

  test('V1: a document whose type has no stored declaration renders undefined, and get prints its value in hex with "undecoded":true', async (t) => {
    const { Schemas, decodeValue } =
      await import('../../src/storage/inspect/render.js');
    const nothing = {
      inspect: () => (async function* () {})(),
    } as unknown as Client<typeof StorageService>;
    const schemas = new Schemas(nothing);
    const bytes = threadConverted().bytes;

    assert.equal(await schemas.document(thread.type, bytes), undefined);
    assert.equal(await schemas.entry(threadStream, bytes), undefined);
    assert.equal(
      decodeValue(registry, 'doric.no.such.v1.Message', bytes),
      undefined,
    );
    assert.equal(
      decodeValue(
        registry,
        threadConverted().schema.typeName,
        Uint8Array.of(0xff),
      ),
      undefined,
    );

    const storage = await storeCopy(t, 'v1');

    await withStore(storage, (doric) =>
      remove(doric, facts.threadType.item.key),
    );

    const run = await inspectOn(storage, ['get', thread.type, threadId]);

    assert.equal(run.code, 0, run.output);

    const line = jsonLines(run)[0] as JsonObject;

    assert.deepEqual(Object.keys(line), [
      'key',
      'type',
      'id',
      'revision',
      'size',
      'updatedAt',
      'indexKeys',
      'value',
      'undecoded',
    ]);
    assert.equal(line.value, hex(bytes));
    assert.equal(line.undecoded, true);
  });

  test('V2: secret fields render as "[redacted]" at any depth, a list whole and inside Any; other fields are unchanged', async () => {
    const { decodeValue, redact } =
      await import('../../src/storage/inspect/render.js');

    /** The set of `files` and their imports, imports first, as a store holds it. */
    const setOf = (...files: DescFile[]): FileRegistry => {
      const ordered: DescFile[] = [];
      const seen = new Set<DescFile>();
      const visit = (file: DescFile): void => {
        if (seen.has(file)) return;
        seen.add(file);
        file.dependencies.forEach(visit);
        ordered.push(file);
      };

      files.forEach(visit);

      return createFileRegistry(
        create(FileDescriptorSetSchema, {
          file: ordered.map((file) => file.proto),
        }),
      );
    };
    const secrets = setOf(
      file_doric_secrets_v1_secrets,
      file_doric_settings_v1_settings,
    );
    const secret = create(SecretSchema, {
      id: 'c1',
      kind: 'GIT',
      name: 'github',
      username: 'jao',
      secret: 'ghp_clear',
    });
    const redacted = {
      id: 'c1',
      kind: 'GIT',
      name: 'github',
      username: 'jao',
      secret: '[redacted]',
    };

    assert.deepEqual(
      decodeValue(
        secrets,
        'doric.secrets.v1.Secret',
        toBinary(SecretSchema, secret),
      ),
      redacted,
    );
    assert.deepEqual(
      decodeValue(
        secrets,
        'doric.secrets.v1.Secret',
        toBinary(
          SecretSchema,
          create(SecretSchema, { id: 'c2', kind: 'GIT', name: 'none' }),
        ),
      ),
      { id: 'c2', kind: 'GIT', name: 'none' },
      'an absent secret stays absent',
    );
    assert.deepEqual(
      decodeValue(
        secrets,
        'doric.secrets.v1.ResolveByKindResponse',
        toBinary(
          ResolveByKindResponseSchema,
          create(ResolveByKindResponseSchema, { secret }),
        ),
      ),
      { secret: redacted },
    );
    assert.deepEqual(
      decodeValue(
        secrets,
        'doric.secrets.v1.ListSecretsResponse',
        toBinary(
          ListSecretsResponseSchema,
          create(ListSecretsResponseSchema, { secrets: [secret, secret] }),
        ),
      ),
      { secrets: [redacted, redacted] },
    );
    assert.deepEqual(
      decodeValue(
        secrets,
        'doric.secrets.v1.RedactionsResponse',
        toBinary(
          RedactionsResponseSchema,
          create(RedactionsResponseSchema, { redactions: ['a', 'b'] }),
        ),
      ),
      { redactions: '[redacted]' },
    );
    assert.deepEqual(
      decodeValue(
        secrets,
        'doric.settings.v1.SettingsEntry',
        toBinary(
          SettingsEntrySchema,
          create(SettingsEntrySchema, {
            value: anyPack(SecretSchema, secret),
            version: '1.0.0',
          }),
        ),
      ),
      {
        value: {
          '@type': 'type.googleapis.com/doric.secrets.v1.Secret',
          ...redacted,
        },
        version: '1.0.0',
      },
    );

    const settingsEntry = secrets.getMessage('doric.settings.v1.SettingsEntry');

    assert.ok(settingsEntry);

    const unresolved: JsonObject = {
      value: { '@type': 'type.googleapis.com/doric.no.such.v1.Message', a: 1 },
    };
    const copy = structuredClone(unresolved);

    assert.deepEqual(
      redact(settingsEntry, unresolved, secrets),
      copy,
      'an Any the registry cannot resolve is left as is',
    );

    const plain: JsonObject = { ...redacted, secret: 'ghp_clear' };
    const schema = secrets.getMessage('doric.secrets.v1.Secret');

    assert.ok(schema);
    assert.deepEqual(redact(schema, plain, secrets), redacted);
    assert.equal(plain.secret, 'ghp_clear', 'redact does not mutate its input');
  });
});
