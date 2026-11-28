// The staged `sqlite` bundle for the tests that run it on the platform
// (`tests/native-host.test.ts`, T4.22; `tests/platform/storage-keys.test.ts`,
// S83): its staging from the debug build in `dist/target`, a staged bundle as
// a catalog candidate, and the host resolution of a fixture `core` that
// requires `storage.kv/v1` beside the staged `sqlite`.

import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { discoverBundles, stageBundles } from '../../src/index.js';
import {
  type CatalogCandidate,
  type ResolvedEnvironment,
  resolveEnvironment,
} from '../../src/runtime/index.js';
import { coreCandidate } from './scripted-host.js';

/** The repository's root, from `dist-tests/tests/support`. */
export const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
);

/** The staged bundle `id` of `bundlesDir` as a catalog candidate. */
export const stagedCandidate = async (
  bundlesDir: string,
  id: string,
): Promise<CatalogCandidate> => {
  const bundle = (await discoverBundles(bundlesDir)).find(
    ({ read }) => read?.manifest.id === id,
  );

  assert.ok(bundle !== undefined, `${id} is staged in ${bundlesDir}`);

  return {
    id,
    source: { kind: 'installed', dir: bundle.dir },
    ...(bundle.read === undefined ? {} : { manifest: bundle.read.manifest }),
    ...(bundle.descriptor === undefined
      ? {}
      : { descriptor: bundle.descriptor }),
    errors: bundle.errors,
  };
};

/**
 * Stages `bundles/foundation/sqlite` in `destination` with its debug engine
 * (`dist/target/doric-sqlite/debug`).
 */
export const stageSqlite = async (destination: string): Promise<void> => {
  await stageBundles(
    destination,
    [join(repositoryRoot, 'bundles/foundation/sqlite')],
    { dev: true, targetDir: join(repositoryRoot, 'dist/target') },
  );
};

/**
 * The host resolution of the fixture `core` (`coreCandidate`, an `alive`
 * script) requiring `storage.kv/v1@^1.0.0` and the staged `sqlite` as its
 * provider; asserts both are scheduled.
 */
export const resolveSqlite = (
  sqlite: CatalogCandidate,
): ResolvedEnvironment => {
  const resolved = resolveEnvironment(
    {
      candidates: [coreCandidate(undefined, ['storage.kv/v1@^1.0.0']), sqlite],
      composition: {
        core: 'core',
        enabled: ['core', 'sqlite'],
        providers: { 'storage.kv/v1': 'sqlite' },
      },
      platformVersion: '1.0.0',
      generation: 1,
    },
    'host',
  );

  assert.deepEqual(
    ['core', 'sqlite'].map(
      (id) => resolved.entries.find((entry) => entry.id === id)?.state,
    ),
    ['scheduled', 'scheduled'],
    resolved.issues.join('\n'),
  );

  return resolved;
};
