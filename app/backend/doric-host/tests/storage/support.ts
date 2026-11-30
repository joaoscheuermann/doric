// The helpers `migrate.test.ts`, `copy.test.ts` and `inspect.test.ts` share
// (plan S87, Q16; plan S88b), moved from `migrate.test.ts`:
// - the commands: `runScript` spawns a built script; `runMigrate` spawns
//   `app/backend/doric-host/dist/storage-migrate.mjs` and `runInspect`
//   `app/backend/doric-host/dist/storage-inspect.mjs`;
// - the store: `boot`, `withStore`, `keysOf` and `platformKeysOf` read it
//   through a reduced platform of the staging directory `useStaging` stages
//   (`sqlite` with its debug engine in `dist/target`, and the fixture core
//   `kv-core`), as the caller `doric`;
// - the 1.x database: `legacyFixture` and `seededFixture` make a 1.x schema of
//   `persistenceFixture` in the database of `DORIC_TEST_DATABASE_URL`, seeded
//   by `persisted-v1.ts`; the cases that need it are skipped when that
//   variable is unset (`needsDatabase`).

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { after, before, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildCatalog,
  type Composition,
  discoverBundles,
  PLATFORM_VERSION,
  stageBundles,
} from 'bundle';
import { KvService } from 'bundle/contracts/gen/doric/storage/kv/v1/kv_pb.js';
import {
  type DoricCaller,
  identityKey,
  layoutMarkerKey,
  type Platform,
  readStagedCatalogIndex,
  stagedCommandOf,
  stagedHostPart,
  startPlatform,
  withBasicContracts,
} from 'bundle/platform';
import { DiagnosticsStore } from 'bundle/runtime';

import {
  type PersistenceFixture,
  type PersistenceFixtureOptions,
  persistenceFixture,
} from '../helpers/persistence-fixture.js';
import {
  documents,
  entries,
  seedLegacy,
  threadStream,
} from './persisted-v1.js';

/** The repository's root, from `dist-tests/tests/storage`. */
export const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
  '..',
);

export const hostRoot = join(repositoryRoot, 'app/backend/doric-host');

/** The built command under test. */
export const script = join(hostRoot, 'dist/storage-migrate.mjs');

/** The built inspection tool under test. */
export const inspectScript = join(hostRoot, 'dist/storage-inspect.mjs');

/** The bundles `doric-host:build` stages, whose descriptors the commands read. */
export const hostBundles = join(hostRoot, 'dist/bundles');

/** The fixture core's committed files and its compiled host part. */
const kvCoreSource = join(hostRoot, 'tests/fixtures/platform-bundles/kv-core');
const kvCoreMain = join(
  hostRoot,
  'dist-tests/tests/fixtures/platform-bundles/kv-core/host/main.js',
);

export const hex = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString('hex');

/**
 * The staging directory: `sqlite` staged with its debug engine, and
 * `kv-core` staged as `stage --dev` stages a host part. Inside
 * `dist-tests`, so the fixture's `bundle` import resolves.
 */
let stagingDir = '';

/** The staging directory `useStaging` made. */
export const staging = (): string => stagingDir;

/** Stages the staging directory before the file's tests, and removes it after. */
export const useStaging = (): void => {
  before(async () => {
    stagingDir = await mkdtemp(
      join(hostRoot, 'dist-tests', 'storage-bundles-'),
    );
    await stageBundles(
      stagingDir,
      [join(repositoryRoot, 'bundles/foundation/sqlite')],
      { dev: true, targetDir: join(repositoryRoot, 'dist/target') },
    );

    const fixture = join(stagingDir, 'kv-core');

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
    await rm(stagingDir, { recursive: true, force: true });
  });
};

/** A fresh directory, removed after `t`. */
export const tempDir = async (
  t: TestContext,
  name: string,
): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), `doric-s83b-${name}-`));

  t.after(() => rm(dir, { recursive: true, force: true }));

  return dir;
};

export interface Run {
  readonly code: number | null;
  /** stdout and stderr together. */
  readonly output: string;
  /** stdout alone. */
  readonly stdout: string;
}

/**
 * Runs `node <script> ...args` with the process's environment stripped of
 * every `DORIC_*` variable, then `env` (an undefined value leaves the
 * variable unset). Resolves with the exit code, stdout and stderr together
 * (`output`), and stdout alone. Rejects after 60 s, killing the child.
 */
export const runScript = (
  scriptPath: string,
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
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: merged,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${basename(scriptPath)} ${args.join(' ')} timed out`));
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

/** `runScript(script, args, env)`: `node storage-migrate.mjs ...args`. */
export const runMigrate = (
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<Run> => runScript(script, args, env);

/** `runScript(inspectScript, args, env)`: `node storage-inspect.mjs ...args`. */
export const runInspect = (
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<Run> => runScript(inspectScript, args, env);

/** Asserts that one line of `run.output` is `message`. */
export const assertLine = (run: Run, message: string): void => {
  assert.ok(
    run.output.split('\n').some((line) => line.trim() === message),
    `a line is ${JSON.stringify(message)}; output:\n${run.output}`,
  );
};

/**
 * Boots the staging directory over `storage` with `composition`; no public
 * listener. Resolves with the platform and its diagnostics.
 */
export const boot = async (
  storage: string,
  composition: Composition,
  options: { readonly platformKeys?: true } = {},
): Promise<{ platform: Platform; diagnostics: DiagnosticsStore }> => {
  const resolved = buildCatalog({
    installed: await discoverBundles(stagingDir),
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
      await readStagedCatalogIndex(stagingDir, ['sqlite']),
    ),
    resolved,
    commandOf: stagedCommandOf(stagingDir),
    hostPart: stagedHostPart(stagingDir),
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
export const withStore = async <T>(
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
export const keysOf = async (doric: DoricCaller): Promise<string[]> => {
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

export interface Stored {
  readonly value: Uint8Array | undefined;
  readonly version: number;
}

/** The value and version of the marker and of the identity. */
export const platformKeysOf = async (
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
export const put = async (
  doric: DoricCaller,
  key: Uint8Array,
  value: Uint8Array,
): Promise<void> => {
  async function* items() {
    yield { item: { case: 'put' as const, value: { key, value } } };
  }

  await doric.client(KvService).commit(items());
};

/** The database of the 1.x cases; they are skipped without it. */
export const connectionString = process.env.DORIC_TEST_DATABASE_URL;

export const needsDatabase = {
  skip:
    connectionString === undefined
      ? 'DORIC_TEST_DATABASE_URL is not set'
      : false,
};

/** A 1.x schema of `persistenceFixture`, closed after `t`. */
export const legacyFixture = async (
  t: TestContext,
  options: PersistenceFixtureOptions = {},
): Promise<PersistenceFixture> => {
  assert.ok(connectionString);

  const fixture = await persistenceFixture(connectionString, options);

  t.after(() => fixture.close());

  return fixture;
};

/** The full chain, every migration applied, seeded with `persisted-v1.ts`. */
export const seededFixture = async (
  t: TestContext,
): Promise<PersistenceFixture> => {
  const fixture = await legacyFixture(t);

  await seedLegacy(fixture.client);

  return fixture;
};

/** The non-empty lines of `text`. */
export const linesOf = (text: string): string[] =>
  text.split('\n').filter((line) => line.trim() !== '');

/**
 * Every row of every table of the fixture's schema, `_prisma_migrations`
 * included, as JSON text, by table, each table's rows in a fixed order.
 */
export const dump = async (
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
export const documentCounts = async (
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
export const seededDropped = (): string[] => [
  ...documents.flatMap(({ type, id, dropped }) =>
    dropped.map((path) => `dropped ${type} ${id} ${path}`),
  ),
  ...entries.flatMap(({ sequence, dropped }) =>
    dropped.map((path) => `dropped ${threadStream} ${sequence} ${path}`),
  ),
];

/** Asserts that `lines` holds `line`. */
export const assertHas = (lines: readonly string[], line: string): void => {
  assert.ok(
    lines.includes(line),
    `a line is ${JSON.stringify(line)}; lines:\n${lines.join('\n')}`,
  );
};
