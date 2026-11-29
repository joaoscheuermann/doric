// RK22's round trips per storage call (spec `docs/designs/grpc-processes.md`,
// "Risks", RK22; "Phase 4's slices", "RK22's baseline" and "The harness of
// RK22"; AC4.12): the p50 and p99 of a Thread event append by `runtime`, an
// event append by `comments`, a document put with a unique index and a
// 100-document query, through the host as it boots. Not a test:
// `tsconfig.spec.json` compiles it into `dist-tests` and
// `nx run doric-host:bench-rk22` runs it with node, never in CI. It only
// reports; it exits 1 only when something throws.
//
// At S83's HEAD it measures today's path, `storage/v1` through `core` to
// `postgres`: it creates an empty, migrated PostgreSQL database on the
// server of `DORIC_DATABASE_URL` (else `DORIC_TEST_DATABASE_URL`), copies
// `app/backend/doric-host/dist/bundles` to a temporary directory, stages the
// fixture bundle `rk22-bench` beside them
// (`app/backend/doric-host/tests/fixtures/bundles/rk22-bench/`: its
// descriptors built here from its `.proto` files with `buf`, its compiled
// host part run in place), boots the shipped composition with `rk22-bench`
// added to `enabled` with `startHostPlatform`, and calls
// `rk22-bench/v1.Run` through the public listener: per operation 100 calls
// to warm up, then 1,000 measured calls one at a time, each timed inside
// the fixture's process. It prints one JSON line per operation, after an
// environment line. S84 points it at the new store; S90 adds RK4's (f) and
// RK19's slowest health answers.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { availableParallelism, cpus, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { create, type DescFile, fromBinary, toBinary } from '@bufbuild/protobuf';
import { FileDescriptorSetSchema } from '@bufbuild/protobuf/wkt';
import { readComposition } from 'bundle';
import { file_doric_platform_v1_options } from 'bundle/contracts/gen/doric/platform/v1/options_pb.js';
import pino from 'pino';

import {
  hostComposition,
  hostReady,
  startHostPlatform,
} from '../../src/lib/bundles/boot.js';
import { callApi } from '../helpers/api.js';
import { databaseFixture } from '../helpers/persistence-fixture.js';
import { childProcesses } from '../helpers/processes.js';

/** The repository's root, from `dist-tests/tests/bench`. */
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

/** The staged bundles of `doric-host:build`. */
const builtBundles = join(hostRoot, 'dist/bundles');

/** The composition the host ships. */
const shippedComposition = join(hostRoot, 'composition.json');

/** The fixture's committed files and its compiled host part. */
const fixtureSource = join(hostRoot, 'tests/fixtures/bundles/rk22-bench');
const fixtureMain = join(
  hostRoot,
  'dist-tests/tests/fixtures/bundles/rk22-bench/host/main.js',
);

const fixtureId = 'rk22-bench';

/** The store this commit measures; S84 changes it. */
const store = 'postgres';

const operations = ['append', 'event', 'put', 'query'] as const;

/** What each operation stands for in RK22. */
const paths: Readonly<Record<(typeof operations)[number], string>> = {
  append: 'a Thread event append by runtime',
  event: 'an event append by comments',
  put: 'a document put with a unique index',
  query: 'a 100-document query',
};

const warmupCalls = 100;
const measuredCalls = 1_000;

/** The procedure of `rk22-bench/v1.Run` on the public listener. */
const runProcedure = 'doric.rk22_bench.v1.Rk22BenchService/Run';

const print = (line: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(line)}\n`);
};

const round = (value: number): number => Math.round(value * 1_000) / 1_000;

/** The nearest-rank percentile `q` of ascending `sorted`. */
const percentile = (sorted: readonly number[], q: number): number =>
  sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] ?? Number.NaN;

/** Latencies of one measurement, in milliseconds. */
const latencyOf = (samples: readonly number[]) => {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((total, value) => total + value, 0);

  return {
    calls: sorted.length,
    p50Ms: round(percentile(sorted, 0.5)),
    p99Ms: round(percentile(sorted, 0.99)),
    meanMs: round(sum / sorted.length),
    maxMs: round(sorted.at(-1) ?? Number.NaN),
  };
};

/** `files` and every file they import, transitively, each once, imports first. */
const closure = (files: readonly DescFile[]): DescFile[] => {
  const seen = new Set<string>();
  const ordered: DescFile[] = [];
  const visit = (file: DescFile): void => {
    if (seen.has(file.proto.name)) return;

    seen.add(file.proto.name);
    file.dependencies.forEach(visit);
    ordered.push(file);
  };

  files.forEach(visit);

  return ordered;
};

/**
 * The fixture's `descriptors.binpb`: its own `.proto` files built by `buf`,
 * without imports or source info, after the files they import as the
 * generated code of `bundle` holds them, so the catalog index finds them
 * equal to every other bundle's copy.
 */
const fixtureDescriptors = (): Uint8Array => {
  // Relative to the repository's root, as `buf` wants a module's path.
  const proto = 'app/backend/doric-host/tests/fixtures/bundles/rk22-bench/proto';
  const config = JSON.stringify({
    version: 'v2',
    modules: [{ path: proto }, { path: 'packages/bundle/proto' }],
  });
  const own = fromBinary(
    FileDescriptorSetSchema,
    execFileSync(
      'npx',
      [
        'buf',
        'build',
        '.',
        '--config',
        config,
        '--path',
        join(proto, 'doric/rk22_bench'),
        '--exclude-imports',
        '--exclude-source-info',
        '-o',
        '-#format=binpb',
      ],
      { cwd: repositoryRoot, maxBuffer: 16 * 1024 * 1024 },
    ),
  );

  return toBinary(
    FileDescriptorSetSchema,
    create(FileDescriptorSetSchema, {
      file: [
        ...closure([file_doric_platform_v1_options]).map((file) => file.proto),
        ...own.file,
      ],
    }),
  );
};

/** Stages `rk22-bench` in `bundles`: its files, its descriptors and its command. */
const stageFixture = async (bundles: string): Promise<void> => {
  const staged = join(bundles, fixtureId);
  const manifest = JSON.parse(
    await readFile(join(fixtureSource, 'manifest.json'), 'utf8'),
  ) as { readonly version: string };
  const host = (id: string, kind: string) => ({
    id,
    version: '1.0.0',
    kind,
    environment: 'host',
    cardinality: 'one',
    local: false,
    schema: `schemas/${id}.json`,
  });

  await mkdir(join(staged, 'host'), { recursive: true });
  for (const file of ['manifest.json', 'package.json']) {
    await cp(join(fixtureSource, file), join(staged, file));
  }
  await writeFile(join(staged, 'descriptors.binpb'), fixtureDescriptors());
  // As `buildBundle` writes a host part's provides: no JSON Schema document.
  await writeFile(
    join(staged, 'contracts.json'),
    `${JSON.stringify(
      {
        descriptorVersion: 1,
        bundle: { id: fixtureId, version: manifest.version },
        contracts: [
          host('rk22-bench/v1', 'service'),
          host('rk22-bench.appended/v1', 'event'),
          host('rk22-bench.item/v1', 'storage-type'),
        ],
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    join(staged, 'host', 'command.json'),
    JSON.stringify([
      process.execPath,
      fixtureMain,
      join(staged, 'descriptors.binpb'),
    ]),
  );
};

const main = async (): Promise<void> => {
  const server =
    process.env.DORIC_DATABASE_URL ?? process.env.DORIC_TEST_DATABASE_URL;

  if (server === undefined) {
    throw new Error(
      'Set DORIC_DATABASE_URL (or DORIC_TEST_DATABASE_URL) to a PostgreSQL server: RK22 creates a fresh database on it.',
    );
  }

  for (const path of [builtBundles, fixtureMain]) {
    if (!existsSync(path)) {
      throw new Error(
        `${path} is missing: run npx nx run doric-host:bench-rk22, which builds it.`,
      );
    }
  }

  const database = await databaseFixture(server);
  const directory = await mkdtemp(join(tmpdir(), 'doric-rk22-'));

  try {
    const bundles = join(directory, 'bundles');
    const compositionPath = join(directory, 'composition.json');
    const shipped = await readComposition(shippedComposition);

    await cp(builtBundles, bundles, { recursive: true });
    await stageFixture(bundles);
    // The overrides file only disables bundles, so the copy enables the
    // fixture itself.
    await writeFile(
      compositionPath,
      `${JSON.stringify({ ...shipped, enabled: [...shipped.enabled, fixtureId] }, null, 2)}\n`,
    );

    const env = { ...process.env, DORIC_DATABASE_URL: database.url };
    const { composition, required } = await hostComposition(
      env,
      compositionPath,
    );
    const logger = pino({ level: 'warn' }, pino.destination(2));
    const { platform } = await startHostPlatform({
      bundlesPath: bundles,
      compositionPath,
      composition,
      required,
      publicAddress: '127.0.0.1:0',
      startup: { stage: () => undefined, log: () => undefined },
      logger,
      exit: () => undefined,
      env,
    });

    try {
      await hostReady(platform, logger);
      print({
        measurement: 'rk22.environment',
        store,
        node: process.versions.node,
        cpu: cpus()[0]?.model ?? 'unknown',
        cpus: availableParallelism(),
        memoryGiB: round(totalmem() / 1024 ** 3),
        platform: `${process.platform} ${process.arch}`,
        warmupCalls,
        measuredCalls,
      });

      const baseUrl = `http://127.0.0.1:${String(platform.publicPort)}`;

      for (const operation of operations) {
        await callApi(baseUrl, runProcedure, {
          operation,
          count: warmupCalls,
        });

        const { samplesMs = [] } = await callApi<{
          readonly samplesMs?: readonly number[];
        }>(baseUrl, runProcedure, { operation, count: measuredCalls });

        if (samplesMs.length !== measuredCalls) {
          throw new Error(
            `${operation} answered ${String(samplesMs.length)} samples, not ${String(measuredCalls)}.`,
          );
        }

        print({
          measurement: `rk22.${operation}`,
          store,
          path: paths[operation],
          ...latencyOf(samplesMs),
        });
      }
    } finally {
      await platform.shutdown();
    }

    const left = await childProcesses(process.pid);

    if (left.length > 0) {
      throw new Error(
        `Bundle processes left after the shutdown: ${left.map(({ pid }) => String(pid)).join(', ')}.`,
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
    await database.close();
  }
};

main().then(
  () => {
    process.exitCode = 0;
  },
  (error: unknown) => {
    process.stderr.write(
      `RK22 failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exitCode = 1;
  },
);
