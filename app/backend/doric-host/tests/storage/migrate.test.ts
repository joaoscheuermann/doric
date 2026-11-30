// `storage-migrate.mjs init` (spec `docs/designs/grpc-processes.md`,
// "Persisted data" and "The storage scripts"; slice S83b, T4.10, AC4.13,
// AC4.17): the built `app/backend/doric-host/dist/storage-migrate.mjs` is
// spawned over a staging directory that holds `sqlite`, staged here from
// `bundles/foundation/sqlite` with its debug engine in `dist/target` (as
// `packages/bundle/tests/support/staged-sqlite.ts` stages it), and the
// fixture core `kv-core` (M7); each test has its own `DORIC_STORAGE_PATH`.
// The store is read and seeded by a reduced platform of the test's own,
// `sqlite` as core, as the caller `doric`. Build first:
// `doric-host:build-storage-scripts` and the spec compilation.
//
// `storage-migrate.mjs check-source` (slice S86, T4.14, AC4.13) runs over a
// 1.x schema of `persistenceFixture` in the database of
// `DORIC_TEST_DATABASE_URL`, seeded by `persisted-v1.ts`, with the bundles
// `doric-host:build` stages in `dist/bundles`; its cases are skipped when
// that variable is unset.

import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { describe } from 'node:test';

import { fromBinary } from '@bufbuild/protobuf';
import { PLATFORM_VERSION } from 'bundle';
import { CatalogService } from 'bundle/contracts/gen/doric/platform/catalog/v1/catalog_pb.js';
import {
  identityKey,
  LayoutMarkerSchema,
  layoutMarkerKey,
  StorageIdentitySchema,
} from 'bundle/platform';

import { migrationNames } from '../helpers/persistence-fixture.js';
import {
  entries,
  largeEventEntry,
  longOutputEntry,
  seedLegacy,
  stillLargeEntry,
  thread,
  threadStream,
} from './persisted-v1.js';
import {
  assertHas,
  assertLine,
  boot,
  documentCounts,
  dump,
  hex,
  hostBundles,
  hostRoot,
  keysOf,
  legacyFixture,
  linesOf,
  needsDatabase,
  platformKeysOf,
  put,
  type Run,
  runMigrate,
  seededDropped,
  seededFixture,
  staging,
  tempDir,
  useStaging,
  withStore,
} from './support.js';

/** The refusal of an empty store while 1.x's variables are set (spec, `init`). */
const configuredMessage =
  'A 1.x database is configured: copy it first (README, "Upgrading from 1.x"), or remove DORIC_POSTGRES_* and DORIC_DATABASE_URL to start empty.';

/** The refusal of a store with keys and no marker (plan S83, Q1). */
const dataWithoutMarkerMessage =
  'The store holds data but no layout marker; nothing was written.';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

useStaging();

/** `init` over `storage` with the staging directory, plus `env`. */
const init = (
  storage: string,
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<Run> =>
  runMigrate(['init'], {
    DORIC_BUNDLES_PATH: staging(),
    DORIC_STORAGE_PATH: storage,
    ...env,
  });

describe('storage-migrate.mjs init', () => {
  test('M1: an empty store with DORIC_POSTGRES_USER or DORIC_DATABASE_URL set exits 2 with the spec message and writes nothing', async (t) => {
    for (const variable of ['DORIC_POSTGRES_USER', 'DORIC_DATABASE_URL']) {
      const storage = await tempDir(t, 'm1');
      const run = await init(storage, { [variable]: 'x' });

      assert.equal(run.code, 2, `${variable}: ${run.output}`);
      assertLine(run, configuredMessage);
      assert.deepEqual(
        await withStore(storage, keysOf),
        [],
        `${variable}: nothing written`,
      );
    }
  });

  test('M2: an empty store without them exits 0 and writes the identity and the marker migratedFrom none', async (t) => {
    const storage = await tempDir(t, 'm2');
    const before = Date.now();
    const run = await init(storage);
    const afterRun = Date.now();

    assert.equal(run.code, 0, run.output);

    const { marker, identity, keys } = await withStore(
      storage,
      async (doric) => ({
        ...(await platformKeysOf(doric)),
        keys: await keysOf(doric),
      }),
    );

    assert.ok(marker.value !== undefined, 'the marker is written');
    assert.ok(identity.value !== undefined, 'the identity is written');

    const layout = fromBinary(LayoutMarkerSchema, marker.value);

    assert.equal(layout.version, 1);
    assert.equal(layout.migratedFrom, 'none');
    assert.equal(layout.platformVersion, PLATFORM_VERSION);
    assert.ok(
      layout.migratedAt >= before && layout.migratedAt <= afterRun,
      `migratedAt ${layout.migratedAt} in [${before}, ${afterRun}]`,
    );
    assert.equal(layout.source, undefined, 'no source');
    assert.deepEqual(layout.counts, {}, 'no counts');

    const stored = fromBinary(StorageIdentitySchema, identity.value);

    assert.match(stored.hostId, uuid);
    assert.equal(stored.storageGeneration, 1);
    assert.deepEqual(
      keys,
      [hex(identityKey), hex(layoutMarkerKey)].sort(),
      'only the two platform keys',
    );
  });

  test('M3: a second init exits 0 and leaves the identity bytes and the marker version unchanged', async (t) => {
    const storage = await tempDir(t, 'm3');
    const first = await init(storage);

    assert.equal(first.code, 0, first.output);

    const written = await withStore(storage, platformKeysOf);
    const second = await init(storage);

    assert.equal(second.code, 0, second.output);

    const again = await withStore(storage, platformKeysOf);

    assert.ok(written.identity.value !== undefined, 'the identity is written');
    assert.equal(
      hex(again.identity.value ?? new Uint8Array()),
      hex(written.identity.value),
    );
    assert.equal(again.identity.version, written.identity.version);
    assert.equal(again.marker.version, written.marker.version);
  });

  test('M4: a key under runtime/ without a marker exits 2 with the refusal and keeps the key', async (t) => {
    const storage = await tempDir(t, 'm4');
    const key = new TextEncoder().encode('runtime/x');

    await withStore(storage, (doric) =>
      put(doric, key, new TextEncoder().encode('v')),
    );

    const run = await init(storage);

    assert.equal(run.code, 2, run.output);
    assertLine(run, dataWithoutMarkerMessage);
    assert.deepEqual(await withStore(storage, keysOf), [hex(key)]);
  });

  test('M5: DORIC_BUNDLES_PATH without sqlite exits 1 naming the staging directory', async (t) => {
    const storage = await tempDir(t, 'm5');
    const bundles = await tempDir(t, 'm5-bundles');
    const run = await init(storage, { DORIC_BUNDLES_PATH: bundles });

    assert.equal(run.code, 1, run.output);
    assertLine(run, `The engine bundle sqlite is not staged in ${bundles}.`);
  });

  test('M6: DORIC_STORAGE_PATH unset or empty exits 1; an unknown command exits 1 with a usage line', async (t) => {
    for (const value of [undefined, '']) {
      const run = await runMigrate(['init'], {
        DORIC_BUNDLES_PATH: staging(),
        DORIC_STORAGE_PATH: value,
      });

      assert.equal(run.code, 1, `${JSON.stringify(value)}: ${run.output}`);
      assert.match(
        run.output,
        /DORIC_STORAGE_PATH/,
        `${JSON.stringify(value)}: the error names DORIC_STORAGE_PATH`,
      );
    }

    const storage = await tempDir(t, 'm6');
    const unknown = await runMigrate(['frobnicate'], {
      DORIC_BUNDLES_PATH: staging(),
      DORIC_STORAGE_PATH: storage,
    });

    assert.equal(unknown.code, 1, unknown.output);
    assert.match(unknown.output, /usage/i, 'a usage line');
    assert.match(unknown.output, /\binit\b/, 'the usage names init');
    assert.deepEqual(await readdir(storage), [], 'the store is not touched');
  });

  test('M7: after init a platform with platformKeys boots with no fault and catalog Get answers the identity init wrote', async (t) => {
    const storage = await tempDir(t, 'm7');
    const run = await init(storage);

    assert.equal(run.code, 0, run.output);

    const { identity } = await withStore(storage, platformKeysOf);

    assert.ok(identity.value !== undefined, 'the identity is written');

    const written = fromBinary(StorageIdentitySchema, identity.value);
    const { platform, diagnostics } = await boot(
      storage,
      {
        core: 'kv-core',
        enabled: ['kv-core', 'sqlite'],
        providers: { 'storage.kv/v1': 'sqlite' },
      },
      { platformKeys: true },
    );

    t.after(() => platform.shutdown());

    assert.equal(platform.structuralFault, undefined);
    assert.equal(diagnostics.state('kv-core'), 'active');

    const { catalogSnapshot } = await platform.client(CatalogService).get({});

    assert.deepEqual(
      {
        hostId: catalogSnapshot?.storage?.hostId,
        storageGeneration: catalogSnapshot?.storage?.storageGeneration,
      },
      { hostId: written.hostId, storageGeneration: written.storageGeneration },
    );
  });
});

/** Exit 2 when the source is not the last 1.x schema (plan S86, Q5). */
const upgradeFirstMessage = 'Upgrade to the last 1.x release first.';

/** Exit 1 with no URL (plan S86, Q7). */
const noSourceMessage =
  'No 1.x database: pass --source <URL> or set DORIC_V1_DATABASE_URL.';

/** Exit 1 with a bad check-source argument (plan S86, Q7). */
const checkSourceUsage =
  'usage: node storage-migrate.mjs check-source [--source <URL>]';

/** The report's last line when every row converts (plan S86, Q8). */
const everyRowConverts = 'Every 1.x row converts; nothing was written.';

/** `check-source ...args` with the host's staged bundles, plus `env`. */
const checkSource = (
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<Run> =>
  runMigrate(['check-source', ...args], {
    DORIC_BUNDLES_PATH: hostBundles,
    ...env,
  });

describe('storage-migrate.mjs check-source', () => {
  test(
    'S1: over the seeded last 1.x schema it reports every count and dropped key, exits 0 and writes nothing',
    needsDatabase,
    async (t) => {
      const fixture = await seededFixture(t);
      const storage = await tempDir(t, 's1');
      const counts = await documentCounts(fixture);
      const before = await dump(fixture);

      const run = await checkSource(['--source', fixture.url], {
        DORIC_STORAGE_PATH: storage,
      });

      assert.equal(run.code, 0, run.output);

      const lines = linesOf(run.stdout);

      for (const [type, n] of counts) {
        assertHas(lines, `${type}: ${n} documents`);
      }
      assertHas(
        lines,
        `runtime.thread.events/: 1 streams, ${entries.length} entries`,
      );
      assertHas(lines, 'blobs: 1');
      assert.deepEqual(
        lines.filter((line) => line.startsWith('dropped ')).sort(),
        seededDropped().sort(),
      );
      assert.deepEqual(
        lines.filter((line) => line.startsWith('failed ')),
        [],
      );
      assert.equal(lines.at(-1), everyRowConverts);
      assert.deepEqual(
        await dump(fixture),
        before,
        'every 1.x row is unchanged',
      );
      assert.deepEqual(await readdir(storage), [], 'no store is created');
    },
  );

  test(
    'S2: a source short of the last migration exits 2',
    needsDatabase,
    async (t) => {
      const names = await migrationNames();
      const fixture = await legacyFixture(t, { applied: names.slice(0, -1) });

      const run = await checkSource(['--source', fixture.url]);

      assert.equal(run.code, 2, run.output);
      assertLine(run, upgradeFirstMessage);
    },
  );

  test(
    'S2: a migration row that has not finished exits 2',
    needsDatabase,
    async (t) => {
      const names = await migrationNames();
      const fixture = await legacyFixture(t);

      await fixture.client.query(
        'UPDATE "_prisma_migrations" SET "finished_at" = NULL WHERE "migration_name" = $1',
        [names[names.length - 1]],
      );

      const run = await checkSource(['--source', fixture.url]);

      assert.equal(run.code, 2, run.output);
      assertLine(run, upgradeFirstMessage);
    },
  );

  test('S2: a rolled-back migration row exits 2', needsDatabase, async (t) => {
    const names = await migrationNames();
    const fixture = await legacyFixture(t);

    await fixture.client.query(
      'UPDATE "_prisma_migrations" SET "rolled_back_at" = now() WHERE "migration_name" = $1',
      [names[0]],
    );

    const run = await checkSource(['--source', fixture.url]);

    assert.equal(run.code, 2, run.output);
    assertLine(run, upgradeFirstMessage);
  });

  test(
    'S2: a source without _prisma_migrations exits 2',
    needsDatabase,
    async (t) => {
      const fixture = await legacyFixture(t);

      await fixture.client.query('DROP TABLE "_prisma_migrations"');

      const run = await checkSource(['--source', fixture.url]);

      assert.equal(run.code, 2, run.output);
      assertLine(run, upgradeFirstMessage);
    },
  );

  test(
    'S3: DORIC_V1_DATABASE_URL without --source gives the --source result',
    needsDatabase,
    async (t) => {
      const fixture = await seededFixture(t);

      const bySource = await checkSource(['--source', fixture.url]);
      const byVariable = await checkSource([], {
        DORIC_V1_DATABASE_URL: fixture.url,
      });

      assert.equal(bySource.code, 0, bySource.output);
      assert.equal(byVariable.code, 0, byVariable.output);
      assert.deepEqual(linesOf(byVariable.stdout), linesOf(bySource.stdout));
    },
  );

  test(
    'S3: no URL, or an empty one, exits 1 with the no-source message',
    needsDatabase,
    async () => {
      for (const [args, env] of [
        [[], {}],
        [[], { DORIC_V1_DATABASE_URL: '' }],
        [['--source', ''], {}],
      ] as const) {
        const run = await checkSource(args, env);

        assert.equal(run.code, 1, run.output);
        assertLine(run, noSourceMessage);
      }
    },
  );

  test(
    'S3: an unknown check-source argument exits 1 with the usage line',
    needsDatabase,
    async () => {
      const run = await checkSource(['--frobnicate']);

      assert.equal(run.code, 1, run.output);
      assertLine(run, checkSourceUsage);
    },
  );

  test(
    'S4: every row that does not convert gets its own failed line, the valid rows are still counted, and it exits 1',
    needsDatabase,
    async (t) => {
      const fixture = await seededFixture(t);
      const badHash = `sha256:${'0'.repeat(64)}`;

      await fixture.client.query(
        `INSERT INTO "storage_document" ("type", "id", "revision", "value")
       VALUES ('ghost.thing/v1', 'ghost-1', 1, '{}'),
              ('runtime.thread/v1', 'not-a-uuid', 1, $1::jsonb)`,
        [JSON.stringify({ ...thread.value, id: 'not-a-uuid' })],
      );
      await fixture.client.query(
        `INSERT INTO "storage_stream" ("stream", "last_sequence") VALUES ('ghost.events/x', 1)`,
      );
      await fixture.client.query(
        `INSERT INTO "storage_stream_entry" ("stream", "sequence", "value")
       VALUES ('ghost.events/x', 1, '{}')`,
      );
      await fixture.client.query(
        'INSERT INTO "storage_blob" ("hash", "bytes", "size") VALUES ($1, $2, 8)',
        [badHash, Buffer.from('tampered', 'utf8')],
      );

      const run = await checkSource(['--source', fixture.url]);

      assert.equal(run.code, 1, run.output);

      const lines = linesOf(run.stdout);
      const failed = lines.filter((line) => line.startsWith('failed '));
      const failedWith = (prefix: string): string[] =>
        failed.filter((line) => line.startsWith(prefix));

      assert.equal(
        failedWith('failed ghost.thing/v1 ghost-1:').length,
        1,
        run.stdout,
      );
      assert.equal(
        failedWith('failed runtime.thread/v1 not-a-uuid:').length,
        1,
        run.stdout,
      );
      assert.equal(
        failedWith('failed ghost.events/x 1:').length,
        1,
        run.stdout,
      );
      assert.equal(
        failedWith('failed ghost.events/x ').length,
        2,
        `the stream row and its entry each fail; ${run.stdout}`,
      );
      assert.equal(failedWith(`failed blob ${badHash}:`).length, 1, run.stdout);
      assert.equal(failed.length, 5, run.stdout);
      assertHas(lines, 'runtime.thread/v1: 1 documents');
      assertHas(
        lines,
        `runtime.thread.events/: 1 streams, ${entries.length} entries`,
      );
      assertHas(lines, 'blobs: 1');
      assert.equal(lines.at(-1), '5 rows do not convert; nothing was written.');
    },
  );

  test(
    'S5: over the oversized entries it prints each cut after the dropped lines, counts them, and exits 0',
    needsDatabase,
    async (t) => {
      const fixture = await legacyFixture(t);

      await seedLegacy(fixture.client, { oversized: true });

      const run = await checkSource(['--source', fixture.url]);

      assert.equal(run.code, 0, run.output);

      const lines = linesOf(run.stdout);
      const cutLines = lines.filter((line) => line.startsWith('cut '));

      assertHas(
        lines,
        `cut output ${threadStream} ${longOutputEntry.sequence}: 600000 characters`,
      );
      assertHas(
        lines,
        `cut output ${threadStream} ${stillLargeEntry.sequence}: 600000 characters`,
      );

      const eventCut = /^cut event (\S+) (\d+): (\d+) bytes to (\d+) bytes$/;
      const events = cutLines.flatMap((line) => {
        const match = eventCut.exec(line);

        return match === null
          ? []
          : [
              {
                stream: match[1],
                sequence: Number(match[2]),
                from: Number(match[3]),
                to: Number(match[4]),
              },
            ];
      });

      assert.deepEqual(
        events.map(({ stream, sequence }) => [stream, sequence]),
        [
          [threadStream, largeEventEntry.sequence],
          [threadStream, stillLargeEntry.sequence],
        ],
        run.stdout,
      );
      for (const { from, to } of events) {
        assert.ok(from > 3_145_728 && 3_145_728 >= to, run.stdout);
      }
      assert.deepEqual(
        cutLines.map((line) => line.split(' ').slice(1, 4).join(' ')),
        [
          `output ${threadStream} ${longOutputEntry.sequence}:`,
          `event ${threadStream} ${largeEventEntry.sequence}:`,
          `output ${threadStream} ${stillLargeEntry.sequence}:`,
          `event ${threadStream} ${stillLargeEntry.sequence}:`,
        ],
        `the cut lines in walk order, an output cut before its event cut; ${run.stdout}`,
      );
      assertHas(lines, 'tool outputs cut: 2');
      assertHas(lines, 'events cut: 2');
      assert.deepEqual(
        lines.filter((line) => line.startsWith('dropped ')).sort(),
        seededDropped().sort(),
      );
      assert.deepEqual(
        lines.filter((line) => line.startsWith('failed ')),
        [],
      );
      const droppedAt = lines.flatMap((line, index) =>
        line.startsWith('dropped ') ? [index] : [],
      );

      assert.ok(
        Math.max(...droppedAt) <
          lines.findIndex((line) => line.startsWith('cut ')),
        `the cut lines follow the dropped lines; ${run.stdout}`,
      );
      assert.equal(lines.at(-1), everyRowConverts);
    },
  );

  test(
    "S6: the chain loaded with T4.12's seed-v1.sql gives the seeded fixture's report",
    needsDatabase,
    async (t) => {
      const loaded = await legacyFixture(t);

      await loaded.migrate(
        await readFile(
          join(hostRoot, 'tests/fixtures/postgres-v1/seed-v1.sql'),
          'utf8',
        ),
      );

      const seeded = await seededFixture(t);
      const fromSeed = await checkSource(['--source', loaded.url]);
      const fromFixture = await checkSource(['--source', seeded.url]);

      assert.equal(fromFixture.code, 0, fromFixture.output);
      assert.equal(fromSeed.code, 0, fromSeed.output);
      assert.equal(
        fromSeed.stdout,
        fromFixture.stdout,
        'seed-v1.sql seeds the rows of persisted-v1.ts; regenerate it (its header) when they differ',
      );
    },
  );
});
