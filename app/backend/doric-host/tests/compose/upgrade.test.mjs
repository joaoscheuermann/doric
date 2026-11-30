// T4.12 (spec `docs/designs/grpc-processes.md`, "Persisted data", "How an
// operator upgrades", and "Files, phase 4", the Compose test; plan S89): the
// 2.0.0 Compose deployment of `compose.yaml`, fresh (A1–A4) and upgraded from
// a 1.x volume (B1–B9) by the README's own steps with
// `compose.postgres-v1.yaml`.
//
// Run it with `npx nx run doric-host:test-compose`; CI's job
// `compose-upgrade` does. It needs Docker Engine with Compose v2 (it fails,
// not skips, without it), network access for the image builds, port 3000 free
// on the Docker host, and the 1.x commit 4677b54c in the clone (full
// history): the 1.x phase runs 1.x's own `compose.yaml` from a detached
// `git worktree` of it. It takes up to an hour.
//
// Every Compose call uses the project `doric-t412` and an env file of its
// own, with `DORIC_*`, `POSTGRES_*` and `COMPOSE_*` removed from the
// environment, so the operator's `.env` and shell are never read. `after`
// always runs `down -v --rmi local --remove-orphans` with both 2.0 files and
// the `docker` profile (the containers, the volumes `doric-data`,
// `firecracker-*` and `postgres-data`, and the built images of both
// releases), then removes the worktree and the temporary directory.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  encoding: 'utf8',
}).trim();
const host = join(repo, 'app/backend/doric-host');
/** 2.0.0's Compose file. */
const C = join(host, 'compose.yaml');
/** The overlay that brings 1.x's `postgres` back for the upgrade. */
const O = join(host, 'compose.postgres-v1.yaml');
/** T4.12's 1.x rows, loaded with `psql` into 1.x's database. */
const seed = join(host, 'tests/fixtures/postgres-v1/seed-v1.sql');

/** The last 1.x commit (spec, "How an operator upgrades", step 1). */
const v1Commit = '4677b54c';
const project = 'doric-t412';
/** The `docker` service's public listener (`network_mode: host`, `DORIC_PORT` 3000). */
const base = 'http://127.0.0.1:3000';
const getUrl = `${base}/doric.platform.catalog.v1.CatalogService/Get`;

/**
 * `credentialKey` of `tests/helpers/host.ts`: the seed's sealed git
 * credential is under it, and the booted host decrypts it.
 */
const credentialKey = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
/** The seed's storage identity (`persisted-v1.ts`, generation 3). */
const hostId1x = '77777777-7777-4777-8777-777777777777';
/** The seed's Project, named `Doric`. */
const projectId = '11111111-1111-4111-8111-111111111111';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const configuredMessage = 'A 1.x database is configured: copy it first';
const everyRowConverts = 'Every 1.x row converts; nothing was written.';
const copiedEnding = 'Copied every 1.x row; the layout marker is written.';
const migrate = 'app/backend/doric-host/dist/storage-migrate.mjs';
const inspect = 'app/backend/doric-host/dist/storage-inspect.mjs';

/** The environment without anything Compose would interpolate from the shell. */
const scrubbed = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(DORIC_|POSTGRES_|COMPOSE_)/.test(key),
  ),
);

/**
 * Spawns `command args` with the scrubbed environment and `input` on stdin;
 * resolves `{ args, code, signal, stdout, stderr }`, never rejects on exit.
 */
const run = (command, args, { input, timeout = 45 * 60_000 } = {}) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { env: scrubbed, timeout });
    let stdout = '';
    let stderr = '';

    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    child.on('error', (error) => {
      stderr += `\n${String(error)}`;
    });
    child.on('close', (code, signal) =>
      resolve({ args: [command, ...args], code, signal, stdout, stderr }),
    );
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });

let tmp;
let worktree;
let freshEnv;
let v1Env;

/** `docker compose -p doric-t412 --env-file <envFile> -f … <args>`. */
const compose = (files, envFile, args, options) =>
  run(
    'docker',
    [
      'compose',
      '-p',
      project,
      '--env-file',
      envFile,
      ...files.flatMap((file) => ['-f', file]),
      ...args,
    ],
    options,
  );

/** The call and the project's logs, so a CI failure explains itself. */
const explain = async (result, why) => {
  const logs =
    v1Env === undefined
      ? undefined
      : await compose([C, O], v1Env, [
          '--profile',
          'docker',
          'logs',
          '--no-color',
        ]);

  return [
    why,
    `call: ${result.args.join(' ')}`,
    `code: ${String(result.code)}${result.signal ? ` (${result.signal})` : ''}`,
    `stdout:\n${result.stdout}`,
    `stderr:\n${result.stderr}`,
    `project logs:\n${logs === undefined ? '(none)' : logs.stdout + logs.stderr}`,
  ].join('\n');
};

/** Fails with {@link explain} unless `ok`. */
const expect = async (result, ok, why) => {
  if (!ok) assert.fail(await explain(result, why));
};

const expectCode = (result, code) =>
  expect(result, result.code === code, `expected exit ${code}`);

const linesOf = (text) => text.split('\n').filter((line) => line.trim() !== '');

/** Polls catalog `Get` every 2 s until it answers 200, for at most 300 s. */
const catalog = async () => {
  const deadline = Date.now() + 300_000;
  let last = '';

  for (;;) {
    try {
      const response = await fetch(getUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'connect-protocol-version': '1',
        },
        body: '{}',
        signal: AbortSignal.timeout(10_000),
      });
      const text = await response.text();

      if (response.status === 200) return JSON.parse(text);
      last = `${response.status} ${text}`;
    } catch (error) {
      last = String(error);
    }
    if (Date.now() > deadline) {
      assert.fail(
        await explain(
          { args: ['POST', getUrl], code: null, stdout: '', stderr: last },
          'catalog Get did not answer 200 within 300 s',
        ),
      );
    }
    await sleep(2_000);
  }
};

/** `catalogSnapshot.storage`'s identity fields of a `Get` answer. */
const identityOf = (answer) => ({
  hostId: answer?.catalogSnapshot?.storage?.hostId,
  storageGeneration: answer?.catalogSnapshot?.storage?.storageGeneration,
});

/** Fails with the `Get` answer and the project's logs unless `ok`. */
const expectAnswer = (answer, ok, why) =>
  expect(
    {
      args: ['POST', getUrl],
      code: 200,
      stdout: JSON.stringify(answer),
      stderr: '',
    },
    ok,
    why,
  );

describe('T4.12: the 2.0.0 Compose deployment, fresh and upgraded from 1.x', () => {
  before(async () => {
    const version = await run('docker', ['compose', 'version'], {
      timeout: 60_000,
    });

    if (version.code !== 0) {
      throw new Error(
        `T4.12 needs Docker Compose v2: docker compose version failed\n${version.stderr}`,
      );
    }

    tmp = mkdtempSync(join(tmpdir(), 'doric-t412-'));
    freshEnv = join(tmp, 'fresh.env');
    v1Env = join(tmp, 'v1.env');

    const fresh = [
      `DORIC_CREDENTIAL_KEY=${credentialKey}`,
      'DORIC_SANDBOX_DOCKER_SOCKET=false',
    ];

    writeFileSync(freshEnv, `${fresh.join('\n')}\n`);
    writeFileSync(
      v1Env,
      `${[
        ...fresh,
        'DORIC_POSTGRES_USER=doric',
        'DORIC_POSTGRES_PASSWORD=t412password',
        'DORIC_POSTGRES_DB=doric',
        // 1.x publishes this port; a local PostgreSQL on 5432 cannot collide.
        'DORIC_POSTGRES_PORT=55432',
      ].join('\n')}\n`,
    );
    execFileSync('git', [
      '-C',
      repo,
      'worktree',
      'add',
      '--detach',
      join(tmp, 'v1'),
      v1Commit,
    ]);
    worktree = join(tmp, 'v1');
  });

  after(async () => {
    const failures = [];
    const step = async (name, action) => {
      try {
        await action();
      } catch (error) {
        failures.push(`${name}: ${String(error)}`);
      }
    };

    if (v1Env !== undefined) {
      await step('down', async () => {
        const down = await compose([C, O], v1Env, [
          '--profile',
          'docker',
          'down',
          '-v',
          '--rmi',
          'local',
          '--remove-orphans',
        ]);

        if (down.code !== 0) throw new Error(down.stderr);
      });
    }
    if (worktree !== undefined) {
      await step('worktree', async () =>
        execFileSync('git', [
          '-C',
          repo,
          'worktree',
          'remove',
          '--force',
          worktree,
        ]),
      );
    }
    if (tmp !== undefined) {
      await step('tmp', async () =>
        rmSync(tmp, { recursive: true, force: true }),
      );
    }
    if (failures.length > 0) {
      throw new Error(`T4.12 cleanup failed:\n${failures.join('\n')}`);
    }
  });

  test('A: a fresh 2.0.0 deployment starts with a new identity of generation 1', async () => {
    // A1
    await expectCode(
      await compose([C], freshEnv, ['--profile', 'docker', 'build']),
      0,
    );
    // A2
    await expectCode(
      await compose([C], freshEnv, ['--profile', 'docker', 'up', '-d']),
      0,
    );

    // A3
    const fresh = await catalog();
    const { hostId, storageGeneration } = identityOf(fresh);

    await expectAnswer(
      fresh,
      uuid.test(String(hostId)) && storageGeneration === 1,
      'a new hostId (a UUID) with storageGeneration 1',
    );

    // A4
    await expectCode(
      await compose([C], freshEnv, ['--profile', 'docker', 'down', '-v']),
      0,
    );
  });

  test("B: a 1.x volume is checked, copied and served by the README's steps", async () => {
    const V1 = join(worktree, 'app/backend/doric-host/compose.yaml');

    // B1: 1.x's own `prisma migrate deploy` starts 1.x's `postgres` on
    // `doric-t412_postgres-data`.
    await expectCode(await compose([V1], v1Env, ['build', 'migrate']), 0);
    await expectCode(await compose([V1], v1Env, ['run', '--rm', 'migrate']), 0);

    // B2
    await expectCode(
      await compose(
        [V1],
        v1Env,
        [
          'exec',
          '-T',
          'postgres',
          'psql',
          '-v',
          'ON_ERROR_STOP=1',
          '-U',
          'doric',
          '-d',
          'doric',
        ],
        { input: readFileSync(seed) },
      ),
      0,
    );

    // B3: without `-v`, so `postgres-data` stays.
    await expectCode(await compose([V1], v1Env, ['down']), 0);

    // B4: 2.0's image replaces 1.x's `doric-t412-migrate`; a 1.x `.env`
    // without the overlay reaches `init`, which refuses the empty store.
    await expectCode(await compose([C], v1Env, ['build', 'migrate']), 0);

    const refused = await compose([C], v1Env, ['run', '--rm', 'migrate']);

    await expectCode(refused, 2);
    await expect(
      refused,
      refused.stderr.includes(configuredMessage),
      `stderr holds ${JSON.stringify(configuredMessage)}`,
    );

    // B5 (step 2)
    const checked = await compose([C, O], v1Env, [
      'run',
      '--rm',
      'migrate',
      'node',
      migrate,
      'check-source',
    ]);

    await expectCode(checked, 0);
    await expect(
      checked,
      linesOf(checked.stdout).some((line) =>
        line.startsWith('runtime.project/v1: '),
      ),
      'stdout has a runtime.project/v1 count',
    );
    await expect(
      checked,
      linesOf(checked.stdout).includes(everyRowConverts),
      `stdout holds ${JSON.stringify(everyRowConverts)}`,
    );

    // B6 (step 3)
    const copied = await compose([C, O], v1Env, [
      'run',
      '--rm',
      'migrate',
      'node',
      migrate,
      'copy',
    ]);

    await expectCode(copied, 0);
    await expect(
      copied,
      linesOf(copied.stdout).at(-1) === copiedEnding,
      `stdout ends with ${JSON.stringify(copiedEnding)}`,
    );

    // B7 (step 4)
    await expectCode(await compose([C, O], v1Env, ['stop', 'postgres']), 0);
    await expectCode(
      await compose([C], v1Env, ['--profile', 'docker', 'up', '-d']),
      0,
    );
    const upgraded = await catalog();
    const identity = identityOf(upgraded);

    await expectAnswer(
      upgraded,
      identity.hostId === hostId1x && identity.storageGeneration === 3,
      `the 1.x identity ${hostId1x} with storageGeneration 3`,
    );

    // B8 (step 5), beside the running host.
    await expectCode(
      await compose([C], v1Env, [
        'run',
        '--rm',
        'migrate',
        'node',
        inspect,
        'check',
      ]),
      0,
    );

    // B9
    const got = await compose([C], v1Env, [
      'run',
      '--rm',
      'migrate',
      'node',
      inspect,
      'get',
      'runtime.project/v1',
      projectId,
    ]);

    await expectCode(got, 0);

    const lines = linesOf(got.stdout);

    await expect(got, lines.length === 1, 'get prints one line');

    let document;

    try {
      document = JSON.parse(lines[0]);
    } catch {
      document = undefined;
    }
    await expect(
      got,
      document?.id === projectId && document?.value?.name === 'Doric',
      `the Project ${projectId} named Doric`,
    );
  });
});
