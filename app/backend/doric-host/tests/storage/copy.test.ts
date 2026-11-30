// `storage-migrate.mjs copy [--source <URL>] [--replace]` (spec
// `docs/designs/grpc-processes.md`, "Persisted data": the commands, "The copy"
// steps 1–11, the stops and "Beside a running host"; slice S87c, T4.10, T4.11,
// T4.19, AC4.9, AC4.13, AC4.19): the built
// `app/backend/doric-host/dist/storage-migrate.mjs` copies a 1.x schema of
// `persistenceFixture`, seeded by `persisted-v1.ts`, in the database of
// `DORIC_TEST_DATABASE_URL`, into a store of its own (`DORIC_STORAGE_PATH`),
// with the bundles `doric-host:build` stages in `dist/bundles`. The cases that
// need the database are skipped when that variable is unset (AC4.20 counts
// T4.10, T4.11 and T4.19 here).
//
// The store is read back as `doric` through `storage.kv/v1` (`withStore` of
// `support.ts`), and as each bundle through `storage/v2` over a test engine
// on the same file (`openTestEngine({ path })` of `storage/testing`). Y7 and
// Y8 run `copyLegacy` in process over an engine session, with `storage/v2`
// wrapped at the client boundary, as does Y14 (S88b) with `Check` wrapped. Y13
// runs `storage-inspect.mjs check` on a copied store. Build first:
// `doric-host:build`, `doric-host:build-storage-scripts` and `sqlite:compile`.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import test, { before, describe, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  create,
  type DescFile,
  fromBinary,
  fromJson,
  type JsonObject,
  type Message,
  toBinary,
  toJson,
} from '@bufbuild/protobuf';
import { discoverBundles, PLATFORM_VERSION } from 'bundle';
import { SecretsService } from 'bundle/contracts/gen/doric/secrets/v1/secrets_pb.js';
import { KvService } from 'bundle/contracts/gen/doric/storage/kv/v1/kv_pb.js';
import {
  CheckResponseSchema,
  InspectResponseSchema,
  StorageService,
} from 'bundle/contracts/gen/doric/storage/v2/storage_pb.js';
import {
  type DoricCaller,
  hostHeartbeatKey,
  identityKey,
  type LayoutMarker,
  LayoutMarkerSchema,
  layoutMarkerKey,
  MigrationProgressSchema,
  migrationKey,
  readStagedCatalogIndex,
  StorageIdentitySchema,
} from 'bundle/platform';
import type { Storage } from 'storage';
import { openTestEngine } from 'storage/testing';

import { openEngineSession } from '../../src/storage/engine-session.js';
import { openLegacy } from '../../src/storage/legacy/read.js';
import {
  type StoredMessages,
  storedMessages,
} from '../../src/storage/persisted-json.js';
import { credentialKey, startHostProcess } from '../helpers/host.js';
import {
  migrationDirectory,
  migrationNames,
  type PersistenceFixture,
} from '../helpers/persistence-fixture.js';
import { startPlatform } from '../helpers/platform.js';
import {
  blobBytes,
  blobHash,
  credentials,
  documents,
  entries,
  largeEventEntry,
  legacyIdentity,
  longOutputEntry,
  mcpServer,
  mcpServerId,
  plainDocuments,
  projectId,
  seededTruncation,
  seedLegacy,
  threadId,
  threadStream,
} from './persisted-v1.js';
import {
  assertHas,
  assertLine,
  documentCounts,
  dump,
  hex,
  hostBundles,
  keysOf,
  legacyFixture,
  linesOf,
  needsDatabase,
  put,
  type Run,
  runInspect,
  runMigrate,
  seededDropped,
  seededFixture,
  tempDir,
  useStaging,
  withStore,
} from './support.js';

/** The last report line after a full copy (Q10). */
const copiedEnding = 'Copied every 1.x row; the layout marker is written.';
/** The last report line after a row stopped the copy (Q10). */
const stoppedEnding =
  'The copy stopped before the marker; run it again after fixing the row.';
const alreadyMigrated = 'Already migrated.';
const sourceChangedMessage =
  'The 1.x database changed after the migration; run with --replace to copy it again, which discards what 2.0.0 wrote.';
const dataWithoutMarkerMessage =
  'The store holds data but no layout marker; nothing was written.';
const upgradeFirstMessage = 'Upgrade to the last 1.x release first.';
const noSourceMessage =
  'No 1.x database: pass --source <URL> or set DORIC_V1_DATABASE_URL.';
const noStoragePathMessage = 'DORIC_STORAGE_PATH is not set.';
const copyUsage =
  'usage: node storage-migrate.mjs copy [--source <URL>] [--replace]';
const commandsUsage =
  'usage: node storage-migrate.mjs init | check-source [--source <URL>] | copy [--source <URL>] [--replace]';
const hostMessage =
  /^A Doric host is using this store \(last seen \d+ s ago on .+\); stop it first\.$/;
const staleLine = /^ignored a stale host heartbeat: last seen \d+ s ago on .+$/;

/** Q10's line for the seeded `storage_type` row, each side normalized and sorted by name. */
const threadIndexesDiffer =
  'indexes differ runtime.thread/v1: 1.x [{"name":"byProject","fields":["projectId","createdKey"],"unique":false}]; descriptors [{"name":"byOpen","fields":["open","createdKey"],"unique":false},{"name":"byParent","fields":["projectId","parentThreadId","createdKey"],"unique":false},{"name":"byProject","fields":["projectId","createdKey"],"unique":false}]';

/** The marker `capOutput` appends (`packages/agent/src/lib/utils/run.ts:297-301`). */
const cutMarker = (omitted: number, length: number): string =>
  `\n… [truncated ${omitted} of ${length} characters]`;

const at = '2026-10-20T09:30:00.000Z';

useStaging();

let messages: StoredMessages;

before(async () => {
  const ids = (await discoverBundles(hostBundles)).map(
    (bundle) => bundle.read?.manifest.id ?? basename(bundle.dir),
  );

  messages = storedMessages(
    (await readStagedCatalogIndex(hostBundles, ids)).registry,
  );
});

/** `copy ...args` with the host's staged bundles, plus `env`. */
const copy = (
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<Run> =>
  runMigrate(['copy', ...args], { DORIC_BUNDLES_PATH: hostBundles, ...env });

/** `copy --source <fixture> ...args` into `storage`. */
const copyInto = (
  fixture: PersistenceFixture,
  storage: string,
  args: readonly string[] = [],
): Promise<Run> =>
  copy(['--source', fixture.url, ...args], { DORIC_STORAGE_PATH: storage });

/** The seeded fixture (`oversized` as asked), copied into a new store; asserts exit 0. */
const copiedFixture = async (
  t: TestContext,
  options: { readonly oversized?: boolean } = {},
): Promise<{ fixture: PersistenceFixture; storage: string; run: Run }> => {
  const fixture = await legacyFixture(t);

  await seedLegacy(fixture.client, options);

  const storage = await tempDir(t, 'copy');
  const run = await copyInto(fixture, storage);

  assert.equal(run.code, 0, run.output);

  return { fixture, storage, run };
};

/** The values of `keys` as `doric` reads them (`undefined` when absent). */
const valuesOf = async (
  doric: DoricCaller,
  keys: readonly Uint8Array[],
): Promise<(Uint8Array | undefined)[]> => {
  const values: (Uint8Array | undefined)[] = [];

  for await (const { value } of doric
    .client(KvService)
    .get({ keys: [...keys] })) {
    values.push(value);
  }

  return values;
};

/** Every key and value of the keyspace, `<key hex>=<value hex>`, in key order. */
const kvDump = async (doric: DoricCaller): Promise<string[]> => {
  const pairs: string[] = [];
  let start = new Uint8Array();

  for (;;) {
    let last: Uint8Array | undefined;
    let count = 0;

    for await (const { key, value } of doric.client(KvService).range({
      start,
      end: Uint8Array.of(0xff),
      limit: 1000,
    })) {
      pairs.push(`${hex(key)}=${hex(value)}`);
      last = key;
      count += 1;
    }

    if (last === undefined || count < 1000) return pairs;
    start = Uint8Array.from([...last, 0]);
  }
};

/** The marker, the migration progress and the identity of `storage`. */
const platformKeys = (
  storage: string,
): Promise<{
  marker: LayoutMarker | undefined;
  migration: Uint8Array | undefined;
  identity: Uint8Array | undefined;
}> =>
  withStore(storage, async (doric) => {
    const [marker, migration, identity] = await valuesOf(doric, [
      layoutMarkerKey,
      migrationKey,
      identityKey,
    ]);

    return {
      marker:
        marker === undefined
          ? undefined
          : fromBinary(LayoutMarkerSchema, marker),
      migration,
      identity,
    };
  });

/** The files of `messages` that declare a type or stream prefix of `owner`. */
const filesOf = (owner: string): DescFile[] => {
  const files = new Set<DescFile>();

  for (const [type, schema] of messages.types) {
    if (type.startsWith(`${owner}.`)) files.add(schema.file);
  }
  for (const [prefix, schema] of messages.streams) {
    if (prefix.startsWith(`${owner}.`)) files.add(schema.file);
  }

  return [...files];
};

/**
 * Runs `use` with a `Storage` per owner over a test engine on `storage`'s
 * file, then stops that engine.
 */
const withBundles = async <T>(
  storage: string,
  use: (bundle: (owner: string) => Promise<Storage>) => Promise<T>,
): Promise<T> => {
  const engine = await openTestEngine({ path: storage });

  try {
    return await use((owner) => engine.storage(owner, filesOf(owner)));
  } finally {
    await engine.close();
  }
};

/** The canonical JSON of a stored message. */
const jsonOf = (message: Message): unknown => {
  const schema = messages.registry.getMessage(message.$typeName);

  assert.ok(schema, message.$typeName);

  return toJson(schema, message, { registry: messages.registry });
};

/** The owner of a type or stream: its text before the first `.`. */
const ownerOf = (name: string): string => name.slice(0, name.indexOf('.'));

/** A `runtime.project/v1` value of `id`, as 1.x wrote it. */
const projectValue = (id: string): JsonObject => ({
  ...(plainDocuments.find(({ type }) => type === 'runtime.project/v1')
    ?.value as JsonObject),
  id,
  createdKey: `${at}|${id}`,
});

describe('storage-migrate.mjs copy', () => {
  test(
    'Y1: over the seeded fixture with an empty store it exits 0 and reports the counts, dropped keys, cuts and index differences, then the copied line',
    needsDatabase,
    async (t) => {
      const fixture = await legacyFixture(t);

      await seedLegacy(fixture.client, { oversized: true });

      const counts = await documentCounts(fixture);
      const storage = await tempDir(t, 'y1');
      const run = await copyInto(fixture, storage);

      assert.equal(run.code, 0, run.output);

      const lines = linesOf(run.stdout);

      for (const [type, n] of counts) {
        assertHas(lines, `${type}: ${n} documents`);
      }
      assertHas(
        lines,
        `runtime.thread.events/: 1 streams, ${entries.length + 3} entries`,
      );
      assertHas(lines, 'blobs: 1');
      assert.deepEqual(
        lines.filter((line) => line.startsWith('dropped ')).sort(),
        seededDropped().sort(),
      );
      assertHas(lines, 'tool outputs cut: 2');
      assertHas(lines, 'events cut: 2');
      assertHas(lines, threadIndexesDiffer);
      assert.deepEqual(
        lines.filter((line) => line.startsWith('failed ')),
        [],
      );
      assert.equal(lines.at(-1), copiedEnding);
    },
  );

  test(
    "Y2: every key is under a bundle's prefix or doric/, the blob under runtime/, the marker holds the source's fingerprint and the counts, no migration progress, and the 1.x identity",
    needsDatabase,
    async (t) => {
      const { fixture, storage } = await copiedFixture(t, { oversized: true });
      const counts = await documentCounts(fixture);
      const keys = await withStore(storage, keysOf);
      const text = (key: string): string =>
        Buffer.from(key, 'hex').toString('latin1');

      for (const key of keys) {
        assert.ok(
          ['core/', 'mcp/', 'runtime/', 'doric/'].some((prefix) =>
            text(key).startsWith(prefix),
          ),
          `${text(key)} is under core/, mcp/, runtime/ or doric/`,
        );
      }

      const blobKeys = keys.filter((key) => text(key).includes(blobHash));

      assert.ok(blobKeys.length > 0, 'the blob is stored');
      for (const key of blobKeys) {
        assert.ok(text(key).startsWith('runtime/'), text(key));
      }

      const { marker, migration, identity } = await platformKeys(storage);

      assert.ok(marker, 'the marker is written');
      assert.equal(marker.version, 1);
      assert.equal(marker.migratedFrom, '1.x');
      assert.equal(marker.platformVersion, PLATFORM_VERSION);

      const { readFingerprint } =
        await import('../../src/storage/legacy/fingerprint.js');
      const source = await openLegacy(fixture.url);
      const fingerprint = await readFingerprint(source).finally(() =>
        source.close(),
      );

      assert.deepEqual(
        {
          lastPosition: marker.source?.lastPosition,
          credentialCount: marker.source?.credentialCount,
          credentialUpdatedAt: marker.source?.credentialUpdatedAt,
          blobDigest: marker.source?.blobDigest,
          typeDigest: marker.source?.typeDigest,
        },
        {
          lastPosition: fingerprint.lastPosition,
          credentialCount: fingerprint.credentialCount,
          credentialUpdatedAt: fingerprint.credentialUpdatedAt,
          blobDigest: fingerprint.blobDigest,
          typeDigest: fingerprint.typeDigest,
        },
      );

      const expected: Record<
        string,
        { documents: number; entries: number; blobs: number }
      > = {};
      const bucket = (owner: string) =>
        (expected[owner] ??= { documents: 0, entries: 0, blobs: 0 });

      for (const [type, n] of counts) bucket(ownerOf(type)).documents += n;
      bucket('runtime').entries += entries.length + 3;
      bucket('runtime').blobs += 1;

      assert.deepEqual(
        Object.fromEntries(
          Object.entries(marker.counts).map(([owner, c]) => [
            owner,
            { documents: c.documents, entries: c.entries, blobs: c.blobs },
          ]),
        ),
        expected,
      );
      assert.equal(migration, undefined, '("meta","migration") is deleted');
      assert.ok(identity, 'the identity is written');

      const stored = fromBinary(StorageIdentitySchema, identity);

      assert.deepEqual(
        { hostId: stored.hostId, storageGeneration: stored.storageGeneration },
        legacyIdentity,
      );
    },
  );

  test(
    'Y3: every document, entry, mark, blob and credential reads back as its owner, the cut values within the limits, and an index query finds the thread',
    needsDatabase,
    async (t) => {
      const { fixture: source, storage } = await copiedFixture(t, {
        oversized: true,
      });

      await withBundles(storage, async (bundle) => {
        for (const fixture of documents) {
          const owned = await bundle(ownerOf(fixture.type));
          const stored = await owned.get({
            type: fixture.type,
            id: fixture.id,
          });

          assert.ok(stored, `${fixture.type} ${fixture.id} is stored`);
          assert.equal(stored.value.$typeName, fixture.typeName);
          assert.deepEqual(
            jsonOf(stored.value),
            fixture.expected,
            fixture.type,
          );
        }

        const runtime = await bundle('runtime');
        const page = await runtime.read({
          stream: threadStream,
          afterSequence: 0,
          limit: 100,
        });

        assert.deepEqual(
          page.entries.map(({ sequence }) => sequence),
          Array.from({ length: entries.length + 3 }, (_, index) => index + 1),
        );
        assert.equal(page.lastSequence, entries.length + 3);
        for (const fixture of entries) {
          const entry = page.entries[fixture.sequence - 1];

          assert.ok(entry);
          assert.deepEqual(jsonOf(entry.value), fixture.expected, fixture.name);
        }

        const longOutput = page.entries[longOutputEntry.sequence - 1];

        assert.ok(longOutput);
        assert.equal(
          (
            jsonOf(longOutput.value) as {
              event: { record: { output: string } };
            }
          ).event.record.output,
          `${'o'.repeat(524_288)}${cutMarker(75_712, 600_000)}`,
        );

        const largeEvent = page.entries[largeEventEntry.sequence - 1];

        assert.ok(largeEvent);

        const largeSchema = messages.registry.getMessage(
          largeEvent.value.$typeName,
        );

        assert.ok(largeSchema);
        assert.ok(
          toBinary(largeSchema, largeEvent.value).length <= 3_145_728,
          'the 4 MiB event is stored within 3 MiB',
        );

        const marked = await runtime.read({
          stream: threadStream,
          afterSequence: seededTruncation.afterSequence + 1,
          limit: 1,
        });

        assert.deepEqual(marked.truncations, [
          {
            afterSequence: seededTruncation.afterSequence,
            atSequence: seededTruncation.atSequence,
          },
        ]);

        const blob = await runtime.getBlob(blobHash);

        assert.ok(blob, 'the blob is stored under runtime/');

        const chunks: Uint8Array[] = [];

        for await (const chunk of blob) chunks.push(chunk);
        assert.deepEqual(Buffer.concat(chunks), blobBytes);

        const found = await runtime.query({
          type: 'runtime.thread/v1',
          index: 'byProject',
          equals: [projectId],
          limit: 10,
        });

        assert.deepEqual(
          found.items.map(({ id }) => id),
          [threadId],
        );
      });

      const kernel = await startPlatform({
        storagePath: storage,
        environment: { DORIC_CREDENTIAL_KEY: credentialKey },
      });

      t.after(() => kernel.close());

      const listed = await kernel.platform.client(SecretsService).list({});

      assert.deepEqual(
        listed.credentials
          .map(({ id, kind, name, username, email }) => ({
            id,
            kind,
            name,
            username: username ?? null,
            email: email ?? null,
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
        // Every source row: `credentials` and the ones 1.x's own migrations
        // inserted (`OPENROUTER_API_KEY`, from `add_credential_store`).
        (
          await source.client.query<{
            id: string;
            kind: string;
            name: string;
            username: string | null;
            email: string | null;
          }>(
            'SELECT "id", "kind", "name", "username", "email" FROM "credential"',
          )
        ).rows
          .map(({ id, kind, name, username, email }) => ({
            id,
            kind,
            name,
            username,
            email,
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      );
      assert.ok(
        credentials.every(({ id }) =>
          listed.credentials.some((listedOne) => listedOne.id === id),
        ),
        'every seeded credential is listed',
      );
    },
  );

  test(
    'Y4: a second run prints Already migrated., exits 0, and leaves every key and value unchanged',
    needsDatabase,
    async (t) => {
      const { fixture, storage } = await copiedFixture(t);
      const before = await withStore(storage, kvDump);
      const again = await copyInto(fixture, storage);

      assert.equal(again.code, 0, again.output);
      assert.deepEqual(linesOf(again.stdout), [alreadyMigrated]);
      assert.deepEqual(await withStore(storage, kvDump), before);
    },
  );

  test(
    'Y5: an unknown type stops the copy with exit 1 naming the row, before the marker; after the row is deleted, the next run copies',
    needsDatabase,
    async (t) => {
      const fixture = await seededFixture(t);

      await fixture.client.query(
        `INSERT INTO "storage_document" ("type", "id", "revision", "value")
         VALUES ('ghost.thing/v1', 'ghost-1', 1, '{}')`,
      );

      const storage = await tempDir(t, 'y5');
      const stopped = await copyInto(fixture, storage);

      assert.equal(stopped.code, 1, stopped.output);

      const lines = linesOf(stopped.stdout);
      const failed = lines.filter((line) => line.startsWith('failed '));

      assert.equal(failed.length, 1, stopped.stdout);
      assert.ok(
        failed[0]?.startsWith('failed ghost.thing/v1 ghost-1: '),
        stopped.stdout,
      );
      assert.equal(lines.at(-1), stoppedEnding);

      const after = await platformKeys(storage);

      assert.equal(after.marker, undefined, 'no marker');
      assert.ok(after.migration, '("meta","migration") stays');

      await fixture.client.query(
        `DELETE FROM "storage_document" WHERE "type" = 'ghost.thing/v1'`,
      );

      const again = await copyInto(fixture, storage);

      assert.equal(again.code, 0, again.output);
      assert.equal(linesOf(again.stdout).at(-1), copiedEnding);

      const copied = await platformKeys(storage);

      assert.ok(copied.marker, 'the marker is written');
      assert.equal(copied.migration, undefined);
    },
  );

  test(
    'Y6: a source short of the last migration exits 2 with the upgrade message and writes no marker',
    needsDatabase,
    async (t) => {
      const names = await migrationNames();
      const fixture = await legacyFixture(t, { applied: names.slice(0, -1) });

      await seedLegacy(fixture.client);

      const storage = await tempDir(t, 'y6');
      const run = await copyInto(fixture, storage);

      assert.equal(run.code, 2, run.output);
      assertLine(run, upgradeFirstMessage);
      assert.equal((await platformKeys(storage)).marker, undefined);
    },
  );

  test(
    'Y6: a source too old for the storage tables exits 2 with the upgrade message, the migrations being checked before the fingerprint',
    needsDatabase,
    async (t) => {
      const names = (await migrationNames()).filter(
        (name) => name < '20261009000000_generic_storage',
      );
      const fixture = await legacyFixture(t, {
        migration: async () =>
          (
            await Promise.all(
              names.map((name) =>
                readFile(`${migrationDirectory}/${name}/migration.sql`, 'utf8'),
              ),
            )
          ).join('\n'),
        applied: names,
      });
      const storage = await tempDir(t, 'y6-old');
      const run = await copyInto(fixture, storage);

      assert.equal(run.code, 2, run.output);
      assertLine(run, upgradeFirstMessage);
      assert.equal((await platformKeys(storage)).marker, undefined);
    },
  );

  test(
    'Y7: a value altered on its way back from Inspect stops the copy with code 1 naming the document, before the marker',
    needsDatabase,
    async (t) => {
      const { copyLegacy } = await import('../../src/storage/migrate/copy.js');
      const fixture = await seededFixture(t);
      const storage = await tempDir(t, 'y7');

      const session = await openEngineSession({
        bundlesPath: hostBundles,
        storagePath: storage,
      });
      let result: Awaited<ReturnType<typeof copyLegacy>>;
      // Closed in this test, not by t.after: the fixture's after-hook, registered
      // first, drops the schema, which waits on the reader's open transaction.
      let source: Awaited<ReturnType<typeof openLegacy>> | undefined;

      try {
        source = await openLegacy(fixture.url);

        const client = session.doric.client(StorageService);
        const inspect: typeof client.inspect = (request, options) => {
          const answer = client.inspect(request, options);
          const scope = request.scope;

          if (
            scope?.case !== 'document' ||
            scope.value.type !== 'runtime.thread/v1'
          ) {
            return answer;
          }

          return (async function* () {
            let flipped = false;

            for await (const part of answer) {
              if (!flipped && part.part.case === 'chunk') {
                const bytes = Uint8Array.from(part.part.value);

                bytes[0] = (bytes[0] ?? 0) ^ 0xff;
                flipped = true;
                yield create(InspectResponseSchema, {
                  part: { case: 'chunk', value: bytes },
                });
              } else {
                yield part;
              }
            }
          })();
        };

        result = await copyLegacy({
          source,
          doric: session.doric,
          storage: { ...client, inspect },
          bundlesPath: hostBundles,
          replace: false,
          now: Date.now,
        });
      } finally {
        await source?.close();
        await session.close();
      }

      assert.equal(result.code, 1, JSON.stringify(result));
      assert.deepEqual(result.report?.slice(-2), [
        `failed runtime.thread/v1 ${threadId}: The value read back differs from the value sent.`,
        stoppedEnding,
      ]);
      assert.equal((await platformKeys(storage)).marker, undefined);
    },
  );

  test(
    'Y8: a value changed between the Import and the read-back stops the copy with code 1 naming the document, before the marker',
    needsDatabase,
    async (t) => {
      const { copyLegacy } = await import('../../src/storage/migrate/copy.js');
      const fixture = await seededFixture(t);
      const storage = await tempDir(t, 'y8');

      const serverSchema = messages.types.get(mcpServer.type);

      assert.ok(serverSchema);

      const changed = fromJson(
        serverSchema,
        { ...mcpServer.expected, name: 'changed' } as JsonObject,
        { registry: messages.registry },
      );
      const session = await openEngineSession({
        bundlesPath: hostBundles,
        storagePath: storage,
      });
      let result: Awaited<ReturnType<typeof copyLegacy>>;
      // Closed in this test, not by t.after: the fixture's after-hook, registered
      // first, drops the schema, which waits on the reader's open transaction.
      let source: Awaited<ReturnType<typeof openLegacy>> | undefined;

      try {
        source = await openLegacy(fixture.url);

        const client = session.doric.client(StorageService);
        let written = false;
        const importCall: typeof client.import = async (requests, options) => {
          let holdsServer = false;
          const seen = async function* () {
            for await (const request of requests) {
              const item = request.item;

              if (
                item?.case === 'document' &&
                item.value.type === mcpServer.type &&
                item.value.id === mcpServerId
              ) {
                holdsServer = true;
              }
              yield request;
            }
          };
          const response = await client.import(seen(), options);

          if (holdsServer && !written) {
            written = true;

            const engine = await openTestEngine({ path: storage });

            try {
              await (
                await engine.storage('mcp', filesOf('mcp'))
              ).commit({
                put: [
                  { type: mcpServer.type, id: mcpServerId, value: changed },
                ],
              });
            } finally {
              await engine.close();
            }
          }

          return response;
        };

        result = await copyLegacy({
          source,
          doric: session.doric,
          storage: { ...client, import: importCall },
          bundlesPath: hostBundles,
          replace: false,
          now: Date.now,
        });
      } finally {
        await source?.close();
        await session.close();
      }

      assert.equal(result.code, 1, JSON.stringify(result));
      assert.deepEqual(result.report?.slice(-2), [
        `failed ${mcpServer.type} ${mcpServerId}: The value read back differs from the value sent.`,
        stoppedEnding,
      ]);
      assert.equal((await platformKeys(storage)).marker, undefined);
    },
  );

  test(
    'Y9: two documents sharing a unique index value stop the copy with exit 1 naming the second, unique_conflict, before the marker',
    needsDatabase,
    async (t) => {
      const fixture = await seededFixture(t);
      const first = '88888888-8888-4888-8888-888888888881';
      const second = '88888888-8888-4888-8888-888888888882';
      const credential = (id: string) =>
        JSON.stringify({
          id,
          kind: 'API_TOKEN',
          name: 'DUPLICATE',
          createdAt: at,
          updatedAt: at,
        });

      await fixture.client.query(
        `INSERT INTO "storage_document" ("type", "id", "revision", "value")
         VALUES ('core.credential/v1', $1, 1, $2::jsonb),
                ('core.credential/v1', $3, 1, $4::jsonb)`,
        [first, credential(first), second, credential(second)],
      );

      const storage = await tempDir(t, 'y9');
      const run = await copyInto(fixture, storage);

      assert.equal(run.code, 1, run.output);

      const lines = linesOf(run.stdout);
      const failed = lines.filter((line) => line.startsWith('failed '));

      assert.equal(failed.length, 1, run.stdout);
      assert.ok(
        failed[0]?.startsWith(`failed core.credential/v1 ${second}: `) &&
          failed[0].endsWith('(unique_conflict)'),
        run.stdout,
      );
      assert.equal(lines.at(-1), stoppedEnding);
      assert.equal((await platformKeys(storage)).marker, undefined);
    },
  );

  test(
    'Y10: a store with a bundle key and no marker exits 2 and keeps the key',
    needsDatabase,
    async (t) => {
      const fixture = await seededFixture(t);
      const storage = await tempDir(t, 'y10');
      const key = new TextEncoder().encode('runtime/x');

      await withStore(storage, (doric) =>
        put(doric, key, new TextEncoder().encode('v')),
      );

      const run = await copyInto(fixture, storage);

      assert.equal(run.code, 2, run.output);
      assertLine(run, dataWithoutMarkerMessage);
      assert.deepEqual(await withStore(storage, keysOf), [hex(key)]);
    },
  );

  test(
    'Y10: a store holding only ("meta","migration") is cleared and copied',
    needsDatabase,
    async (t) => {
      const fixture = await seededFixture(t);
      const storage = await tempDir(t, 'y10-migration');

      await withStore(storage, (doric) =>
        put(
          doric,
          migrationKey,
          toBinary(
            MigrationProgressSchema,
            create(MigrationProgressSchema, { startedAt: 1 }),
          ),
        ),
      );

      const run = await copyInto(fixture, storage);

      assert.equal(run.code, 0, run.output);
      assert.equal(linesOf(run.stdout).at(-1), copiedEnding);

      const { marker, migration } = await platformKeys(storage);

      assert.ok(marker, 'the marker is written');
      assert.equal(migration, undefined);
    },
  );

  test('Y11: a bad copy argument exits 1 with the copy usage', async (t) => {
    const storage = await tempDir(t, 'y11-usage');

    for (const args of [
      ['--frobnicate'],
      ['--replace', '--replace'],
      ['--source', 'postgresql://a', '--source', 'postgresql://b'],
      ['--source'],
    ]) {
      const run = await copy(args, { DORIC_STORAGE_PATH: storage });

      assert.equal(run.code, 1, `${args.join(' ')}: ${run.output}`);
      assertLine(run, copyUsage);
    }
  });

  test('Y11: no URL, or an empty one, exits 1 with the no-source message, before the store is checked', async (t) => {
    const storage = await tempDir(t, 'y11-source');

    for (const [args, env] of [
      [[], { DORIC_STORAGE_PATH: storage }],
      [[], { DORIC_STORAGE_PATH: storage, DORIC_V1_DATABASE_URL: '' }],
      [['--source', ''], { DORIC_STORAGE_PATH: storage }],
      [[], {}],
    ] as const) {
      const run = await copy(args, env);

      assert.equal(run.code, 1, run.output);
      assertLine(run, noSourceMessage);
    }
  });

  test('Y11: DORIC_STORAGE_PATH unset or empty exits 1', async () => {
    for (const value of [undefined, '']) {
      const run = await copy(['--source', 'postgresql://127.0.0.1:1/none'], {
        DORIC_STORAGE_PATH: value,
      });

      assert.equal(run.code, 1, `${JSON.stringify(value)}: ${run.output}`);
      assertLine(run, noStoragePathMessage);
    }
  });

  test('Y11: no command prints the usage that names copy', async () => {
    const run = await runMigrate([], {});

    assert.equal(run.code, 1, run.output);
    assertLine(run, commandsUsage);
  });

  test(
    'Y12: a stream with two truncation marks is copied, and both marks read back',
    needsDatabase,
    async (t) => {
      const fixture = await seededFixture(t);

      await fixture.client.query(
        `INSERT INTO "storage_commit" ("position", "documents", "streams")
         VALUES (8, '[]', $1::jsonb)`,
        [JSON.stringify([threadStream])],
      );
      await fixture.client.query(
        `INSERT INTO "storage_truncation" ("stream", "position", "after_sequence", "at_sequence")
         VALUES ($1, 8, 5, 6)`,
        [threadStream],
      );

      const storage = await tempDir(t, 'y12');
      const run = await copyInto(fixture, storage);

      assert.equal(run.code, 0, run.output);

      await withBundles(storage, async (bundle) => {
        const runtime = await bundle('runtime');
        const marksAt = async (afterSequence: number) =>
          (
            await runtime.read({
              stream: threadStream,
              afterSequence,
              limit: 1,
            })
          ).truncations;

        assert.deepEqual(await marksAt(3), [
          {
            afterSequence: seededTruncation.afterSequence,
            atSequence: seededTruncation.atSequence,
          },
        ]);
        assert.deepEqual(await marksAt(6), [
          { afterSequence: 5, atSequence: 6 },
        ]);
      });
    },
  );

  test(
    'Y13: after the copy, storage-inspect.mjs check exits 0 with no violation and the counts of the marker per bundle',
    needsDatabase,
    async (t) => {
      const { storage } = await copiedFixture(t, { oversized: true });
      const { marker } = await platformKeys(storage);

      assert.ok(marker);

      const run = await runInspect(['check'], {
        DORIC_BUNDLES_PATH: hostBundles,
        DORIC_STORAGE_PATH: storage,
      });

      assert.equal(run.code, 0, run.output);

      const lines = linesOf(run.stdout).map(
        (line) => JSON.parse(line) as JsonObject,
      );

      assert.deepEqual(
        lines.filter((line) => 'problem' in line),
        [],
      );
      assert.ok(
        lines.some(({ prefix }) => prefix === 'doric'),
        run.stdout,
      );

      const bundles = Object.entries(marker.counts);

      assert.ok(bundles.length > 0, 'the marker holds counts');
      for (const [bundle, counts] of bundles) {
        const line = lines.find(({ prefix }) => prefix === bundle);

        assert.ok(line, `a count line for ${bundle}`);
        assert.deepEqual(
          {
            documents: line.documents,
            entries: line.entries,
            blobs: line.blobs,
          },
          {
            documents: counts.documents,
            entries: counts.entries,
            blobs: counts.blobs,
          },
          bundle,
        );
      }
    },
  );

  test(
    'Y14: a Check that counts one more runtime document stops the copy with code 1 naming runtime/ Check, before the marker; a copy without it then copies',
    needsDatabase,
    async (t) => {
      const { copyLegacy } = await import('../../src/storage/migrate/copy.js');
      const fixture = await seededFixture(t);
      const storage = await tempDir(t, 'y14');
      const count = async (sql: string): Promise<number> =>
        Number(
          (await fixture.client.query<{ n: string }>(sql)).rows[0]?.n ?? 0,
        );
      const documents = [...(await documentCounts(fixture))]
        .filter(([type]) => ownerOf(type) === 'runtime')
        .reduce((sum, [, n]) => sum + n, 0);
      const streamEntries = await count(
        `SELECT count(*) AS n FROM "storage_stream_entry" WHERE "stream" LIKE 'runtime.%'`,
      );
      const blobs = await count('SELECT count(*) AS n FROM "storage_blob"');

      const session = await openEngineSession({
        bundlesPath: hostBundles,
        storagePath: storage,
      });
      let result: Awaited<ReturnType<typeof copyLegacy>>;
      // Closed in this test, not by t.after: the fixture's after-hook, registered
      // first, drops the schema, which waits on the reader's open transaction.
      let source: Awaited<ReturnType<typeof openLegacy>> | undefined;

      try {
        source = await openLegacy(fixture.url);

        const client = session.doric.client(StorageService);
        const check: typeof client.check = (request, options) =>
          (async function* () {
            for await (const response of client.check(request, options)) {
              const { part } = response;

              if (part.case === 'count' && part.value.prefix === 'runtime') {
                yield create(CheckResponseSchema, {
                  part: {
                    case: 'count',
                    value: {
                      ...part.value,
                      documents: part.value.documents + 1,
                    },
                  },
                });
              } else {
                yield response;
              }
            }
          })();

        result = await copyLegacy({
          source,
          doric: session.doric,
          storage: { ...client, check },
          bundlesPath: hostBundles,
          replace: false,
          now: Date.now,
        });
      } finally {
        await source?.close();
        await session.close();
      }

      assert.equal(result.code, 1, JSON.stringify(result));
      assert.deepEqual(result.report?.slice(-2), [
        `failed runtime/ Check: Check counted ${documents + 1} documents, ${streamEntries} entries and ${blobs} blobs; the copy wrote ${documents}, ${streamEntries} and ${blobs}.`,
        stoppedEnding,
      ]);
      assert.equal((await platformKeys(storage)).marker, undefined);

      const again = await copyInto(fixture, storage);

      assert.equal(again.code, 0, again.output);
      assert.equal(linesOf(again.stdout).at(-1), copiedEnding);

      const { marker } = await platformKeys(storage);

      assert.ok(marker);
      assert.deepEqual(
        {
          documents: marker.counts.runtime?.documents,
          entries: marker.counts.runtime?.entries,
          blobs: marker.counts.runtime?.blobs,
        },
        { documents, entries: streamEntries, blobs },
      );
    },
  );
});

describe('storage-migrate.mjs copy and the 1.x database (T4.11)', () => {
  test(
    'R1: after the copy and a 2.0.0 write, every 1.x table is as before',
    needsDatabase,
    async (t) => {
      const fixture = await seededFixture(t);
      const before = await dump(fixture);
      const storage = await tempDir(t, 'r1');
      const run = await copyInto(fixture, storage);

      assert.equal(run.code, 0, run.output);

      await withBundles(storage, async (bundle) => {
        const runtime = await bundle('runtime');
        const schema = messages.types.get('runtime.project/v1');
        const project = plainDocuments.find(
          ({ type }) => type === 'runtime.project/v1',
        );

        assert.ok(schema && project);
        await runtime.commit({
          put: [
            {
              type: project.type,
              id: project.id,
              value: fromJson(
                schema,
                { ...project.expected, name: 'Renamed' } as JsonObject,
                { registry: messages.registry },
              ),
            },
          ],
        });
      });

      assert.deepEqual(await dump(fixture), before);
    },
  );

  test(
    'R2: after a 1.x write copy exits 2, and copy --replace copies the new row',
    needsDatabase,
    async (t) => {
      const { fixture, storage } = await copiedFixture(t);
      const added = '99999999-9999-4999-8999-999999999999';

      await fixture.client.query(
        `INSERT INTO "storage_commit" ("position", "documents", "streams")
         VALUES (8, $1::jsonb, '[]')`,
        [JSON.stringify([{ type: 'runtime.project/v1', id: added }])],
      );
      await fixture.client.query(
        `INSERT INTO "storage_document" ("type", "id", "revision", "value", "updated_at")
         VALUES ('runtime.project/v1', $1, 1, $2::jsonb, $3)`,
        [added, JSON.stringify(projectValue(added)), at],
      );

      const refused = await copyInto(fixture, storage);

      assert.equal(refused.code, 2, refused.output);
      assertLine(refused, sourceChangedMessage);

      const replaced = await copyInto(fixture, storage, ['--replace']);

      assert.equal(replaced.code, 0, replaced.output);
      assert.equal(linesOf(replaced.stdout).at(-1), copiedEnding);

      await withBundles(storage, async (bundle) => {
        const stored = await (
          await bundle('runtime')
        ).get({
          type: 'runtime.project/v1',
          id: added,
        });

        assert.ok(stored, 'the new 1.x row is copied');
        assert.equal((jsonOf(stored.value) as { id: string }).id, added);
      });
    },
  );
});

describe('storage-migrate.mjs copy beside a running host (T4.19)', () => {
  test(
    'B1: with a host running copy --replace exits 2 and init writes nothing; after SIGKILL and 61 s copy --replace ignores the stale heartbeat and copies',
    {
      ...needsDatabase,
      timeout: 180_000,
    },
    async (t) => {
      const { fixture, storage } = await copiedFixture(t);
      const host = await startHostProcess(
        { DORIC_STORAGE_PATH: storage },
        { timeoutMs: 120_000 },
      );

      t.after(() => host.close());

      const heartbeatOf = (): Promise<Uint8Array | undefined> =>
        withStore(
          storage,
          async (doric) => (await valuesOf(doric, [hostHeartbeatKey]))[0],
        );
      const deadline = Date.now() + 60_000;

      while ((await heartbeatOf()) === undefined) {
        assert.ok(Date.now() < deadline, 'the host commits a heartbeat');
        await delay(1_000);
      }

      const hostKey = hex(hostHeartbeatKey);
      const withoutHeartbeat = async (): Promise<string[]> =>
        (await withStore(storage, kvDump)).filter(
          (pair) => !pair.startsWith(`${hostKey}=`),
        );
      // The host resumes the copied running thread's prompt at start and fails
      // it (no sandbox), writing the runtime's keys: wait until two snapshots
      // 2 s apart agree, so only the copy and init could change the store.
      const settled = Date.now() + 60_000;
      let before = await withoutHeartbeat();

      for (;;) {
        await delay(2_000);

        const next = await withoutHeartbeat();

        if (JSON.stringify(next) === JSON.stringify(before)) break;
        assert.ok(Date.now() < settled, 'the host settles');
        before = next;
      }

      const refused = await copyInto(fixture, storage, ['--replace']);

      assert.equal(refused.code, 2, refused.output);
      assert.ok(
        refused.output
          .split('\n')
          .some((line) => hostMessage.test(line.trim())),
        refused.output,
      );
      assert.deepEqual(await withoutHeartbeat(), before);

      const init = await runMigrate(['init'], {
        DORIC_BUNDLES_PATH: hostBundles,
        DORIC_STORAGE_PATH: storage,
      });

      assert.equal(init.code, 0, init.output);
      assert.deepEqual(await withoutHeartbeat(), before);

      host.child.kill('SIGKILL');
      await host.exited;
      await delay(61_000);

      const copied = await copyInto(fixture, storage, ['--replace']);

      assert.equal(copied.code, 0, copied.output);

      const lines = linesOf(copied.stdout);

      assert.ok(
        lines.some((line) => staleLine.test(line)),
        copied.stdout,
      );
      assert.equal(lines.at(-1), copiedEnding);
      assert.ok((await platformKeys(storage)).marker, 'the marker is written');
    },
  );
});
