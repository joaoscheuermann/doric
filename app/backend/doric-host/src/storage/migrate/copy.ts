// `copy` (spec "Persisted data", "The copy" steps 1–11; plan Q13): copies a
// 1.x database into the store through one engine session and one reader.

import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';

import {
  create,
  fromBinary,
  type MessageInitShape,
  toBinary,
} from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';
import { discoverBundles, PLATFORM_VERSION } from 'bundle';
import {
  type CommitRequestSchema,
  KvService,
} from 'bundle/contracts/gen/doric/storage/kv/v1/kv_pb.js';
import type { StorageService } from 'bundle/contracts/gen/doric/storage/v2/storage_pb.js';
import {
  type DoricCaller,
  HostHeartbeatSchema,
  hostHeartbeatKey,
  identityKey,
  type LayoutCounts,
  LayoutMarkerSchema,
  layoutMarkerKey,
  layoutVersion,
  MigrationProgressSchema,
  migrationKey,
  readStagedCatalogIndex,
  StorageIdentitySchema,
} from 'bundle/platform';

import { readFingerprint, sameFingerprint } from '../legacy/fingerprint.js';
import type { LegacyDeclaredType, LegacySource } from '../legacy/read.js';
import { storedMessages } from '../persisted-json.js';
import { hostInUse } from './host.js';
import { Importer, ImportFailure, indexDifferences } from './import.js';
import {
  formatReport,
  RowFailure,
  type SourceReport,
  walkSource,
} from './source.js';
import { checkCopy, VerifyError } from './verify.js';

/** The last report line after a full copy (Q10). */
export const copiedEnding =
  'Copied every 1.x row; the layout marker is written.';
/** The last report line after a row stopped the copy (Q10). */
export const stoppedEnding =
  'The copy stopped before the marker; run it again after fixing the row.';
/** The report line when the marker's source equals the database's. */
export const alreadyMigratedLine = 'Already migrated.';
/** Exit 2: the marker's source differs from the database's, without `--replace`. */
export const sourceChangedMessage =
  'The 1.x database changed after the migration; run with --replace to copy it again, which discards what 2.0.0 wrote.';
/** Exit 2 (`copy` and `init`): no marker, and keys other than `("meta","migration")`. Moved here from `index.ts`. */
export const dataWithoutMarkerMessage =
  'The store holds data but no layout marker; nothing was written.';
/** Exit 2 (`copy` and `check-source`): `missingMigrations()` is not empty. Moved here from `index.ts`. */
export const upgradeFirstMessage = 'Upgrade to the last 1.x release first.';

/**
 * A command's outcome. It has the same shape as `index.ts`'s `Outcome`:
 * - `code` is 0 (copied, or already migrated), 2 (refused: a host in use, a
 *   changed source, data without a marker, or a source short of the last
 *   migration), or 1 (a row stopped the copy);
 * - `report` is printed to stdout, one line each, before `message`;
 * - `message` is one line printed to stderr.
 */
export interface CopyResult {
  readonly code: 0 | 1 | 2;
  readonly report?: readonly string[];
  readonly message?: string;
}

/** What {@link copyLegacy} runs over. The caller opens and closes both ends. */
export interface CopyInput {
  /** The open 1.x reader (`openLegacy`). */
  readonly source: LegacySource;
  /** The engine session's caller: `storage.kv/v1` for the platform's keys and `ClearRange`. */
  readonly doric: DoricCaller;
  /** `storage/v2` as `doric`, for `Import` and `Inspect`; a test wraps it (Y7, Y8). */
  readonly storage: Client<typeof StorageService>;
  /** The staging directory; the messages and descriptor sets come from its bundles. */
  readonly bundlesPath: string;
  /** `--replace`. */
  readonly replace: boolean;
  /** Epoch milliseconds: the heartbeat's age, `startedAt` and `migratedAt`. */
  readonly now: () => number;
}

type CommitItem = MessageInitShape<typeof CommitRequestSchema>;

/** The values of the marker, the migration progress and the heartbeat. */
interface PlatformValues {
  readonly marker: Uint8Array | undefined;
  readonly migration: Uint8Array | undefined;
  readonly heartbeat: Uint8Array | undefined;
}

/** Reads the marker, the migration progress and the heartbeat with one `Get`. */
const readPlatformValues = async (
  doric: DoricCaller,
): Promise<PlatformValues> => {
  const values: (Uint8Array | undefined)[] = [];

  for await (const { value } of doric.client(KvService).get({
    keys: [layoutMarkerKey, migrationKey, hostHeartbeatKey],
  })) {
    values.push(value);
  }

  const [marker, migration, heartbeat] = values;

  return { marker, migration, heartbeat };
};

/** One KV commit of `items`. */
const commit = async (
  doric: DoricCaller,
  items: readonly CommitItem[],
): Promise<void> => {
  async function* stream(): AsyncGenerator<CommitItem> {
    yield* items;
  }

  await doric.client(KvService).commit(stream());
};

/** `ClearRange` of the whole keyspace. */
const clearAll: CommitItem = {
  item: {
    case: 'clearRange',
    value: { start: new Uint8Array(), end: Uint8Array.of(0xff) },
  },
};

/** `put key = value`. */
const put = (key: Uint8Array, value: Uint8Array): CommitItem => ({
  item: { case: 'put', value: { key, value } },
});

/** Whether the whole keyspace holds no key. */
export const isEmpty = async (doric: DoricCaller): Promise<boolean> => {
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

/**
 * Runs the copy. A `prelude` of report lines builds up along the way, and
 * every result's `report` starts with it.
 *
 * 1. Reads `layoutMarkerKey`, `migrationKey` and `hostHeartbeatKey` with one
 *    KV `Get`.
 * 2. `hostInUse(heartbeat, now())`. On `refuse` it returns
 *    `{ code: 2, message: line }` and has written nothing. Otherwise the
 *    `line`, if any, joins the prelude.
 * 3. `source.missingMigrations()` not empty: it returns
 *    `{ code: 2, report: prelude, message: upgradeFirstMessage }`. This check
 *    runs before any write and any fingerprint read, so a database too old
 *    for the storage tables gets this message too.
 * 4. With `replace`, one KV commit of `clearRange [ '', 0xff )`, then reads
 *    step 1's keys again. This happens whether or not a marker is present or
 *    the source is the same.
 * 5. Marker present: `readFingerprint(source)`. If `sameFingerprint`, it
 *    returns `{ code: 0, report: [...prelude, alreadyMigratedLine] }` and
 *    writes nothing. Otherwise it returns
 *    `{ code: 2, report: prelude, message: sourceChangedMessage }`.
 * 6. No marker: if the keyspace is empty or holds `migrationKey`, one KV
 *    commit of `clearRange [ '', 0xff )`. Otherwise it returns
 *    `{ code: 2, report: prelude, message: dataWithoutMarkerMessage }` and
 *    writes nothing.
 * 7. Puts `migrationKey` = `MigrationProgress { startedAt: now(), source }`,
 *    where `source` is `readFingerprint(source)`.
 * 8. Reads the staged registry, which is
 *    `readStagedCatalogIndex(bundlesPath, ids).registry` with the ids of
 *    `discoverBundles(bundlesPath)` (as `check-source`), and
 *    `storedMessages` of it.
 * 9. Puts `identityKey` = `StorageIdentity`: `source.identity()` unchanged,
 *    or `{ hostId: randomUUID(), storageGeneration: 1 }` when it is
 *    `undefined`. `indexDifferences([...source.declaredTypes()], messages)`
 *    joins the prelude.
 * 10. `walkSource({ source, messages, failFast: true, visit: importer.add })`,
 *    then `importer.finish()`, with one `Importer` over `storage` and the
 *    registry, then `checkCopy(storage, counts)`: `storage/v2.Check` finds no
 *    violation, and its counts per prefix equal the copy's.
 * 11. One KV commit of `put layoutMarkerKey` and `delete migrationKey`. The
 *    marker is `LayoutMarker { version: layoutVersion, migratedFrom: "1.x",
 *    migratedAt: now(), platformVersion: PLATFORM_VERSION, source (step 7's),
 *    counts (step 10's map, keyed by bundle id) }`. It returns
 *    `{ code: 0, report: [...prelude, ...formatReport(report, copiedEnding)] }`.
 *
 * Stops (exit 1, no marker, `("meta","migration")` left, prelude first):
 * - `RowFailure`: `report: [...prelude, ...formatReport(error.report, stoppedEnding)]`.
 *   The cut lines and the one `failed` line come from the walk so far.
 * - `ImportFailure` or `VerifyError`: `report: [...prelude,
 *   ``failed ${what} ${key}: ${error}``, stoppedEnding]` from its `failure`.
 *
 * Every KV value it writes is `toBinary` of its message. It rejects, and the
 * command exits 1 with the error's message, on a KV, reader, descriptor or
 * transport error, or when a stored platform key does not decode.
 */
export const copyLegacy = async (input: CopyInput): Promise<CopyResult> => {
  const { source, doric, storage, bundlesPath, replace, now } = input;
  const prelude: string[] = [];
  let values = await readPlatformValues(doric);
  const host = hostInUse(
    values.heartbeat === undefined
      ? undefined
      : fromBinary(HostHeartbeatSchema, values.heartbeat),
    now(),
  );

  if (host?.refuse === true) return { code: 2, message: host.line };
  if (host !== undefined) prelude.push(host.line);

  if ((await source.missingMigrations()).length > 0) {
    return { code: 2, report: prelude, message: upgradeFirstMessage };
  }

  if (replace) {
    await commit(doric, [clearAll]);
    values = await readPlatformValues(doric);
  }

  if (values.marker !== undefined) {
    const marker = fromBinary(LayoutMarkerSchema, values.marker);

    return sameFingerprint(marker.source, await readFingerprint(source))
      ? { code: 0, report: [...prelude, alreadyMigratedLine] }
      : { code: 2, report: prelude, message: sourceChangedMessage };
  }

  if (values.migration === undefined && !(await isEmpty(doric))) {
    return { code: 2, report: prelude, message: dataWithoutMarkerMessage };
  }

  await commit(doric, [clearAll]);

  const fingerprint = await readFingerprint(source);

  await commit(doric, [
    put(
      migrationKey,
      toBinary(
        MigrationProgressSchema,
        create(MigrationProgressSchema, {
          startedAt: now(),
          source: fingerprint,
        }),
      ),
    ),
  ]);

  const ids = (await discoverBundles(bundlesPath)).map(
    (bundle) => bundle.read?.manifest.id ?? basename(bundle.dir),
  );
  const { registry } = await readStagedCatalogIndex(bundlesPath, ids);
  const messages = storedMessages(registry);
  const identity = (await source.identity()) ?? {
    hostId: randomUUID(),
    storageGeneration: 1,
  };

  await commit(doric, [
    put(
      identityKey,
      toBinary(StorageIdentitySchema, create(StorageIdentitySchema, identity)),
    ),
  ]);

  const declared: LegacyDeclaredType[] = [];

  for await (const row of source.declaredTypes()) declared.push(row);
  prelude.push(...indexDifferences(declared, messages));

  const importer = new Importer({ storage, registry });
  let report: SourceReport;
  let counts: ReadonlyMap<string, LayoutCounts>;

  try {
    report = await walkSource({
      source,
      messages,
      failFast: true,
      visit: (row) => importer.add(row),
    });
    counts = await importer.finish();
    await checkCopy(storage, counts);
  } catch (error) {
    if (error instanceof RowFailure) {
      return {
        code: 1,
        report: [...prelude, ...formatReport(error.report, stoppedEnding)],
      };
    }

    if (error instanceof ImportFailure || error instanceof VerifyError) {
      const { what, key, error: text } = error.failure;

      return {
        code: 1,
        report: [...prelude, `failed ${what} ${key}: ${text}`, stoppedEnding],
      };
    }

    throw error;
  }

  const marker = create(LayoutMarkerSchema, {
    version: layoutVersion,
    migratedFrom: '1.x',
    migratedAt: now(),
    platformVersion: PLATFORM_VERSION,
    source: fingerprint,
    counts: Object.fromEntries(counts),
  });

  await commit(doric, [
    put(layoutMarkerKey, toBinary(LayoutMarkerSchema, marker)),
    { item: { case: 'delete', value: migrationKey } },
  ]);

  return {
    code: 0,
    report: [...prelude, ...formatReport(report, copiedEnding)],
  };
};
