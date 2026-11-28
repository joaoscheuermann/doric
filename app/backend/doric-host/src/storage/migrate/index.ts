// `storage-migrate.mjs` (spec `docs/designs/grpc-processes.md`, "Persisted
// data" and "The storage scripts"; slice S83b): the one-time migration's
// command, built by `doric-host:build-storage-scripts` to
// `app/backend/doric-host/dist/storage-migrate.mjs`. S83b holds only `init`.
//
// Usage: `node storage-migrate.mjs init`. Any other argument exits 1 with a
// usage line. The staging directory is `DORIC_BUNDLES_PATH`, or `bundles/`
// beside the script; the store is `DORIC_STORAGE_PATH`, whose absence (unset
// or empty) exits 1. Exit codes: 0 on success, 1 on an error, 2 when it
// refuses the state it found.
//
// `init`, over the engine session (`../engine-session.ts`):
// - the layout marker `doric/("meta", "layout")` present: exits 0, writes
//   nothing;
// - no marker and an empty keyspace, with `DORIC_POSTGRES_USER` or
//   `DORIC_DATABASE_URL` set: exits 2 with `A 1.x database is configured:
//   copy it first (README, "Upgrading from 1.x"), or remove DORIC_POSTGRES_*
//   and DORIC_DATABASE_URL to start empty.`;
// - no marker and an empty keyspace otherwise: one KV commit, conditioned on
//   the marker and the identity being absent, of
//   `StorageIdentity { hostId: randomUUID(), storageGeneration: 1 }` and
//   `LayoutMarker { version: 1, migratedFrom: "none", migratedAt: now,
//   platformVersion: PLATFORM_VERSION }`; exits 0;
// - no marker and other keys: exits 2 with `The store holds data but no
//   layout marker; nothing was written.` (it never clears a store).

import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { create, type MessageInitShape, toBinary } from '@bufbuild/protobuf';
import { PLATFORM_VERSION } from 'bundle';
import {
  type CommitRequestSchema,
  KvService,
} from 'bundle/contracts/gen/doric/storage/kv/v1/kv_pb.js';
import {
  type DoricCaller,
  identityKey,
  LayoutMarkerSchema,
  layoutMarkerKey,
  layoutVersion,
  StorageIdentitySchema,
} from 'bundle/platform';

import { openEngineSession } from '../engine-session.js';

const usage = 'usage: node storage-migrate.mjs init';

const configuredMessage =
  'A 1.x database is configured: copy it first (README, "Upgrading from 1.x"), or remove DORIC_POSTGRES_* and DORIC_DATABASE_URL to start empty.';

const dataWithoutMarkerMessage =
  'The store holds data but no layout marker; nothing was written.';

/** A command's outcome: its exit code and the line it prints, if any. */
interface Outcome {
  readonly code: 0 | 1 | 2;
  readonly message?: string;
}

const isSet = (name: string): boolean => (process.env[name] ?? '') !== '';

/** Whether the layout marker is present. */
const hasMarker = async (doric: DoricCaller): Promise<boolean> => {
  for await (const { value } of doric
    .client(KvService)
    .get({ keys: [layoutMarkerKey] })) {
    if (value !== undefined) return true;
  }

  return false;
};

/** Whether the whole keyspace holds no key. */
const isEmpty = async (doric: DoricCaller): Promise<boolean> => {
  for await (const _ of doric.client(KvService).range({
    start: new Uint8Array(),
    end: Uint8Array.of(0xff),
    limit: 1,
    keysOnly: true,
  })) {
    return false;
  }

  return true;
};

/** One commit of a fresh identity and the marker, both absent before. */
const writeFresh = async (doric: DoricCaller): Promise<void> => {
  const identity = toBinary(
    StorageIdentitySchema,
    create(StorageIdentitySchema, {
      hostId: randomUUID(),
      storageGeneration: 1,
    }),
  );
  const marker = toBinary(
    LayoutMarkerSchema,
    create(LayoutMarkerSchema, {
      version: layoutVersion,
      migratedFrom: 'none',
      migratedAt: Date.now(),
      platformVersion: PLATFORM_VERSION,
    }),
  );
  const requests: MessageInitShape<typeof CommitRequestSchema>[] = [
    {
      item: {
        case: 'condition',
        value: { key: layoutMarkerKey, version: 0 },
      },
    },
    { item: { case: 'condition', value: { key: identityKey, version: 0 } } },
    { item: { case: 'put', value: { key: identityKey, value: identity } } },
    { item: { case: 'put', value: { key: layoutMarkerKey, value: marker } } },
  ];

  async function* stream() {
    yield* requests;
  }

  await doric.client(KvService).commit(stream());
};

const init = async (
  bundlesPath: string,
  storagePath: string,
): Promise<Outcome> => {
  const session = await openEngineSession({ bundlesPath, storagePath });

  try {
    if (await hasMarker(session.doric)) return { code: 0 };

    if (!(await isEmpty(session.doric))) {
      return { code: 2, message: dataWithoutMarkerMessage };
    }

    if (isSet('DORIC_POSTGRES_USER') || isSet('DORIC_DATABASE_URL')) {
      return { code: 2, message: configuredMessage };
    }

    await writeFresh(session.doric);

    return { code: 0 };
  } finally {
    await session.close();
  }
};

const main = (args: readonly string[]): Promise<Outcome> => {
  if (args.length !== 1 || args[0] !== 'init') {
    return Promise.resolve({ code: 1, message: usage });
  }

  const storagePath = process.env.DORIC_STORAGE_PATH ?? '';

  if (storagePath === '') {
    return Promise.resolve({
      code: 1,
      message: 'DORIC_STORAGE_PATH is not set.',
    });
  }

  const bundlesPath =
    process.env.DORIC_BUNDLES_PATH ||
    join(dirname(fileURLToPath(import.meta.url)), 'bundles');

  return init(bundlesPath, storagePath);
};

try {
  const { code, message } = await main(process.argv.slice(2));

  if (message !== undefined) console.error(message);
  process.exitCode = code;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
