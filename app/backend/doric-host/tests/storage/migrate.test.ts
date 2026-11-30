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
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before, describe, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { fromBinary } from '@bufbuild/protobuf';
import {
  buildCatalog,
  type Composition,
  discoverBundles,
  PLATFORM_VERSION,
  stageBundles,
} from 'bundle';
import { CatalogService } from 'bundle/contracts/gen/doric/platform/catalog/v1/catalog_pb.js';
import { KvService } from 'bundle/contracts/gen/doric/storage/kv/v1/kv_pb.js';
import {
  type DoricCaller,
  identityKey,
  LayoutMarkerSchema,
  layoutMarkerKey,
  type Platform,
  readStagedCatalogIndex,
  StorageIdentitySchema,
  stagedCommandOf,
  stagedHostPart,
  startPlatform,
  withBasicContracts,
} from 'bundle/platform';
import { DiagnosticsStore } from 'bundle/runtime';

import {
  migrationNames,
  type PersistenceFixture,
  type PersistenceFixtureOptions,
  persistenceFixture,
} from '../helpers/persistence-fixture.js';
import {
  documents,
  entries,
  largeEventEntry,
  longOutputEntry,
  seedLegacy,
  stillLargeEntry,
  thread,
  threadStream,
} from './persisted-v1.js';

/** The repository's root, from `dist-tests/tests/storage`. */
const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
  '..',
);

const hostRoot = join(repositoryRoot, 'app/backend/doric-host');

/** The built command under test. */
const script = join(hostRoot, 'dist/storage-migrate.mjs');

/** The fixture core's committed files and its compiled host part. */
const kvCoreSource = join(hostRoot, 'tests/fixtures/platform-bundles/kv-core');
const kvCoreMain = join(
  hostRoot,
  'dist-tests/tests/fixtures/platform-bundles/kv-core/host/main.js',
);

/** The refusal of an empty store while 1.x's variables are set (spec, `init`). */
const configuredMessage =
  'A 1.x database is configured: copy it first (README, "Upgrading from 1.x"), or remove DORIC_POSTGRES_* and DORIC_DATABASE_URL to start empty.';

/** The refusal of a store with keys and no marker (plan S83, Q1). */
const dataWithoutMarkerMessage =
  'The store holds data but no layout marker; nothing was written.';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/**
 * The staging directory: `sqlite` staged with its debug engine, and
 * `kv-core` staged as `stage --dev` stages a host part. Inside
 * `dist-tests`, so the fixture's `bundle` import resolves.
 */
let staging = '';

before(async () => {
  staging = await mkdtemp(join(hostRoot, 'dist-tests', 'storage-bundles-'));
  await stageBundles(
    staging,
    [join(repositoryRoot, 'bundles/foundation/sqlite')],
    { dev: true, targetDir: join(repositoryRoot, 'dist/target') },
  );

  const fixture = join(staging, 'kv-core');

  await mkdir(join(fixture, 'host'), { recursive: true });
  for (const file of ['manifest.json', 'contracts.json', 'package.json']) {
    await cp(join(kvCoreSource, file), join(fixture, file));
  }
  await cp(kvCoreMain, join(fixture, 'host', 'main.js'));
  await writeFile(
    join(fixture, 'host', 'command.json'),
    JSON.stringify([process.execPath, resolve(fixture, 'host', 'main.js')]),
  );
});

after(async () => {
  await rm(staging, { recursive: true, force: true });
});

/** A fresh directory, removed after `t`. */
const tempDir = async (t: TestContext, name: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), `doric-s83b-${name}-`));

  t.after(() => rm(dir, { recursive: true, force: true }));

  return dir;
};

interface Run {
  readonly code: number | null;
  /** stdout and stderr together. */
  readonly output: string;
  /** stdout alone. */
  readonly stdout: string;
}

/**
 * Runs `node storage-migrate.mjs ...args` with the process's environment
 * stripped of every `DORIC_*` variable, then `env` (an undefined value
 * leaves the variable unset). Resolves with the exit code and stdout and
 * stderr together.
 */
const runMigrate = (
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<Run> => {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('DORIC_')),
  );
  const merged: Record<string, string> = {};

  for (const [name, value] of Object.entries({ ...base, ...env })) {
    if (value !== undefined) merged[name] = value;
  }

  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      env: merged,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`storage-migrate.mjs ${args.join(' ')} timed out`));
    }, 60_000);

    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ code, output, stdout });
    });
  });
};

/** `init` over `storage` with the staging directory, plus `env`. */
const init = (
  storage: string,
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<Run> =>
  runMigrate(['init'], {
    DORIC_BUNDLES_PATH: staging,
    DORIC_STORAGE_PATH: storage,
    ...env,
  });

/** Asserts that one line of `run.output` is `message`. */
const assertLine = (run: Run, message: string): void => {
  assert.ok(
    run.output.split('\n').some((line) => line.trim() === message),
    `a line is ${JSON.stringify(message)}; output:\n${run.output}`,
  );
};

/**
 * Boots the staging directory over `storage` with `composition`; no public
 * listener. Resolves with the platform and its diagnostics.
 */
const boot = async (
  storage: string,
  composition: Composition,
  options: { readonly platformKeys?: true } = {},
): Promise<{ platform: Platform; diagnostics: DiagnosticsStore }> => {
  const resolved = buildCatalog({
    installed: await discoverBundles(staging),
    embedded: [],
    composition,
    platformVersion: PLATFORM_VERSION,
    generation: 1,
  });

  assert.equal(resolved.recovery, undefined, resolved.recovery?.reason);

  const diagnostics = new DiagnosticsStore({ generation: 1 });

  diagnostics.load(resolved);

  const platform = await startPlatform({
    index: withBasicContracts(
      await readStagedCatalogIndex(staging, ['sqlite']),
    ),
    resolved,
    commandOf: stagedCommandOf(staging),
    hostPart: stagedHostPart(staging),
    diagnostics,
    env: { PATH: process.env.PATH, DORIC_STORAGE_PATH: storage },
    exit: () => {},
    writeLog: () => {},
    ...(options.platformKeys === undefined
      ? {}
      : { platformKeys: options.platformKeys }),
  });

  return { platform, diagnostics };
};

/**
 * Runs `use` over a reduced platform of `sqlite` alone over `storage`, as
 * `doric`, then shuts it down.
 */
const withStore = async <T>(
  storage: string,
  use: (doric: DoricCaller) => Promise<T>,
): Promise<T> => {
  const { platform, diagnostics } = await boot(storage, {
    core: 'sqlite',
    enabled: ['sqlite'],
    providers: {},
  });

  try {
    assert.equal(diagnostics.state('sqlite'), 'active');

    return await use(platform);
  } finally {
    await platform.shutdown();
  }
};

/** Every key of the keyspace, in hex, in key order. */
const keysOf = async (doric: DoricCaller): Promise<string[]> => {
  const keys: string[] = [];

  for await (const { key } of doric.client(KvService).range({
    start: new Uint8Array(),
    end: Uint8Array.of(0xff),
    keysOnly: true,
    limit: 1000,
  })) {
    keys.push(hex(key));
  }

  return keys;
};

interface Stored {
  readonly value: Uint8Array | undefined;
  readonly version: number;
}

/** The value and version of the marker and of the identity. */
const platformKeysOf = async (
  doric: DoricCaller,
): Promise<{ marker: Stored; identity: Stored }> => {
  const items: Stored[] = [];

  for await (const { value, version } of doric
    .client(KvService)
    .get({ keys: [layoutMarkerKey, identityKey] })) {
    items.push({ value, version });
  }

  assert.equal(items.length, 2, 'one item per key');

  return {
    marker: items[0] as Stored,
    identity: items[1] as Stored,
  };
};

/** Commits a put of `value` at `key` as `doric`. */
const put = async (
  doric: DoricCaller,
  key: Uint8Array,
  value: Uint8Array,
): Promise<void> => {
  async function* items() {
    yield { item: { case: 'put' as const, value: { key, value } } };
  }

  await doric.client(KvService).commit(items());
};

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
        DORIC_BUNDLES_PATH: staging,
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
      DORIC_BUNDLES_PATH: staging,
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

/** The database of the check-source cases; they are skipped without it. */
const connectionString = process.env.DORIC_TEST_DATABASE_URL;

const needsDatabase = {
  skip:
    connectionString === undefined
      ? 'DORIC_TEST_DATABASE_URL is not set'
      : false,
};

/** The bundles `doric-host:build` stages, whose descriptors check-source reads. */
const hostBundles = join(hostRoot, 'dist/bundles');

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

/** A 1.x schema of `persistenceFixture`, closed after `t`. */
const legacyFixture = async (
  t: TestContext,
  options: PersistenceFixtureOptions = {},
): Promise<PersistenceFixture> => {
  assert.ok(connectionString);

  const fixture = await persistenceFixture(connectionString, options);

  t.after(() => fixture.close());

  return fixture;
};

/** The full chain, every migration applied, seeded with `persisted-v1.ts`. */
const seededFixture = async (t: TestContext): Promise<PersistenceFixture> => {
  const fixture = await legacyFixture(t);

  await seedLegacy(fixture.client);

  return fixture;
};

/** `check-source ...args` with the host's staged bundles, plus `env`. */
const checkSource = (
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<Run> =>
  runMigrate(['check-source', ...args], {
    DORIC_BUNDLES_PATH: hostBundles,
    ...env,
  });

/** The non-empty lines of `text`. */
const linesOf = (text: string): string[] =>
  text.split('\n').filter((line) => line.trim() !== '');

/**
 * Every row of every table of the fixture's schema, `_prisma_migrations`
 * included, as JSON text, by table, each table's rows in a fixed order.
 */
const dump = async (
  fixture: PersistenceFixture,
): Promise<Record<string, string[]>> => {
  const { rows: tables } = await fixture.client.query<{ name: string }>(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = $1 AND table_type = 'BASE TABLE'
     ORDER BY table_name`,
    [fixture.schema],
  );
  const result: Record<string, string[]> = {};

  for (const { name } of tables) {
    const { rows } = await fixture.client.query<{ row: string }>(
      `SELECT row_to_json(t)::text AS row FROM "${name}" t ORDER BY 1`,
    );

    result[name] = rows.map(({ row }) => row);
  }

  return result;
};

/** The documents per type in the fixture, credentials as `core.credential/v1`. */
const documentCounts = async (
  fixture: PersistenceFixture,
): Promise<Map<string, number>> => {
  const counts = new Map<string, number>();
  const { rows } = await fixture.client.query<{ type: string; n: string }>(
    'SELECT "type", count(*) AS n FROM "storage_document" GROUP BY "type"',
  );

  for (const { type, n } of rows) counts.set(type, Number(n));

  const [credentials] = (
    await fixture.client.query<{ n: string }>(
      'SELECT count(*) AS n FROM "credential"',
    )
  ).rows;
  const credentialCount = Number(credentials?.n ?? 0);

  if (credentialCount > 0) {
    counts.set(
      'core.credential/v1',
      (counts.get('core.credential/v1') ?? 0) + credentialCount,
    );
  }

  return counts;
};

/** Every `dropped …` line the seeded fixture's report holds (P1, P4, P5). */
const seededDropped = (): string[] => [
  ...documents.flatMap(({ type, id, dropped }) =>
    dropped.map((path) => `dropped ${type} ${id} ${path}`),
  ),
  ...entries.flatMap(({ sequence, dropped }) =>
    dropped.map((path) => `dropped ${threadStream} ${sequence} ${path}`),
  ),
];

/** Asserts that `lines` holds `line`. */
const assertHas = (lines: readonly string[], line: string): void => {
  assert.ok(
    lines.includes(line),
    `a line is ${JSON.stringify(line)}; lines:\n${lines.join('\n')}`,
  );
};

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
});
