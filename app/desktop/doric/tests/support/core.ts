// The real bundles as the host would distribute them: their built dist files
// (desktop and client parts, contracts, schemas), plus the real postgres
// foundation that satisfies the core's backends.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import type { DistributionBundle, DistributionCatalog } from 'bundle/runtime';

import { type FixtureBundle, fixtureDistribution } from './distribution';

export const CORE_DIST = resolve('bundles/foundation/core/dist');
export const LAYOUT_DIST = resolve('bundles/desktop/layout/dist');
export const RESOURCES_DIST = resolve('bundles/features/resources/dist');
export const GIT_DIST = resolve('bundles/features/git/dist');
export const FILES_DIST = resolve('bundles/features/files/dist');
export const CHAT_DIST = resolve('bundles/desktop/chat/dist');
export const USAGE_DIST = resolve('bundles/features/usage/dist');
/** The real runtime bundle: only its manifest, descriptor and schemas are read. */
export const RUNTIME_DIST = resolve('bundles/runtime/runtime/dist');
/** The real comments bundle: only its manifest, descriptor, schemas and contracts module. */
export const COMMENTS_DIST = resolve('bundles/features/comments/dist');
/** The real settings bundle: the settings window and the execution picker. */
export const SETTINGS_DIST = resolve('bundles/desktop/settings/dist');
/**
 * The real workspace bundle (bundle isolation 4(c)): the navigation and the
 * `workspace.*` contracts `files`, `git` and the chat read.
 */
export const WORKSPACE_DIST = resolve('bundles/desktop/workspace/dist');
/** The real account bundle (bundle isolation 4(b)): the account menu. */
export const ACCOUNT_DIST = resolve('bundles/desktop/account/dist');
/**
 * The real registrants of `chat.views/v1` tool and input drawings besides
 * `files` (bundle isolation 5(b)): the terminal, threads and default bundles,
 * added by `workspaceDistribution({ drawings: true })`.
 */
export const TERMINAL_DIST = resolve('bundles/features/terminal/dist');
export const THREADS_DIST = resolve('bundles/features/threads/dist');
export const DEFAULT_DIST = resolve('bundles/runtime/default/dist');
/** The real host-config bundle: only its manifest, descriptor and schemas. */
const HOST_CONFIG_DIST = resolve('bundles/foundation/host-config/dist');
/** The real foundation bundle: its manifest names the backends it serves. */
export const POSTGRES_DIST = resolve('bundles/foundation/postgres/dist');

/**
 * The host-only foundation that satisfies the core's backends: the `.backend/v1`
 * contracts the real `postgres` bundle provides, in the manifest's order, cut
 * to the synthetic descriptors' shape (no host part; the host answers the
 * calls).
 */
export const postgresFoundation = async (): Promise<FixtureBundle> => {
  const manifest = JSON.parse(
    await readFile(join(POSTGRES_DIST, 'manifest.json'), 'utf8'),
  ) as { readonly id: string; readonly provides: readonly string[] };

  return {
    id: manifest.id,
    phase: 'foundation',
    provides: manifest.provides
      .map((entry) => entry.slice(0, entry.indexOf('@')))
      .filter((id) => id.endsWith('.backend/v1'))
      .map((id) => ({ id, environment: 'host' as const, local: true })),
  };
};

export interface BuiltBundle {
  readonly bundle: DistributionBundle;
  readonly artifacts: Map<string, Buffer>;
  readonly phase: 'foundation' | 'core' | 'others';
}

interface DescriptorEntry {
  readonly id: string;
  readonly version: string;
  readonly environment: string;
  readonly cardinality: 'one' | 'many';
  readonly schema: string;
}

const contractsOf = (bundle: DistributionBundle): readonly DescriptorEntry[] =>
  (
    bundle.descriptor as unknown as {
      readonly contracts: readonly DescriptorEntry[];
    }
  ).contracts;

/** A bundle's built `dist` directory, every file served by its hash. */
export const builtBundle = async (
  dist: string,
  phase: BuiltBundle['phase'] = 'others',
): Promise<BuiltBundle> => {
  // The host's Node entry has top-level await: loaded with import().
  const { distributionFiles, distributionParts } = await import('bundle');
  const files = await distributionFiles(dist);
  const artifacts = new Map<string, Buffer>();

  for (const file of files) {
    artifacts.set(file.sha256, await readFile(join(dist, file.path)));
  }

  const manifest = JSON.parse(
    await readFile(join(dist, 'manifest.json'), 'utf8'),
  );
  const descriptor = JSON.parse(
    await readFile(join(dist, 'contracts.json'), 'utf8'),
  );

  return {
    bundle: {
      id: manifest.id,
      version: manifest.version,
      state: 'active',
      reasons: [],
      manifest,
      descriptor,
      files,
      parts: distributionParts(files),
    },
    artifacts,
    phase,
  };
};

/** The real core bundle. */
export const coreBundle = async (): Promise<BuiltBundle> =>
  builtBundle(CORE_DIST, 'core');

/**
 * A host-only provider of `contracts`, cut from a built bundle: its real
 * versions, schemas, `desktopScope` and contracts part (other bundles import
 * `<id>/contracts`), no host part and no requirements of its own (the host
 * answers the calls; the desktop only routes them). A named client contract
 * (`runtime.records/v1`) is kept too, with the bundle's client part, which
 * provides it in each window over the host contracts kept beside it.
 */
export const hostOnlyBundle = async (
  dist: string,
  contracts: readonly string[],
): Promise<BuiltBundle> => {
  const real = await builtBundle(dist);
  const wanted = new Set(contracts);
  const entries = contractsOf(real.bundle).filter((entry) =>
    wanted.has(entry.id),
  );
  const manifest = {
    ...real.bundle.manifest,
    provides: entries.map((entry) => `${entry.id}@${entry.version}`),
    requires: [],
    desktopScope: Object.fromEntries(
      Object.entries(real.bundle.manifest?.desktopScope ?? {}).filter(([id]) =>
        wanted.has(id),
      ),
    ),
  };
  const descriptor = {
    ...(real.bundle.descriptor as unknown as Record<string, unknown>),
    contracts: entries,
  };
  const content = new Map<string, Buffer>([
    ['manifest.json', Buffer.from(JSON.stringify(manifest))],
    ['contracts.json', Buffer.from(JSON.stringify(descriptor))],
  ]);

  // The build writes no schema document for a contract the host part serves
  // beyond its recording: copy one only where the build wrote it. Such a
  // contract is described by `descriptors.binpb`, the index `doric:connect`
  // routes by, which is kept whole.
  const built = new Set(real.bundle.files.map((file) => file.path));

  if (built.has('descriptors.binpb')) {
    content.set(
      'descriptors.binpb',
      await readFile(join(dist, 'descriptors.binpb')),
    );
  }

  for (const entry of entries) {
    if (built.has(entry.schema)) {
      content.set(entry.schema, await readFile(join(dist, entry.schema)));
    }
  }

  const client = entries.some((entry) => entry.environment === 'client');

  for (const file of real.bundle.files) {
    if (
      file.path.startsWith('contracts/') ||
      (client && file.path.startsWith('client/'))
    ) {
      content.set(file.path, await readFile(join(dist, file.path)));
    }
  }

  const artifacts = new Map<string, Buffer>();
  const files = [...content]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([path, bytes]) => {
      const sha256 = createHash('sha256').update(bytes).digest('hex');

      artifacts.set(sha256, bytes);

      return { path, sha256, size: bytes.byteLength };
    });

  return {
    bundle: {
      ...real.bundle,
      manifest: manifest as DistributionBundle['manifest'],
      descriptor: descriptor as unknown as DistributionBundle['descriptor'],
      files,
      parts: {
        ...(real.bundle.parts.contracts === undefined
          ? {}
          : { contracts: real.bundle.parts.contracts }),
        ...(!client || real.bundle.parts.client === undefined
          ? {}
          : { client: real.bundle.parts.client }),
      },
    },
    artifacts,
    phase: 'others',
  };
};

/** The host contracts a bundle's descriptor provides, as the host lists them. */
const hostContractsOf = (
  bundle: DistributionBundle,
): DistributionCatalog['host']['contracts'] =>
  contractsOf(bundle)
    .filter((contract) => contract.environment === 'host')
    .map((contract) => ({
      id: contract.id,
      environment: 'host' as const,
      cardinality: contract.cardinality,
      providers: [
        {
          bundleId: bundle.id,
          version: contract.version,
          bundleVersion: bundle.version,
        },
      ],
    }));

/**
 * A distribution of built bundles (activated in the order given), the
 * foundation and fixture bundles; the artifacts serve every file by hash.
 */
const builtDistribution = async (input: {
  readonly built: readonly BuiltBundle[];
  readonly bundles?: readonly FixtureBundle[];
  readonly core?: string;
  readonly generation?: number;
  readonly hostBoot?: string;
}): Promise<{
  readonly catalog: DistributionCatalog;
  readonly artifacts: ReadonlyMap<string, Buffer>;
}> => {
  const fixture = fixtureDistribution({
    core: input.core ?? 'core',
    bundles: [await postgresFoundation(), ...(input.bundles ?? [])],
    ...(input.generation === undefined ? {} : { generation: input.generation }),
    ...(input.hostBoot === undefined ? {} : { hostBoot: input.hostBoot }),
  });
  const built = input.built.map((entry) => entry.bundle);
  const bundles = [...built, ...fixture.catalog.bundles];
  const enabled = bundles.map((bundle) => bundle.id);
  const composition = { core: input.core ?? 'core', enabled, providers: {} };
  const artifacts = new Map<string, Buffer>();

  for (const entry of input.built) {
    for (const [hash, bytes] of entry.artifacts) {
      artifacts.set(hash, bytes);
    }
  }

  for (const [hash, content] of fixture.artifacts) {
    artifacts.set(hash, Buffer.from(content));
  }

  return {
    catalog: {
      ...fixture.catalog,
      composition,
      host: {
        ...fixture.catalog.host,
        composition,
        bundles: [
          ...input.built.map(({ bundle, phase }) => ({
            id: bundle.id,
            version: bundle.version,
            state: 'active' as const,
            phase,
            ...(bundle.manifest === undefined
              ? {}
              : { manifest: bundle.manifest }),
            reasons: [],
          })),
          ...fixture.catalog.host.bundles,
        ],
        order: enabled,
        // What a real host publishes: the built bundles' own host contracts
        // too (`hooks/v1`, `log/v1`, `settings/v1` are also desktopMain ones).
        contracts: [
          ...built.flatMap(hostContractsOf),
          ...fixture.catalog.host.contracts,
        ],
      },
      bundles,
    },
    artifacts,
  };
};

/**
 * A distribution of the real core, the foundation and fixture bundles; the
 * artifacts serve every file by hash.
 */
export const coreDistribution = async (
  input: {
    readonly bundles?: readonly FixtureBundle[];
    readonly core?: string;
    readonly generation?: number;
    readonly hostBoot?: string;
  } = {},
): Promise<{
  readonly catalog: DistributionCatalog;
  readonly artifacts: ReadonlyMap<string, Buffer>;
}> => {
  const withCore = (input.core ?? 'core') === 'core';

  return await builtDistribution({
    ...input,
    built: withCore ? [await coreBundle()] : [],
  });
};

/** The bundles whose host contracts the e2e host answers itself. */
const HOST_ONLY_DISTS = [RUNTIME_DIST, COMMENTS_DIST, HOST_CONFIG_DIST];

/**
 * The contracts each host-only cut keeps whether or not a real bundle
 * requires them: the runtime's records mirror (`runtime.records/v1`, which
 * the layout takes as optional) with the host contracts its client part
 * reads.
 */
const HOST_ONLY_KEPT: Readonly<Record<string, readonly string[]>> = {
  [RUNTIME_DIST]: ['runtime.records/v1', 'runtime/v2', 'runtime.threads/v1'],
};

/**
 * The workspace distribution: the real core, layout, resources, git, files,
 * chat, usage, settings, workspace and account, the postgres foundation, and host-only cuts of the runtime,
 * comments and host-config bundles that provide the host contracts those
 * bundles `require` and none of them provides (`runtime/v2`,
 * `runtime.threads/v1`, `runtime.records/v1` with the runtime's client part,
 * `runtime.lease/v1`, `runtime.workspace/v1`,
 * `runtime.attachments/v1`, `runtime.usage/v1`, `comments/v1`,
 * `host-config/v1`) with their real versions and schemas.
 * The host answers those calls, and the real bundles' own host contracts
 * (`git.commands/v1`, `files/v1`, `usage/v1`; see the e2e `workspace-host`),
 * and the core's that the settings bundle calls (`models/v1`, `secrets/v1`,
 * `tools/v1`). `bundles` adds fixture bundles after them.
 *
 * With `drawings`, the real terminal, threads and default bundles come too
 * (bundle isolation 5(b), AC5.4): with `files` they are every bundle that
 * draws a tool call or an input in the transcript. Their host contracts
 * (`terminal/v1` among them) are the e2e host's to answer, and the host-only
 * cuts gain what they require that no real bundle provides.
 */
export const workspaceDistribution = async (
  input: {
    readonly bundles?: readonly FixtureBundle[];
    readonly drawings?: boolean;
  } = {},
): Promise<{
  readonly catalog: DistributionCatalog;
  readonly artifacts: ReadonlyMap<string, Buffer>;
}> => {
  const real = [
    await coreBundle(),
    await builtBundle(LAYOUT_DIST),
    await builtBundle(RESOURCES_DIST),
    await builtBundle(FILES_DIST),
    await builtBundle(GIT_DIST),
    await builtBundle(CHAT_DIST),
    await builtBundle(USAGE_DIST),
    await builtBundle(SETTINGS_DIST),
    await builtBundle(WORKSPACE_DIST),
    await builtBundle(ACCOUNT_DIST),
    ...(input.drawings === true
      ? [
          await builtBundle(TERMINAL_DIST),
          await builtBundle(THREADS_DIST),
          await builtBundle(DEFAULT_DIST),
        ]
      : []),
  ];
  const provided = new Set(
    real.flatMap(({ bundle }) => contractsOf(bundle).map((entry) => entry.id)),
  );
  const missing = new Set(
    real
      .flatMap(({ bundle }) => {
        const manifest = bundle.manifest;
        if (manifest === undefined) return [];
        return manifest.manifestVersion === 1
          ? manifest.requires
          : [...manifest.host.requires, ...manifest.client.requires];
      })
      .map((entry) => entry.slice(0, entry.indexOf('@')))
      .filter((id) => !provided.has(id) && !id.endsWith('.backend/v1')),
  );
  const hostOnly: BuiltBundle[] = [];

  for (const dist of HOST_ONLY_DISTS) {
    const kept = new Set(HOST_ONLY_KEPT[dist] ?? []);
    const ids = contractsOf((await builtBundle(dist)).bundle)
      .filter(
        (entry) =>
          kept.has(entry.id) ||
          (entry.environment === 'host' && missing.has(entry.id)),
      )
      .map((entry) => entry.id);

    if (ids.length > 0) {
      hostOnly.push(await hostOnlyBundle(dist, ids));
    }
  }

  return await builtDistribution({
    built: [...real, ...hostOnly],
    bundles: [...(input.bundles ?? [])],
  });
};
