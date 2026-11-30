import assert from 'node:assert/strict';
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

/**
 * 32 zero bytes, base64. A fixed test key, never a deployed one. Here rather
 * than in `platform.ts`, which imports the host's `src`: the e2e compiles
 * this helper without it.
 */
export const credentialKey = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

/*
 * The compiled host as an operator runs it: `node app/backend/doric-host/dist/src/index.js`
 * in its own process, configured only through its environment. Build doric
 * first. The cases read its JSON log file (`DORIC_LOG_FILE`), its exit code
 * and its HTTP surface, never its internals.
 */

const entrypoint = 'app/backend/doric-host/dist/src/index.js';
/** The store's `init`, built beside the host (`build-storage-scripts`). */
const migrate = 'app/backend/doric-host/dist/storage-migrate.mjs';

/** One record of the host's JSON log file. */
export interface LogLine {
  readonly level: number;
  readonly msg?: string;
  readonly component?: string;
  readonly stage?: string;
  readonly [field: string]: unknown;
}

export interface HostProcess {
  readonly url: string;
  readonly child: ChildProcess;
  /** Resolves with the exit code (or the signal name) once the host exits. */
  readonly exited: Promise<number | string>;
  /** Every record the host wrote to its log file so far. */
  lines(): Promise<readonly LogLine[]>;
  /** The raw log file and console output, for secret scans. */
  output(): Promise<string>;
  request(path: string, method?: string, body?: unknown): Promise<Response>;
  /** Sends SIGTERM and waits for the exit. */
  stop(): Promise<number | string>;
  /** Kills a host still running and removes its log directory. */
  close(): Promise<void>;
}

/** A free TCP port on 127.0.0.1. */
export const freePort = async (): Promise<number> => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
};

/** The environment without the test's own `DORIC_*` settings. */
const withoutDoric = (): Record<string, string | undefined> =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('DORIC_')),
  );

/**
 * Runs `node storage-migrate.mjs init` on the store at `path`, as the
 * `migrate` service does before a start: a store without the layout marker
 * gets the marker and a new identity, one with it is left alone. Rejects
 * when `init` exits other than 0, with its output.
 */
export const initStore = async (path: string): Promise<void> => {
  try {
    await promisify(execFile)(process.execPath, [migrate, 'init'], {
      env: { ...withoutDoric(), DORIC_STORAGE_PATH: path },
    });
  } catch (error) {
    const { stderr, code } = error as { stderr?: string; code?: unknown };
    assert.fail(`init exited ${String(code)}: ${stderr ?? String(error)}`);
  }
};

/**
 * A new store in a temporary directory, initialised (`initStore`);
 * `close()` removes the directory.
 */
export const freshStore = async (): Promise<{
  readonly path: string;
  close(): Promise<void>;
}> => {
  const path = await mkdtemp(join(tmpdir(), 'doric-host-store-'));

  try {
    await initStore(path);
  } catch (error) {
    await rm(path, { recursive: true, force: true });
    throw error;
  }

  return {
    path,
    close: () => rm(path, { recursive: true, force: true }),
  };
};

/**
 * Starts the compiled host. Its store is `environment.DORIC_STORAGE_PATH`,
 * else a new directory that also holds its log file; `init` runs on it
 * first (`initStore`) unless `init` is `false`. It resolves once the host
 * logged `Doric listening`, or once it exited (a refused boot), whichever
 * comes first.
 */
export const startHostProcess = async (
  environment: Readonly<Record<string, string | undefined>>,
  options: { readonly timeoutMs?: number; readonly init?: boolean } = {},
): Promise<HostProcess> => {
  const directory = await mkdtemp(
    join('app/backend/doric-host/dist-tests', 'host-'),
  );
  const storagePath = environment.DORIC_STORAGE_PATH ?? directory;
  if (options.init !== false) await initStore(storagePath);
  const logFile = join(directory, 'doric.log');
  const port = await freePort();
  const console: string[] = [];
  const child = spawn(process.execPath, [entrypoint], {
    env: {
      // The test's own DORIC_* settings never reach the host by accident.
      ...withoutDoric(),
      DORIC_HOST: '127.0.0.1',
      DORIC_PORT: String(port),
      DORIC_LOG_FILE: logFile,
      DORIC_CREDENTIAL_KEY: credentialKey,
      DORIC_STORAGE_PATH: storagePath,
      ...environment,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk: Buffer) => console.push(chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => console.push(chunk.toString()));
  const exited = new Promise<number | string>((resolve) => {
    child.once('exit', (code, signal) => resolve(code ?? signal ?? 'unknown'));
  });
  const lines = async (): Promise<readonly LogLine[]> => {
    const text = await readFile(logFile, 'utf8').catch(() => '');
    return text
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as LogLine);
  };
  const url = `http://127.0.0.1:${String(port)}`;
  let done = false;
  void exited.then(() => {
    done = true;
  });
  const deadline = Date.now() + (options.timeoutMs ?? 60_000);
  for (;;) {
    if (done) break;
    if ((await lines()).some(({ msg }) => msg === 'Doric listening')) break;
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      await exited;
      assert.fail(
        `The host never listened:\n${console.join('')}\n${JSON.stringify(await lines())}`,
      );
    }
    await delay(100);
  }

  return {
    url,
    child,
    exited,
    lines,
    output: async () =>
      `${await readFile(logFile, 'utf8').catch(() => '')}\n${console.join('')}`,
    request: (path, method = 'GET', body) =>
      fetch(`${url}${path}`, {
        method,
        signal: AbortSignal.timeout(30_000),
        ...(body === undefined
          ? {}
          : {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }),
      }),
    stop: async () => {
      if (!done) child.kill('SIGTERM');
      return exited;
    },
    close: async () => {
      if (!done) child.kill('SIGKILL');
      await exited;
      await rm(directory, { recursive: true, force: true });
    },
  };
};
