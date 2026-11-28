// The platform's own keys in `storage.kv/v1` (spec
// `docs/designs/grpc-processes.md`, "Persisted data"; phase 4, S83): the layout
// marker, the migration in progress, the store's identity and the running
// host's heartbeat, each under `doric/` followed by its tuple in the index-key
// encoding of the sqlite engine (golden tuples of
// `bundles/foundation/sqlite/storage/tests/fixtures/index-keys.json`). The
// platform reads and writes them as the caller `doric`; their values are the
// messages of `doric/platform/storage_keys/v1/storage_keys.proto`.

import { hostname as osHostname } from 'node:os';

import {
  create,
  type DescMessage,
  fromBinary,
  type MessageShape,
  toBinary,
} from '@bufbuild/protobuf';
import { ConnectError } from '@connectrpc/connect';
import { createAsyncIterable } from '@connectrpc/connect/protocol';

import {
  type StorageIdentity,
  storageIdentitySchema,
} from '../contracts/basic/storage.js';
import { ContractError } from '../contracts/error.js';
import {
  HostHeartbeatSchema,
  LayoutMarkerSchema,
  StorageIdentitySchema,
} from '../contracts/gen/doric/platform/storage_keys/v1/storage_keys_pb.js';
import {
  type CommitRequest,
  KvService,
  PutSchema,
} from '../contracts/gen/doric/storage/kv/v1/kv_pb.js';
import { fromConnectError } from '../contracts/status.js';
import type { DoricCaller } from './index.js';

export type { StorageIdentity } from '../contracts/basic/storage.js';
export {
  type HostHeartbeat,
  HostHeartbeatSchema,
  type LayoutCounts,
  LayoutCountsSchema,
  type LayoutMarker,
  LayoutMarkerSchema,
  type MigrationProgress,
  MigrationProgressSchema,
  type SourceFingerprint,
  SourceFingerprintSchema,
  StorageIdentitySchema,
} from '../contracts/gen/doric/platform/storage_keys/v1/storage_keys_pb.js';

const hex = (value: string): Uint8Array =>
  Uint8Array.from(value.match(/../g) ?? [], (byte) =>
    Number.parseInt(byte, 16),
  );

const hexOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/** A KV call's failure as its `ContractError`. */
const kvError = (error: unknown): unknown =>
  error instanceof ConnectError ? fromConnectError(error) : error;

/** `value` of `key` decoded with `schema`, or `invalid_output`. */
const decode = <Desc extends DescMessage>(
  schema: Desc,
  key: Uint8Array,
  value: Uint8Array,
): MessageShape<Desc> => {
  try {
    return fromBinary(schema, value);
  } catch (error) {
    throw new ContractError(
      'invalid_output',
      `The value of ${hexOf(key)} does not decode: ${error instanceof Error ? error.message : String(error)}`,
      { key: hexOf(key) },
    );
  }
};

const under = (prefix: Uint8Array, tuple: Uint8Array): Uint8Array => {
  const key = new Uint8Array(prefix.length + tuple.length);

  key.set(prefix);
  key.set(tuple, prefix.length);

  return key;
};

/** The caller `doric`'s prefix: the UTF-8 bytes of `doric/`. */
export const platformPrefix: Uint8Array = new TextEncoder().encode('doric/');

/** `doric/("meta","layout")`: the {@link LayoutMarker}. */
export const layoutMarkerKey: Uint8Array = under(
  platformPrefix,
  hex('056d6574610001056c61796f75740001'),
);

/** `doric/("meta","migration")`: the {@link MigrationProgress}. */
export const migrationKey: Uint8Array = under(
  platformPrefix,
  hex('056d6574610001056d6967726174696f6e0001'),
);

/** `doric/("meta","identity")`: the store's {@link StorageIdentity}. */
export const identityKey: Uint8Array = under(
  platformPrefix,
  hex('056d6574610001056964656e746974790001'),
);

/** `doric/("meta","host")`: the running host's {@link HostHeartbeat}. */
export const hostHeartbeatKey: Uint8Array = under(
  platformPrefix,
  hex('056d657461000105686f73740001'),
);

/** The layout version a host with `platformKeys` boots over. */
export const layoutVersion = 1;

/** The message of `storage_not_migrated`. */
export const storageNotMigratedMessage =
  'Storage is not migrated: run storage-migrate.mjs';

/**
 * Reads the layout marker and the identity with one `KvService.Get` under
 * the caller `doric`, and answers the identity. Rejects with
 * `ContractError('storage_not_migrated', storageNotMigratedMessage)` when the
 * marker is absent, its `version` is not {@link layoutVersion}, or the
 * identity is absent; with `invalid_output` (`details.key`, the key in
 * hexadecimal) when a value does not decode; with the `ContractError` of the
 * KV call when it fails (`fromConnectError`).
 */
export const readPlatformKeys = async (
  doric: DoricCaller,
  options: { readonly signal?: AbortSignal } = {},
): Promise<StorageIdentity> => {
  const values = new Map<string, Uint8Array | undefined>();

  try {
    for await (const response of doric
      .client(KvService)
      .get(
        { keys: [layoutMarkerKey, identityKey] },
        options.signal === undefined ? {} : { signal: options.signal },
      )) {
      values.set(hexOf(response.key), response.value);
    }
  } catch (error) {
    throw kvError(error);
  }

  const markerValue = values.get(hexOf(layoutMarkerKey));
  const identityValue = values.get(hexOf(identityKey));
  const notMigrated = () =>
    new ContractError('storage_not_migrated', storageNotMigratedMessage);

  if (markerValue === undefined) {
    throw notMigrated();
  }

  const marker = decode(LayoutMarkerSchema, layoutMarkerKey, markerValue);

  if (marker.version !== layoutVersion || identityValue === undefined) {
    throw notMigrated();
  }

  const identity = decode(StorageIdentitySchema, identityKey, identityValue);
  const parsed = storageIdentitySchema.safeParse({
    hostId: identity.hostId,
    storageGeneration: identity.storageGeneration,
  });

  if (!parsed.success) {
    throw new ContractError(
      'invalid_output',
      `The value of ${hexOf(identityKey)} is not a storage identity: ${parsed.error.message}`,
      { key: hexOf(identityKey) },
    );
  }

  return parsed.data;
};

/** Commits `items` as one `KvService.Commit`; rejects with its error. */
const commit = async (
  doric: DoricCaller,
  items: readonly CommitRequest['item'][],
): Promise<void> => {
  try {
    await doric
      .client(KvService)
      .commit(createAsyncIterable(items.map((item) => ({ item }))));
  } catch (error) {
    throw kvError(error);
  }
};

/** The running host's heartbeat, from {@link startHeartbeat}. */
export interface Heartbeat {
  /**
   * Stops the timer, waits for a commit in flight, then commits the delete
   * of {@link hostHeartbeatKey}. Rejects with the KV call's error; a second
   * call resolves at once.
   */
  delete(): Promise<void>;
}

export interface HeartbeatOptions {
  /** Between two commits; 15,000 ms when undefined. */
  readonly intervalMs?: number;
  /** The clock, epoch ms; `Date.now` when undefined. */
  readonly now?: () => number;
  /** The heartbeat's `hostname`; `os.hostname()` when undefined. */
  readonly hostname?: string;
  /** Where a failed commit goes; `console.warn` when undefined. */
  readonly warn?: (
    message: string,
    fields: Readonly<Record<string, unknown>>,
  ) => void;
}

/**
 * Commits the {@link HostHeartbeat} `{ startedAt, heartbeatAt, hostname }`
 * under {@link hostHeartbeatKey} once, then every `intervalMs` on an unref'd
 * timer, each time with `heartbeatAt` now and the same `startedAt`. Every
 * failed commit, the first included, goes to `warn` and the next tick tries
 * again; never rejects for a commit.
 */
export const startHeartbeat = async (
  doric: DoricCaller,
  options: HeartbeatOptions = {},
): Promise<Heartbeat> => {
  const now = options.now ?? Date.now;
  const host = options.hostname ?? osHostname();
  const warn =
    options.warn ??
    ((message: string, fields: Readonly<Record<string, unknown>>) => {
      console.warn(message, fields);
    });
  const startedAt = now();
  const beat = async (): Promise<void> => {
    const value = toBinary(
      HostHeartbeatSchema,
      create(HostHeartbeatSchema, {
        startedAt,
        heartbeatAt: now(),
        hostname: host,
      }),
    );

    try {
      await commit(doric, [
        {
          case: 'put',
          value: create(PutSchema, { key: hostHeartbeatKey, value }),
        },
      ]);
    } catch (error) {
      warn('Host heartbeat commit failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };
  let inFlight = beat();

  await inFlight;

  const timer = setInterval(() => {
    inFlight = inFlight.then(beat);
  }, options.intervalMs ?? 15_000);

  timer.unref();

  let deleted: Promise<void> | undefined;

  return {
    delete: () => {
      if (deleted !== undefined) {
        return Promise.resolve();
      }

      clearInterval(timer);
      deleted = inFlight.then(() =>
        commit(doric, [{ case: 'delete', value: hostHeartbeatKey }]),
      );

      return deleted;
    },
  };
};

/**
 * {@link readPlatformKeys}, then {@link startHeartbeat}: the body of the
 * supervisor's `afterBackends` for a platform with `platformKeys`.
 */
export const checkPlatformKeys = async (
  doric: DoricCaller,
): Promise<{
  readonly identity: StorageIdentity;
  readonly heartbeat: Heartbeat;
}> => {
  const identity = await readPlatformKeys(doric);
  const heartbeat = await startHeartbeat(doric);

  return { identity, heartbeat };
};
