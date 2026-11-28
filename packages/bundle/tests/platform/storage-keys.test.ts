// The platform's keys (spec `docs/designs/grpc-processes.md`, "Persisted
// data"; slice S83a, T4.16, AC4.17): the four keys under `doric/`, the boot
// over them with `PlatformOptions.platformKeys` (the layout marker and the
// identity read once the backends tier is active), the host heartbeat, and
// the public listener that never serves `storage.kv/v1` nor `storage/v2`.
// The platform tests run the staged `sqlite` bundle (its debug engine in
// `dist/target`, `tests/support/staged-sqlite.ts`) beside a fixture `core`
// that requires `storage.kv/v1`, each over its own `DORIC_STORAGE_PATH`;
// every platform is shut down in `after`.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before, describe, type TestContext } from 'node:test';

import {
  create,
  type DescService,
  fromBinary,
  toBinary,
} from '@bufbuild/protobuf';
import {
  type Client,
  Code,
  ConnectError,
  createClient,
} from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';

import { CatalogService } from '../../src/contracts/gen/doric/platform/catalog/v1/catalog_pb.js';
import { file_doric_settings_v1_settings } from '../../src/contracts/gen/doric/settings/v1/settings_pb.js';
import { file_doric_storage_backend_v1_backend } from '../../src/contracts/gen/doric/storage/backend/v1/backend_pb.js';
import {
  type CommitRequest,
  KvService,
} from '../../src/contracts/gen/doric/storage/kv/v1/kv_pb.js';
import { StorageService } from '../../src/contracts/gen/doric/storage/v2/storage_pb.js';
import { file_doric_tools_v1_tools } from '../../src/contracts/gen/doric/tools/v1/tools_pb.js';
import {
  createCatalogIndex,
  type DoricCaller,
  HostHeartbeatSchema,
  hostHeartbeatKey,
  identityKey,
  LayoutMarkerSchema,
  layoutMarkerKey,
  migrationKey,
  type Platform,
  type PlatformOptions,
  platformPrefix,
  readStagedCatalogIndex,
  StorageIdentitySchema,
  stagedCommandOf,
  startHeartbeat,
  startPlatform,
  storageNotMigratedMessage,
  withBasicContracts,
} from '../../src/platform/index.js';
import {
  type CatalogCandidate,
  DiagnosticsStore,
} from '../../src/runtime/index.js';
import {
  commandsOf,
  fixtureLog,
  setupPlatform,
  sleep,
  testTimings,
  until,
  within,
} from '../support/scripted-host.js';
import {
  repositoryRoot,
  resolveSqlite,
  stagedCandidate,
  stageSqlite,
} from '../support/staged-sqlite.js';

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

let staging = '';
let sqlite: CatalogCandidate | undefined;

before(async () => {
  staging = await mkdtemp(join(tmpdir(), 'doric-s83-staging-'));
  await stageSqlite(staging);
  sqlite = await stagedCandidate(staging, 'sqlite');
});

after(async () => {
  await rm(staging, { recursive: true, force: true });
});

/** A fresh `DORIC_STORAGE_PATH`, removed in `after`. */
const storageDir = async (t: TestContext): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'doric-s83-storage-'));

  t.after(() => rm(dir, { recursive: true, force: true }));

  return dir;
};

interface SqliteHost {
  readonly platform: Platform;
  readonly diagnostics: DiagnosticsStore;
  /** How many times `beforeListen` ran. */
  readonly beforeListenRuns: () => number;
}

/**
 * Boots `core` and the staged `sqlite` over `storage`; the platform is shut
 * down in `after` (a second `shutdown` resolves with the first).
 */
const bootSqlite = async (
  t: TestContext,
  storage: string,
  options: {
    readonly platformKeys?: true;
    readonly publicAddress?: string;
  } = {},
): Promise<SqliteHost> => {
  assert.ok(sqlite !== undefined, 'sqlite is staged');

  const resolved = resolveSqlite(sqlite);
  const diagnostics = new DiagnosticsStore({ generation: 1 });

  diagnostics.load(resolved);

  const log = fixtureLog(t);
  let runs = 0;
  const platformOptions: PlatformOptions = {
    index: withBasicContracts(
      await readStagedCatalogIndex(staging, ['sqlite']),
    ),
    resolved,
    commandOf: (id) =>
      id === 'sqlite' ? stagedCommandOf(staging)(id) : commandsOf({}, log)(id),
    env: { PATH: process.env.PATH, DORIC_STORAGE_PATH: storage },
    timings: testTimings,
    diagnostics,
    exit: () => {},
    writeLog: () => {},
    beforeListen: async () => {
      runs += 1;
    },
    ...(options.platformKeys === undefined
      ? {}
      : { platformKeys: options.platformKeys }),
    ...(options.publicAddress === undefined
      ? {}
      : { publicAddress: options.publicAddress }),
  };
  const platform = await within(
    startPlatform(platformOptions),
    'the platform to boot',
    15_000,
  );

  t.after(() => within(platform.shutdown(), 'the platform to shut down'));

  return { platform, diagnostics, beforeListenRuns: () => runs };
};

/** Commits a put of each `[key, value]` as `doric`. */
const commitPuts = async (
  doric: DoricCaller,
  puts: readonly (readonly [Uint8Array, Uint8Array])[],
): Promise<void> => {
  async function* items() {
    for (const [key, value] of puts) {
      yield { item: { case: 'put' as const, value: { key, value } } };
    }
  }

  await doric.client(KvService).commit(items());
};

/** The value of `key` as `doric` reads it; undefined when absent. */
const readKey = async (
  doric: DoricCaller,
  key: Uint8Array,
): Promise<Uint8Array | undefined> => {
  const values: (Uint8Array | undefined)[] = [];

  for await (const response of doric.client(KvService).get({ keys: [key] })) {
    values.push(response.value);
  }

  assert.equal(values.length, 1, `one item for ${hex(key)}`);

  return values[0];
};

/**
 * Writes `puts` into `storage` through a platform without `platformKeys`,
 * then shuts it down.
 */
const seed = async (
  t: TestContext,
  storage: string,
  puts: readonly (readonly [Uint8Array, Uint8Array])[],
): Promise<void> => {
  const { platform } = await bootSqlite(t, storage);

  try {
    await commitPuts(platform, puts);
  } finally {
    await within(platform.shutdown(), 'the seeding platform to shut down');
  }
};

const markerBytes = (version: number): Uint8Array =>
  toBinary(
    LayoutMarkerSchema,
    create(LayoutMarkerSchema, {
      version,
      migratedFrom: 'none',
      migratedAt: Date.now(),
      platformVersion: '1.0.0',
    }),
  );

const identityBytes = (identity: {
  hostId: string;
  storageGeneration: number;
}): Uint8Array =>
  toBinary(StorageIdentitySchema, create(StorageIdentitySchema, identity));

/** A store with the marker of version 1 and `identity`. */
const seedMigrated = async (
  t: TestContext,
  storage: string,
  identity: { hostId: string; storageGeneration: number },
): Promise<void> => {
  await seed(t, storage, [
    [layoutMarkerKey, markerBytes(1)],
    [identityKey, identityBytes(identity)],
  ]);
};

/** `doric.catalog/v1.Get`'s `storage`, as plain fields; undefined when absent. */
const catalogStorage = async (doric: DoricCaller) => {
  const { catalogSnapshot } = await doric.client(CatalogService).get({});
  const storage = catalogSnapshot?.storage;

  return storage === undefined
    ? undefined
    : {
        hostId: storage.hostId,
        storageGeneration: storage.storageGeneration,
      };
};

// ---------------------------------------------------------------------------
// K1: the keys

describe('the platform keys', () => {
  test('K1: each key is doric/ followed by the golden bytes of its tuple in index-keys.json', async () => {
    const fixture = JSON.parse(
      await readFile(
        join(
          repositoryRoot,
          'bundles/foundation/sqlite/storage/tests/fixtures/index-keys.json',
        ),
        'utf8',
      ),
    ) as {
      tuples: { bytes?: string; tuple?: unknown[] }[];
      platformKeys: Record<string, string>;
    };
    const names = ['layout', 'migration', 'identity', 'host'];
    const golden = (name: string): string => {
      const entry = fixture.tuples.find(
        ({ tuple }) => JSON.stringify(tuple) === JSON.stringify(['meta', name]),
      );

      assert.ok(entry?.bytes !== undefined, `("meta","${name}") is golden`);

      return entry.bytes;
    };

    assert.equal(hex(platformPrefix), hex(new TextEncoder().encode('doric/')));
    const keys = [layoutMarkerKey, migrationKey, identityKey, hostHeartbeatKey];

    assert.deepEqual(
      keys.map(hex),
      names.map((name) => hex(platformPrefix) + golden(name)),
    );
    assert.deepEqual(
      keys.map(hex),
      names.map((name) => fixture.platformKeys[name]),
    );
  });
});

// ---------------------------------------------------------------------------
// K2-K4, K6, K8: the boot with platformKeys

describe('startPlatform with platformKeys', () => {
  test('K2: on an empty store it resolves with the storage_not_migrated fault: no public port, no beforeListen, core not active', async (t) => {
    const storage = await storageDir(t);
    const host = await bootSqlite(t, storage, {
      platformKeys: true,
      publicAddress: '127.0.0.1:0',
    });

    assert.equal(host.platform.structuralFault, storageNotMigratedMessage);
    assert.equal(host.platform.publicPort, undefined);
    assert.equal(host.beforeListenRuns(), 0);
    assert.notEqual(host.diagnostics.state('core'), 'active');
    assert.equal(host.diagnostics.state('sqlite'), 'active');
  });

  test('K3: a marker of version 2, or a marker of version 1 without an identity, gives the same fault', async (t) => {
    const versionTwo = await storageDir(t);

    await seed(t, versionTwo, [
      [layoutMarkerKey, markerBytes(2)],
      [
        identityKey,
        identityBytes({ hostId: randomUUID(), storageGeneration: 1 }),
      ],
    ]);

    const first = await bootSqlite(t, versionTwo, { platformKeys: true });

    assert.equal(first.platform.structuralFault, storageNotMigratedMessage);
    assert.equal(first.beforeListenRuns(), 0);

    const noIdentity = await storageDir(t);

    await seed(t, noIdentity, [[layoutMarkerKey, markerBytes(1)]]);

    const second = await bootSqlite(t, noIdentity, { platformKeys: true });

    assert.equal(second.platform.structuralFault, storageNotMigratedMessage);
    assert.equal(second.beforeListenRuns(), 0);
  });

  test('K4: over a migrated store, catalog Get answers the stored identity and the host heartbeat is committed', async (t) => {
    const storage = await storageDir(t);
    const identity = { hostId: randomUUID(), storageGeneration: 4 };

    await seedMigrated(t, storage, identity);

    const before = Date.now();
    const host = await bootSqlite(t, storage, { platformKeys: true });

    assert.equal(host.platform.structuralFault, undefined);
    assert.equal(host.beforeListenRuns(), 1);
    assert.equal(host.diagnostics.state('core'), 'active');
    assert.deepEqual(await catalogStorage(host.platform), identity);

    const value = await readKey(host.platform, hostHeartbeatKey);

    assert.ok(value !== undefined, 'doric/("meta","host") holds a heartbeat');

    const heartbeat = fromBinary(HostHeartbeatSchema, value);

    assert.equal(heartbeat.hostname, hostname());
    assert.ok(
      heartbeat.startedAt >= before,
      `startedAt ${heartbeat.startedAt}`,
    );
    assert.ok(
      heartbeat.startedAt <= heartbeat.heartbeatAt,
      `${heartbeat.startedAt} <= ${heartbeat.heartbeatAt}`,
    );
  });

  test('K6: the shutdown deletes the heartbeat while sqlite still runs', async (t) => {
    const storage = await storageDir(t);

    await seedMigrated(t, storage, {
      hostId: randomUUID(),
      storageGeneration: 1,
    });

    const host = await bootSqlite(t, storage, { platformKeys: true });

    assert.notEqual(
      await readKey(host.platform, hostHeartbeatKey),
      undefined,
      'the heartbeat is there while the host runs',
    );

    await within(host.platform.shutdown(), 'the platform to shut down');

    const reader = await bootSqlite(t, storage);

    assert.equal(await readKey(reader.platform, hostHeartbeatKey), undefined);
  });

  test('K8: the public listener answers UNIMPLEMENTED to KvService/Get and StorageService/Get', async (t) => {
    const storage = await storageDir(t);

    await seedMigrated(t, storage, {
      hostId: randomUUID(),
      storageGeneration: 1,
    });

    const host = await bootSqlite(t, storage, {
      platformKeys: true,
      publicAddress: '127.0.0.1:0',
    });

    assert.equal(host.platform.structuralFault, undefined);

    const port = host.platform.publicPort;

    assert.equal(typeof port, 'number', 'the platform has a public port');

    const publicClient = <S extends DescService>(service: S): Client<S> =>
      createClient(
        service,
        createConnectTransport({
          baseUrl: `http://127.0.0.1:${port}`,
          httpVersion: '1.1',
        }),
      );
    const codeOf = async (stream: AsyncIterable<unknown>): Promise<Code> => {
      try {
        for await (const _ of stream) {
          // Nothing is expected.
        }
      } catch (error) {
        return ConnectError.from(error).code;
      }

      return assert.fail('the call answered');
    };

    assert.equal(
      await within(
        codeOf(publicClient(KvService).get({ keys: [identityKey] })),
        'KvService/Get',
      ),
      Code.Unimplemented,
    );
    assert.equal(
      await within(
        codeOf(publicClient(StorageService).get({})),
        'StorageService/Get',
      ),
      Code.Unimplemented,
    );
  });
});

// ---------------------------------------------------------------------------
// K5, K7: the heartbeat

describe('startHeartbeat', () => {
  test('K5: commits again every intervalMs with a later heartbeatAt and the same startedAt; delete removes the key, and a second delete resolves', async (t) => {
    const storage = await storageDir(t);
    const { platform } = await bootSqlite(t, storage);
    const heartbeat = await startHeartbeat(platform, { intervalMs: 50 });
    const read = async () => {
      const value = await readKey(platform, hostHeartbeatKey);

      assert.ok(value !== undefined, 'the heartbeat is committed');

      return fromBinary(HostHeartbeatSchema, value);
    };
    const first = await read();

    await sleep(200);

    const later = await read();

    assert.equal(later.startedAt, first.startedAt);
    assert.ok(
      later.heartbeatAt > first.heartbeatAt,
      `${later.heartbeatAt} > ${first.heartbeatAt}`,
    );

    await within(heartbeat.delete(), 'the heartbeat delete');

    assert.equal(await readKey(platform, hostHeartbeatKey), undefined);

    await within(heartbeat.delete(), 'the second heartbeat delete');
  });

  test('K7: a failed commit goes to warn, never rejects, and the next tick commits', async () => {
    let calls = 0;
    const committed: CommitRequest['item'][] = [];
    const warnings: { message: string; fields: unknown }[] = [];
    const doric: DoricCaller = {
      client: <S extends DescService>(service: S): Client<S> => {
        assert.equal(service.typeName, KvService.typeName);

        return {
          commit: async (
            requests: AsyncIterable<{ item: CommitRequest['item'] }>,
          ) => {
            const items: CommitRequest['item'][] = [];

            for await (const request of requests) {
              items.push(request.item);
            }

            calls += 1;

            if (calls === 1) {
              throw new ConnectError('fixture commit failed', Code.Unavailable);
            }

            committed.push(...items);

            return { position: calls };
          },
        } as unknown as Client<S>;
      },
    };
    const heartbeat = await within(
      startHeartbeat(doric, {
        intervalMs: 20,
        hostname: 'fixture-host',
        warn: (message, fields) => warnings.push({ message, fields }),
      }),
      'startHeartbeat',
    );

    await until(() => committed.length > 0, 'a commit after the failed one');

    assert.equal(warnings.length, 1, JSON.stringify(warnings));

    const put = committed.find((item) => item.case === 'put');

    assert.ok(put?.case === 'put', 'the commit puts the heartbeat');
    assert.equal(hex(put.value.key), hex(hostHeartbeatKey));
    assert.equal(
      fromBinary(HostHeartbeatSchema, put.value.value).hostname,
      'fixture-host',
    );

    await within(heartbeat.delete(), 'the heartbeat delete');

    assert.ok(
      committed.some(
        (item) =>
          item.case === 'delete' && hex(item.value) === hex(hostHeartbeatKey),
      ),
      'delete commits the delete of the heartbeat key',
    );
  });
});

// ---------------------------------------------------------------------------
// K9: without platformKeys

describe('startPlatform without platformKeys', () => {
  test('K9: with a storage.backend/v1 provider the identity is read with Identity, as today', async (t) => {
    const env = await setupPlatform(
      t,
      {
        storage: {
          mode: 'serve-storage-identity',
          provides: ['storage.backend/v1@1.0.0'],
        },
      },
      {
        index: createCatalogIndex([
          file_doric_tools_v1_tools,
          file_doric_settings_v1_settings,
          file_doric_storage_backend_v1_backend,
        ]),
      },
    );

    assert.equal(env.platform.structuralFault, undefined);
    assert.equal(env.log.countOf('storage', 'identity:doric'), 1);
    assert.deepEqual(await catalogStorage(env.platform), {
      hostId: '6f1c2a4e-8b3d-4c5e-9f7a-1b2c3d4e5f60',
      storageGeneration: 3,
    });
  });
});
