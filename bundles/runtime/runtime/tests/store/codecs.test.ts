// S80b: the runtime's codecs (spec `docs/designs/grpc-processes.md`, T4.29,
// T4.9): every document and stream entry the runtime stores, written through
// `jsonStorage` with `runtimeCodecs` over the `sqlite` engine
// (`openTestStorage('runtime', runtimeStorageFiles)`), reads back as it was
// written; and the store's `queryAll` with a count of 1 answers the first
// match.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, describe, test } from 'node:test';

import { type JsonStorage, jsonStorage } from 'storage';
import { openTestStorage, type TestStorage } from 'storage/testing';
import type { z } from 'zod';

import {
  attachmentDocumentId,
  attachmentDocumentSchema,
  createdKey,
  historyDocumentId,
  historyDocumentSchema,
  migrationDocumentId,
  migrationDocumentSchema,
  projectDocumentSchema,
  threadDocumentSchema,
  threadEventEnvelopeSchema,
  threadEventsStream,
} from '../../src/contracts/storage.js';
import {
  runtimeCodecs,
  runtimeStorageFiles,
} from '../../src/host/store/codecs.js';
import { queryAll } from '../../src/host/store/documents.js';

const projectType = 'runtime.project/v1';
const threadType = 'runtime.thread/v1';
const historyType = 'runtime.history/v1';
const migrationType = 'runtime.migration/v1';
const attachmentType = 'runtime.attachment/v1';

const at = (minute: number) =>
  `2026-11-28T12:${String(minute).padStart(2, '0')}:00.000Z`;

const projectId = '3f0c8a52-7d1e-4b6a-9c2f-0a1b2c3d4e5f';
const threadId = '8a6b5c4d-3e2f-4a1b-9c0d-1e2f3a4b5c6d';
const parentId = 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f';
const promptA = '0f1e2d3c-4b5a-4968-8776-655443322110';
const promptB = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const batch = '9e8d7c6b-5a49-4382-a716-05f4e3d2c1b0';

/** A Project document with every nullable field null and no owner key. */
const bareProject = (id = projectId) => ({
  id,
  name: 'Bare',
  color: null,
  state: 'queued' as const,
  open: true,
  configRevision: 3,
  configSnapshot: {
    models: { execution: { model: 'test-model' } },
    flags: [true, 2, 'x', null],
  },
  errorCode: null,
  createdAt: at(0),
  updatedAt: at(0),
  startedAt: null,
  finishedAt: null,
  createdKey: createdKey(at(0), id),
});

/** A Thread document with every nullable field null and no optional key. */
const minimalThread = (
  id = threadId,
  project = projectId,
  created = at(1),
) => ({
  id,
  projectId: project,
  parentThreadId: null,
  name: 'Minimal',
  state: 'ready' as const,
  open: true,
  cwd: '/workspace',
  cwdRepo: null,
  queuePaused: false,
  activePromptId: null,
  errorCode: null,
  lastSequence: 0,
  result: null,
  lastStarted: null,
  usage: null,
  pending: null,
  createdAt: created,
  updatedAt: created,
  startedAt: null,
  finishedAt: null,
  createdKey: createdKey(created, id),
});

/** One pending prompt of each input source kind, `retain` on the bundle. */
const fivePending = [
  {
    promptId: promptA,
    text: 'from the user',
    revision: 2,
    source: { kind: 'user' as const },
    started: true,
    attempts: 1,
    acceptedAt: at(2),
    acceptedSequence: 4,
    queuedSequence: 5,
    first: true,
  },
  {
    promptId: promptB,
    text: 'from a terminal',
    source: {
      kind: 'terminal' as const,
      terminalId: 'term-1',
      promptId: promptA,
    },
    started: false,
    paused: 'host_restarted' as const,
    attempts: 0,
    acceptedSequence: 6,
    pausedSequence: 7,
  },
  {
    promptId: 'p-parent',
    text: 'from the parent',
    source: { kind: 'parent' as const, threadId: parentId, promptId: promptB },
    started: false,
    superseded: true,
    attempts: 2,
    acceptedSequence: 8,
  },
  {
    promptId: 'p-result',
    text: 'a child result',
    source: {
      kind: 'result' as const,
      threadId: parentId,
      promptId: promptA,
      requestPromptId: promptB,
    },
    started: false,
    attempts: 0,
    acceptedSequence: 9,
    steer: promptA,
  },
  {
    promptId: 'p-bundle',
    text: 'from a bundle',
    source: {
      kind: 'bundle' as const,
      bundleId: 'scheduler',
      reason: 'cron',
      retain: true as const,
    },
    started: false,
    attempts: 0,
    acceptedSequence: 10,
  },
];

/** A Thread document with every field present. */
const fullThread = () => ({
  ...minimalThread(),
  parentThreadId: parentId,
  origin: 'agent' as const,
  name: 'Full',
  state: 'running' as const,
  cwdRepo: 'github' as const,
  queuePaused: true,
  activePromptId: promptA,
  errorCode: 'tool_failed',
  lastSequence: 12,
  result: {
    status: 'cancelled',
    text: 'stopped',
    promptId: promptB,
    at: at(3),
    reason: 'interrupted' as const,
  },
  lastStarted: { promptId: promptA, at: at(2) },
  usage: {
    total: { calls: 3, inputTokens: 1200, cost: { amount: 0.0004 } },
    byModel: [{ model: 'test-model', calls: 3 }],
    missing: null,
  },
  pending: fivePending,
  startedAt: at(2),
  finishedAt: at(4),
  agent: {
    name: 'reviewer',
    source: 'workspace' as const,
    instructions: 'Review the change.',
  },
  model: 'test-model',
  effort: 'high' as const,
  providerId: 'openrouter',
  archive: { at: at(5), batch },
  restoredAt: at(6),
  pinned: true as const,
  viewedAt: at(7),
});

const attachmentId = `sha256-${'ab'.repeat(32)}`;

interface Fixture {
  readonly name: string;
  readonly type: string;
  readonly id: string;
  readonly schema: z.ZodType;
  readonly value: unknown;
}

const fixtures: readonly Fixture[] = [
  {
    name: 'project, every nullable null',
    type: projectType,
    id: projectId,
    schema: projectDocumentSchema,
    value: { ...bareProject(), owner: null },
  },
  {
    name: 'project with an owner',
    type: projectType,
    id: projectId,
    schema: projectDocumentSchema,
    value: {
      ...bareProject(),
      name: 'Owned',
      color: 'teal',
      state: 'failed',
      open: false,
      errorCode: 'boot_failed',
      startedAt: at(1),
      finishedAt: at(2),
      owner: { generation: 2, incarnation: 7 },
    },
  },
  {
    name: 'thread, minimal',
    type: threadType,
    id: threadId,
    schema: threadDocumentSchema,
    value: minimalThread(),
  },
  {
    name: 'thread, full',
    type: threadType,
    id: threadId,
    schema: threadDocumentSchema,
    value: fullThread(),
  },
  {
    name: 'thread, usage null and pending empty',
    type: threadType,
    id: threadId,
    schema: threadDocumentSchema,
    value: { ...fullThread(), usage: null, pending: [] },
  },
  ...(
    [
      ['object', { messages: [{ role: 'user', content: 'hi' }], n: 1 }],
      ['array', [1, 'two', { three: null }, [false]]],
      ['string', 'opaque'],
      ['null', null],
    ] as const
  ).map(
    ([kind, value]): Fixture => ({
      name: `history, ${kind} value`,
      type: historyType,
      id: historyDocumentId(threadId, kind),
      schema: historyDocumentSchema,
      value: {
        threadId,
        projectId,
        format: 'direct.history/v1',
        part: kind,
        value,
      },
    }),
  ),
  {
    name: 'migration',
    type: migrationType,
    id: migrationDocumentId,
    schema: migrationDocumentSchema,
    value: {
      source: 'prisma-legacy',
      completedAt: at(8),
      counts: { projects: 2, threads: 5, events: 140, histories: 9 },
    },
  },
  {
    name: 'attachment',
    type: attachmentType,
    id: attachmentDocumentId(threadId, attachmentId),
    schema: attachmentDocumentSchema,
    value: {
      projectId,
      threadId,
      id: attachmentId,
      name: 'screen.png',
      mediaType: 'image/png',
      size: 2048,
      createdAt: at(9),
    },
  },
];

describe('runtimeCodecs over the sqlite engine', () => {
  let opened: TestStorage;
  let json: JsonStorage;

  before(async () => {
    opened = await openTestStorage('runtime', runtimeStorageFiles);
    json = jsonStorage(opened.storage, runtimeCodecs);
  });

  after(async () => {
    await opened?.close();
  });

  beforeEach(async () => {
    await opened.reset();
  });

  // 11
  for (const fixture of fixtures)
    test(`${fixture.name} reads back as written`, async () => {
      const parsed = fixture.schema.safeParse(fixture.value);
      assert.ok(parsed.success, `fixture is valid: ${String(parsed.error)}`);

      await json.commit({
        put: [{ type: fixture.type, id: fixture.id, value: fixture.value }],
      });
      const stored = await json.get({ type: fixture.type, id: fixture.id });

      assert.deepEqual(stored?.value, fixture.value);
    });

  // 12
  test('the baseline log appended as envelopes reads back as appended', async () => {
    const fixture = JSON.parse(
      await readFile(
        'bundles/runtime/runtime/tests/store/fixtures/baseline-logs.json',
        'utf8',
      ),
    ) as {
      logs: {
        entries: { promptId: string; type: string; event: unknown }[];
      }[];
    };
    assert.ok(fixture.logs.length > 0);

    for (const log of fixture.logs) {
      const thread = randomUUID();
      // The normalized placeholders stand for real prompt ids.
      const ids = new Map<string, string>();
      const idOf = (placeholder: string) => {
        const id = ids.get(placeholder) ?? randomUUID();
        ids.set(placeholder, id);
        return id;
      };
      const envelopes = log.entries.map(({ promptId, type, event }) =>
        threadEventEnvelopeSchema.parse({
          projectId,
          threadId: thread,
          promptId: idOf(promptId),
          type,
          event,
        }),
      );
      const stream = threadEventsStream(thread);

      await json.commit({ append: [{ stream, events: envelopes }] });
      const page = await json.read({ stream, afterSequence: 0, limit: 1000 });

      assert.deepEqual(
        page.entries.map(({ value }) => value),
        envelopes,
      );
    }
  });

  // 13
  test('a project written without an owner reads back owner: null', async () => {
    const project = bareProject();
    assert.ok(!('owner' in project));
    assert.ok(projectDocumentSchema.safeParse(project).success);

    await json.commit({
      put: [{ type: projectType, id: projectId, value: project }],
    });
    const stored = await json.get({ type: projectType, id: projectId });

    assert.deepEqual(stored?.value, { ...project, owner: null });
  });

  // 14
  test('queryAll with a count of 1 answers exactly the first match', async () => {
    const other = randomUUID();
    const threads = [
      minimalThread(randomUUID(), projectId, at(12)),
      minimalThread(randomUUID(), projectId, at(10)),
      minimalThread(randomUUID(), other, at(5)),
      minimalThread(randomUUID(), projectId, at(11)),
    ];
    await json.commit({
      put: threads.map((value) => ({ type: threadType, id: value.id, value })),
    });

    const found = await queryAll(
      json,
      { type: threadType, index: 'byProject', equals: [projectId] },
      1,
    );

    assert.equal(found.length, 1);
    assert.equal(found[0]?.id, threads[1]?.id, 'the earliest createdKey');
    assert.deepEqual(found[0]?.value, threads[1]);
  });
});
