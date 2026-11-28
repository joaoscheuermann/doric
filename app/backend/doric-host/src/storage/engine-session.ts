// The reduced platform of the storage scripts (spec
// `docs/designs/grpc-processes.md`, "The storage scripts"; slice S83b): the
// staged engine bundle `sqlite` alone, through which a command calls the
// engine as the caller `doric`.

import { basename } from 'node:path';

import { buildCatalog, discoverBundles, PLATFORM_VERSION } from 'bundle';
import {
  type DoricCaller,
  readStagedCatalogIndex,
  stagedCommandOf,
  stagedHostPart,
  startPlatform,
  withBasicContracts,
} from 'bundle/platform';
import { DiagnosticsStore } from 'bundle/runtime';

/** The engine bundle the session runs. */
const engine = 'sqlite';

/** Where {@link openEngineSession} finds its bundles and its store. */
export interface EngineSessionOptions {
  /** The staging directory (`DORIC_BUNDLES_PATH` or the script's `bundles/`). */
  readonly bundlesPath: string;
  /** The store's directory, the engine's `DORIC_STORAGE_PATH`. */
  readonly storagePath: string;
  /** Starts the engine with `DORIC_SQLITE_READ_ONLY=1` (the inspection tool). */
  readonly readOnly?: boolean;
}

/** A running engine bundle and the caller that reaches it. */
export interface EngineSession {
  /** Calls the engine as `doric` (`storage.kv/v1`, `storage/v2`). */
  readonly doric: DoricCaller;
  /** Shuts the reduced platform down: the engine gets `Stop`. */
  close(): Promise<void>;
}

/**
 * Starts a reduced platform with the staged `sqlite` alone: reads
 * `bundlesPath` with `discoverBundles`, resolves it with `buildCatalog` under
 * the composition `{ core: 'sqlite', enabled: ['sqlite'], providers: {} }`,
 * and calls `startPlatform` with that resolution,
 * `withBasicContracts(await readStagedCatalogIndex(bundlesPath, ['sqlite']))`,
 * `stagedCommandOf(bundlesPath)`, `stagedHostPart(bundlesPath)`, a fresh
 * `DiagnosticsStore`, and the process's environment with
 * `DORIC_STORAGE_PATH` set to `storagePath` (and `DORIC_SQLITE_READ_ONLY=1`
 * when `readOnly`); no `publicAddress`, `required`, `composition` nor
 * `platformKeys`, so the session reads and writes no key while it boots.
 *
 * Resolves once `sqlite` is active, with the `DoricCaller` that
 * `beforeListen` received. Rejects with
 * `The engine bundle sqlite is not staged in <bundlesPath>.` when the
 * staging directory holds no `sqlite`; with the resolution's recovery reason
 * when the resolution is in recovery; with `sqlite`'s quarantine message
 * when it is not active after the boot. Nothing is left running on a
 * rejection.
 */
export const openEngineSession = async (
  options: EngineSessionOptions,
): Promise<EngineSession> => {
  const { bundlesPath, storagePath, readOnly } = options;
  const installed = await discoverBundles(bundlesPath);

  if (
    !installed.some(
      (bundle) => (bundle.read?.manifest.id ?? basename(bundle.dir)) === engine,
    )
  ) {
    throw new Error(
      `The engine bundle ${engine} is not staged in ${bundlesPath}.`,
    );
  }

  const resolved = buildCatalog({
    installed,
    embedded: [],
    composition: { core: engine, enabled: [engine], providers: {} },
    platformVersion: PLATFORM_VERSION,
    generation: 1,
  });

  if (resolved.recovery !== undefined) {
    throw new Error(resolved.recovery.reason);
  }

  const diagnostics = new DiagnosticsStore({ generation: 1 });

  diagnostics.load(resolved);

  let doric: DoricCaller | undefined;
  const platform = await startPlatform({
    index: withBasicContracts(
      await readStagedCatalogIndex(bundlesPath, [engine]),
    ),
    resolved,
    commandOf: stagedCommandOf(bundlesPath),
    hostPart: stagedHostPart(bundlesPath),
    diagnostics,
    env: {
      ...process.env,
      DORIC_STORAGE_PATH: storagePath,
      ...(readOnly === true ? { DORIC_SQLITE_READ_ONLY: '1' } : {}),
    },
    beforeListen: (caller) => {
      doric = caller;

      return Promise.resolve();
    },
  });
  const state = diagnostics.state(engine);

  if (state !== 'active' || doric === undefined) {
    await platform.shutdown();

    throw new Error(
      diagnostics.reasons(engine).at(-1)?.message ??
        `The engine bundle ${engine} is ${state ?? 'not scheduled'}.`,
    );
  }

  return { doric, close: () => platform.shutdown() };
};
