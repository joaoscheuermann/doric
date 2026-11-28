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
  readonly output: string;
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
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`storage-migrate.mjs ${args.join(' ')} timed out`));
    }, 60_000);

    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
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
      resolveRun({ code, output });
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
