import { ContractError } from 'bundle/contracts';
import { type JsonCommitBatch, type JsonStorage, jsonStorage } from 'storage';
import { openTestEngine, type TestEngine } from 'storage/testing';

import type { DoricConfiguration } from '../../src/contracts/configuration.js';
import type {
  HistoryPatch,
  HistoryReader,
} from '../../src/contracts/executor.js';
import {
  runtimeCodecs,
  runtimeStorageFiles,
} from '../../src/host/store/codecs.js';
import {
  createRuntimeStores,
  type RuntimeStores,
  type ThreadStoreOptions,
} from '../../src/host/store/index.js';

/** One storage under test, with the runtime's types. */
export interface Backend {
  readonly name: string;
  readonly storage: JsonStorage;
  /** A second storage client over the same data (another process). */
  second(): JsonStorage;
  /** Counts of storage calls by method, for the cost assertions. */
  readonly calls: Map<string, number>;
  close(): Promise<void>;
}

/** The items of `batch` a batch limit counts. */
const itemsOf = (batch: JsonCommitBatch): number =>
  (batch.expect?.length ?? 0) +
  (batch.put?.length ?? 0) +
  (batch.delete?.length ?? 0) +
  (batch.dropStreams?.length ?? 0) +
  (batch.truncate === undefined ? 0 : 1) +
  (batch.append ?? []).reduce((sum, { events }) => sum + events.length, 0);

type Method = (...args: unknown[]) => Promise<unknown>;

/** The methods of `JsonStorage`, each delegated to the lazily opened engine. */
const methods = [
  'get',
  'query',
  'read',
  'commit',
  'health',
  'putBlob',
  'getBlob',
  'deleteBlob',
] as const satisfies readonly (keyof JsonStorage)[];

/**
 * A `Backend` on one test SQLite engine, opened lazily on first use, so the
 * call is synchronous. With `maxBatch`, a commit counting more than
 * `maxBatch` items (expect + put + delete + dropStreams + truncate as 1 +
 * events) rejects with `ContractError('limit_exceeded')` and writes nothing.
 */
export const sqliteBackend = (options?: {
  readonly maxBatch?: number;
}): Backend => {
  let opened: Promise<TestEngine> | undefined;
  let closed = false;
  const engine = (): Promise<TestEngine> => {
    if (closed)
      return Promise.reject(
        new ContractError('unavailable', 'The test engine is closed.'),
      );
    opened ??= openTestEngine();
    return opened;
  };
  const maxBatch = options?.maxBatch;

  /** A JSON storage on its own client of the engine, opened on first call. */
  const lazy = (calls?: Map<string, number>): JsonStorage => {
    let opening: Promise<JsonStorage> | undefined;
    const ready = (): Promise<JsonStorage> => {
      opening ??= engine().then(async (open) =>
        jsonStorage(
          await open.storage('runtime', runtimeStorageFiles),
          runtimeCodecs,
        ),
      );
      return opening;
    };

    const delegate =
      (property: (typeof methods)[number]): Method =>
      async (...args: unknown[]) => {
        calls?.set(property, (calls.get(property) ?? 0) + 1);
        if (
          property === 'commit' &&
          maxBatch !== undefined &&
          itemsOf(args[0] as JsonCommitBatch) > maxBatch
        )
          throw new ContractError(
            'limit_exceeded',
            `The batch holds more than ${maxBatch} items.`,
          );
        const storage = (await ready()) as unknown as Record<string, Method>;
        const method = storage[property];
        if (method === undefined) throw new Error(`No method ${property}.`);
        return method.apply(storage, args);
      };

    // A plain object with own methods, so callers may spread or wrap it.
    return Object.fromEntries(
      methods.map((property) => [property, delegate(property)]),
    ) as unknown as JsonStorage;
  };

  const calls = new Map<string, number>();
  return {
    name: 'sqlite',
    storage: lazy(calls),
    second: () => lazy(),
    calls,
    async close() {
      closed = true;
      const open = opened;
      opened = undefined;
      if (open !== undefined) await (await open).close();
    },
  };
};

/** The backends every store case runs on: the `sqlite` engine. */
export const backends: readonly {
  readonly name: string;
  readonly open: () => Promise<Backend>;
  readonly skip: string | false;
}[] = [{ name: 'sqlite', open: async () => sqliteBackend(), skip: false }];

/**
 * A scripted executor history, standing in for Direct's: `messages` is the
 * provider history and `meta.checkpoints` the length each turn began at.
 * Its checkpoint and rewind follow the former store's rules (an existing
 * boundary wins; a rewind slices the messages and forgets removed turns).
 */
export const testFormat = 'test.history/v1';

interface Meta {
  readonly checkpoints: Readonly<Record<string, number>>;
}

export const testExecutor = {
  async checkpoint(input: {
    readonly history: HistoryReader;
    readonly promptId: string;
  }): Promise<HistoryPatch> {
    const meta = ((await input.history.read('meta')) as Meta | undefined) ?? {
      checkpoints: {},
    };
    const messages =
      ((await input.history.read('messages')) as unknown[] | undefined) ?? [];
    return {
      format: testFormat,
      parts: {
        meta: {
          checkpoints: {
            [input.promptId]: messages.length,
            ...meta.checkpoints,
          },
        },
      },
    };
  },
  async rewind(input: {
    readonly history: HistoryReader;
    readonly promptId: string;
    readonly removedPromptIds: readonly string[];
  }): Promise<HistoryPatch | undefined> {
    const meta = (await input.history.read('meta')) as Meta | undefined;
    const checkpoint = meta?.checkpoints[input.promptId];
    if (checkpoint === undefined) return undefined;
    const messages =
      ((await input.history.read('messages')) as unknown[] | undefined) ?? [];
    const removed = new Set(input.removedPromptIds);
    return {
      format: testFormat,
      parts: {
        messages: messages.slice(0, checkpoint),
        meta: {
          checkpoints: Object.fromEntries(
            Object.entries(meta?.checkpoints ?? {}).filter(
              ([id]) => !removed.has(id),
            ),
          ),
        },
      },
    };
  },
};

export const stores = (
  storage: JsonStorage,
  options?: Partial<ThreadStoreOptions>,
): RuntimeStores =>
  createRuntimeStores(storage, { executor: testExecutor, ...options });

/** A configuration snapshot as `host-config/v1` answers it. */
export const snapshot = (model = 'test-model'): DoricConfiguration =>
  ({
    configuration: { models: { execution: { model } } },
    revision: 3,
    updatedAt: '2026-01-01T00:00:00.000Z',
  }) as unknown as DoricConfiguration;

/** Saves the next messages through the store, as a run records them. */
export const saveMessages = (
  threads: RuntimeStores['threads'],
  id: string,
  messages: readonly unknown[],
) =>
  threads.saveHistory(id, {
    format: testFormat,
    parts: { messages },
  });

/** The checkpoint a dispatch writes before `prompt.started`. */
export const saveCheckpoint = async (
  threads: RuntimeStores['threads'],
  id: string,
  promptId: string,
) =>
  threads.saveCheckpoint(
    id,
    await testExecutor.checkpoint({
      history: await threads.history(id),
      promptId,
    }),
  );
