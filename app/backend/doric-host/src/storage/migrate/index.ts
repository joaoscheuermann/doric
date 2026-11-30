// `storage-migrate.mjs` (spec `docs/designs/grpc-processes.md`, "Persisted
// data" and "The storage scripts"; slices S83b, S86 and S87): the one-time
// migration's command, built by `doric-host:build-storage-scripts` to
// `app/backend/doric-host/dist/storage-migrate.mjs`. S83b built `init`, S86
// `check-source`, S87 `copy`.
//
// Usage: `node storage-migrate.mjs init | check-source [--source <URL>] |
// copy [--source <URL>] [--replace]`. Any other argument exits 1 with a usage
// line. The staging directory is `DORIC_BUNDLES_PATH`, or `bundles/` beside
// the script. The store of `init` and `copy` is `DORIC_STORAGE_PATH`, and its
// absence (unset or empty) exits 1. Exit codes: 0 on success, 1 on an error,
// 2 when it refuses the state it found.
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
//
// `check-source [--source <URL>]` (S86): reads and converts every 1.x row
// (steps 3, 4 and the conversion of step 6), prints the report to stdout,
// writes nothing and starts no bundle. The URL is `--source`, or else
// `DORIC_V1_DATABASE_URL`; it is never printed. The bundles are
// `DORIC_BUNDLES_PATH`, or `bundles/` beside the script; `DORIC_STORAGE_PATH`
// is not read. Exit codes: 0 when every row converts, 2 when the source is
// not the last 1.x schema, 1 otherwise (a row that does not convert, a bad
// argument, a missing URL, a connection or descriptor error).
//
// `copy [--source <URL>] [--replace]` (S87c): copies the 1.x database at the
// URL (`--source`, or else `DORIC_V1_DATABASE_URL`; it is never printed) into
// the store over one engine session (`migrate/copy.ts`). It prints the report
// to stdout and a refusal or error to stderr. Exit codes:
// - 0: copied, or `Already migrated.`;
// - 2: a host uses the store, the source changed since the marker (without
//   `--replace`), data without a marker, or a source short of the last 1.x
//   migration;
// - 1: anything else, the first row that stops the copy included.
// `--replace` clears the store first, even when the source is unchanged.

import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { create, type MessageInitShape, toBinary } from '@bufbuild/protobuf';
import { discoverBundles, PLATFORM_VERSION } from 'bundle';
import {
  type CommitRequestSchema,
  KvService,
} from 'bundle/contracts/gen/doric/storage/kv/v1/kv_pb.js';
import { StorageService } from 'bundle/contracts/gen/doric/storage/v2/storage_pb.js';
import {
  type DoricCaller,
  identityKey,
  LayoutMarkerSchema,
  layoutMarkerKey,
  layoutVersion,
  readStagedCatalogIndex,
  StorageIdentitySchema,
} from 'bundle/platform';

import { openEngineSession } from '../engine-session.js';
import { openLegacy } from '../legacy/read.js';
import { storedMessages } from '../persisted-json.js';
import {
  copyLegacy,
  dataWithoutMarkerMessage,
  isEmpty,
  upgradeFirstMessage,
} from './copy.js';
import { checkSource, formatReport } from './source.js';

/** `init` with any extra argument (unchanged; spec 1776). */
const usage = 'usage: node storage-migrate.mjs init';
/** `check-source` with any argument other than one `--source <URL>` (unchanged). */
const checkSourceUsage =
  'usage: node storage-migrate.mjs check-source [--source <URL>]';
/** `copy` with any argument but `--source <URL>` and `--replace`, each at most once, in any order. */
const copyUsage =
  'usage: node storage-migrate.mjs copy [--source <URL>] [--replace]';
/** No arguments, or an unknown command. It still matches M6's /usage/ and /init/. */
const commandsUsage =
  'usage: node storage-migrate.mjs init | check-source [--source <URL>] | copy [--source <URL>] [--replace]';
/** Exit 1 (`check-source` and `copy`): no URL from `--source` or `DORIC_V1_DATABASE_URL`. Unchanged. */
const noSourceMessage =
  'No 1.x database: pass --source <URL> or set DORIC_V1_DATABASE_URL.';
/** Exit 1 (`init` and `copy`): unchanged text, now a constant. */
const noStoragePathMessage = 'DORIC_STORAGE_PATH is not set.';

const configuredMessage =
  'A 1.x database is configured: copy it first (README, "Upgrading from 1.x"), or remove DORIC_POSTGRES_* and DORIC_DATABASE_URL to start empty.';

/** A command's outcome: its exit code, the report it prints to stdout, and the line it prints to stderr. */
interface Outcome {
  readonly code: 0 | 1 | 2;
  /** stdout lines; only `check-source` (once it reached `checkSource`) and `copy` set them. */
  readonly report?: readonly string[];
  /** One stderr line: a usage, a refusal or an error. */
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

/** The staging directory: `DORIC_BUNDLES_PATH`, or `bundles/` beside the script. */
const bundlesPathOf = (): string =>
  process.env.DORIC_BUNDLES_PATH ||
  join(dirname(fileURLToPath(import.meta.url)), 'bundles');

/**
 * `check-source`:
 * 1. resolve the URL and the bundles path;
 * 2. call `openLegacy`;
 * 3. check `missingMigrations()`; if any is missing, exit 2 with
 *    `upgradeFirstMessage`;
 * 4. call `storedMessages(readStagedCatalogIndex(bundlesPath,
 *    discoverBundles ids).registry)`;
 * 5. call `checkSource`, and set `report: formatReport(…)` with code 0 when
 *    `failures` is empty, else 1;
 * 6. close the reader in a `finally`.
 *
 * A thrown error becomes exit 1 with its message, as `main`'s catch does. It
 * never writes the 1.x database or a store.
 */
const checkSourceCommand = async (
  args: readonly string[],
): Promise<Outcome> => {
  let flag: string | undefined;

  if (args.length === 0) {
    flag = undefined;
  } else if (args.length === 2 && args[0] === '--source') {
    flag = args[1];
  } else {
    return { code: 1, message: checkSourceUsage };
  }

  const url = flag || process.env.DORIC_V1_DATABASE_URL || '';

  if (url === '') return { code: 1, message: noSourceMessage };

  const bundlesPath = bundlesPathOf();
  const source = await openLegacy(url);

  try {
    if ((await source.missingMigrations()).length > 0) {
      return { code: 2, message: upgradeFirstMessage };
    }

    const ids = (await discoverBundles(bundlesPath)).map(
      (bundle) => bundle.read?.manifest.id ?? basename(bundle.dir),
    );
    const messages = storedMessages(
      (await readStagedCatalogIndex(bundlesPath, ids)).registry,
    );
    const report = await checkSource({ source, messages });

    return {
      code: report.failures.length === 0 ? 0 : 1,
      report: formatReport(report),
    };
  } finally {
    await source.close();
  }
};

/**
 * `copy`:
 * 1. Parses `args`. It accepts `--replace` and `--source <value>` (the next
 *    argument, whatever it is), each at most once, in any order. Anything
 *    else, a repeat, or a `--source` with no next argument returns
 *    `{ code: 1, message: copyUsage }`.
 * 2. The URL is the `--source` value, or else `DORIC_V1_DATABASE_URL`; an
 *    empty value counts as absent, as in `check-source`. With no URL it
 *    returns `{ code: 1, message: noSourceMessage }`. This check comes before
 *    step 3's.
 * 3. An unset or empty `DORIC_STORAGE_PATH` returns
 *    `{ code: 1, message: noStoragePathMessage }`.
 * 4. `openLegacy(url)`, then `openEngineSession({ bundlesPath, storagePath })`.
 *    Neither starts when an earlier step returned.
 * 5. `copyLegacy({ source, doric: session.doric,
 *    storage: session.doric.client(StorageService), bundlesPath, replace,
 *    now: Date.now })`, returning its result.
 * 6. Closes the session, then the reader, in `finally` blocks. It closes only
 *    what it opened.
 *
 * A rejection reaches `main`'s catch: exit 1 with the error's message on
 * stderr and no report.
 */
const copyCommand = async (args: readonly string[]): Promise<Outcome> => {
  let flag: string | undefined;
  let replace = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === '--replace' && !replace) {
      replace = true;
    } else if (
      arg === '--source' &&
      flag === undefined &&
      index + 1 < args.length
    ) {
      index += 1;
      flag = args[index] ?? '';
    } else {
      return { code: 1, message: copyUsage };
    }
  }

  const url = flag || process.env.DORIC_V1_DATABASE_URL || '';

  if (url === '') return { code: 1, message: noSourceMessage };

  const storagePath = process.env.DORIC_STORAGE_PATH ?? '';

  if (storagePath === '') return { code: 1, message: noStoragePathMessage };

  const bundlesPath = bundlesPathOf();
  const source = await openLegacy(url);

  try {
    const session = await openEngineSession({ bundlesPath, storagePath });

    try {
      return await copyLegacy({
        source,
        doric: session.doric,
        storage: session.doric.client(StorageService),
        bundlesPath,
        replace,
        now: Date.now,
      });
    } finally {
      await session.close();
    }
  } finally {
    await source.close();
  }
};

const main = (args: readonly string[]): Promise<Outcome> => {
  const [command, ...rest] = args;

  if (command === 'copy') return copyCommand(rest);

  if (command === 'check-source') return checkSourceCommand(rest);

  if (command !== 'init') {
    return Promise.resolve({ code: 1, message: commandsUsage });
  }

  if (rest.length !== 0) {
    return Promise.resolve({ code: 1, message: usage });
  }

  const storagePath = process.env.DORIC_STORAGE_PATH ?? '';

  if (storagePath === '') {
    return Promise.resolve({ code: 1, message: noStoragePathMessage });
  }

  return init(bundlesPathOf(), storagePath);
};

try {
  const { code, report, message } = await main(process.argv.slice(2));

  for (const line of report ?? []) console.log(line);
  if (message !== undefined) console.error(message);
  process.exitCode = code;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
