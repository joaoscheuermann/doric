// runtime's activation over the router (phase 3, slice S46a, contract §1.5,
// §1.7): the registrations, the start and stop steps and, since S84, the
// `EventSinkService` handler, as `core` drives them. Tests 10–15 of the
// slice.

import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

import { Code, ConnectError } from '@connectrpc/connect';
import { ContractError } from 'bundle/contracts';

import { runtimeStorageFiles } from '../../src/host/store/codecs.js';
import {
  appendEvent,
  assertFails,
  callsOf,
  collect,
  eventually,
  gate,
  handleHostStart,
  handleHostStop,
  harness,
  rejectionOf,
  seedThread,
  settle,
  started,
  within,
} from './support.js';

const promptId = '00000000-0000-4000-8000-0000000000aa';

/** The Thread's `lastSequence` in a fresh `WatchProject` snapshot. */
const snapshotSequence = async (
  h: Awaited<ReturnType<typeof started>>,
  projectId: string,
  threadId: string,
): Promise<number | undefined> => {
  const controller = new AbortController();
  const items = collect(
    h.runtime().watchProject({ projectId }, { signal: controller.signal }),
  );

  try {
    await items.waitFor(1, 'the snapshot');
    const [first] = items.items;
    assert.equal(first?.item.case, 'snapshot');

    return first.item.value.threads.find(({ id }) => id === threadId)
      ?.lastSequence;
  } finally {
    controller.abort();
    await items.done;
  }
};

describe('activation', () => {
  test('10: before activate resolved, runtime/v2.Project fails unavailable', async (t) => {
    const held = gate();
    const h = harness({ registerGate: held.promise });
    t.after(() => h.stop());

    const activation = h.activate();
    await settle();

    await assertFails(
      h.runtime().project({ id: '00000000-0000-4000-8000-000000000001' }),
      'unavailable',
    );

    held.open();
    await within(activation, 'activate');
  });

  test("11: activate registers runtime's storage files once, registers the event and today's sink, defines runtime.hooks/v1 and registers the two host hook handlers", async (t) => {
    const h = await started(t);

    const registers = callsOf(h, 'storage.register') as {
      files: string[];
    }[];
    assert.equal(registers.length, 1);
    for (const file of runtimeStorageFiles)
      assert.ok(
        registers[0]?.files.includes(file.proto.name),
        `Register carries ${file.proto.name}`,
      );
    assert.deepEqual(callsOf(h, 'events.register'), [
      {
        type: 'runtime.prompt-finished/v1',
        messageType: 'doric.runtime.prompt_finished.v1.PromptFinished',
      },
    ]);
    assert.deepEqual(callsOf(h, 'events.sink'), [
      {
        scopeKeys: ['projectId', 'threadId', 'promptId'],
        stream: 'runtime.thread.events/{threadId}',
        scopeDescription: 'a project, a Thread and a prompt',
      },
    ]);
    // The definition is not awaited by `activate`; it is sent all the same.
    await settle();
    assert.deepEqual(callsOf(h, 'hooks.define'), [
      { contract: 'runtime.hooks/v1' },
    ]);
    // No `onEventAppendedHook`: rows arrive through `EventSinkService`.
    assert.deepEqual(
      callsOf(h, 'hooks.register')
        .map((request) => JSON.stringify(request))
        .sort(),
      [
        { contract: 'doric.app.hooks/v1', hook: 'onHostStartHook' },
        { contract: 'doric.app.hooks/v1', hook: 'onHostStopHook' },
      ]
        .map((request) => JSON.stringify(request))
        .sort(),
    );
    assert.ok(h.served().includes('doric.events.v1.EventSinkService'));
  });

  test("12: a refused Register rejects activate with the engine's code", async (t) => {
    const h = harness({
      registerError: new ContractError(
        'not_owner',
        'runtime.thread/v1 belongs to another bundle.',
      ),
    });
    t.after(() => h.stop());

    await assertFails(h.activate(), 'not_owner');
  });

  test('13: EventSinkService.Append on a Thread log commits the row once, a WatchThread opened before has it before Append answers, and ThreadEvents reads it', async (t) => {
    const h = harness();
    t.after(() => h.stop());
    const { project, thread } = await seedThread(h);
    await h.seed.threads.appendEvent(thread.id, promptId, {
      type: 'prompt.accepted',
      text: 'hello',
      source: { kind: 'user' },
    });
    await h.start();
    const stream = `runtime.thread.events/${thread.id}`;

    assert.equal(await snapshotSequence(h, project.id, thread.id), 1);

    const controller = new AbortController();
    t.after(() => controller.abort());
    const watched = collect(
      h
        .threads()
        .watchThread(
          { threadId: thread.id, afterSequence: 0 },
          { signal: controller.signal },
        ),
    );
    await watched.waitFor(1, 'the WatchThread snapshot');
    const commitsBefore = callsOf(h, 'storage.commit').length;

    await within(
      appendEvent(h, {
        stream,
        type: 'artifacts.created/v1',
        row: {
          projectId: project.id,
          threadId: thread.id,
          promptId,
          type: 'artifacts.created/v1',
          event: { type: 'artifacts.created/v1', artifactId: 'a-1' },
        },
      }),
      'Append (the Thread log)',
    );

    // The event was published before Append answered; the stream's item
    // then crosses the transport on its own stream, so it is read here once
    // it arrives.
    await eventually(
      () =>
        watched.items.some(
          ({ item }) =>
            (item.case === 'event' && item.value.sequence === 2) ||
            (item.case === 'snapshot' &&
              item.value.events.some(({ sequence }) => sequence === 2)),
        ),
      'the WatchThread item of the appended event',
      1_000,
    );
    assert.ok(
      watched.items.some(
        ({ item }) =>
          (item.case === 'event' && item.value.sequence === 2) ||
          (item.case === 'snapshot' &&
            item.value.events.some(({ sequence }) => sequence === 2)),
      ),
      'the WatchThread delivered the event before Append answered',
    );
    // One commit appends the row; the fold then writes the Thread record.
    const commits = callsOf(h, 'storage.commit').slice(commitsBefore) as {
      items: string[];
    }[];
    assert.deepEqual(
      commits.filter(({ items }) => items.includes('append')),
      [{ items: ['append', 'event'] }],
    );
    assert.deepEqual(commits[0], { items: ['append', 'event'] });
    assert.equal(await snapshotSequence(h, project.id, thread.id), 2);

    const { threadEventLog } = await h
      .threads()
      .threadEvents({ id: thread.id, afterSequence: 1 });
    assert.deepEqual(
      threadEventLog?.events.map(({ sequence, type }) => [sequence, type]),
      [[2, 'artifacts.created/v1']],
    );
  });

  test('13b: EventSinkService.Append refuses a stream of another prefix, or a row whose event is no object, with invalid_input, and appends nothing', async (t) => {
    const h = harness();
    t.after(() => h.stop());
    const { project, thread } = await seedThread(h);
    await h.start();
    const row = {
      projectId: project.id,
      threadId: thread.id,
      promptId,
      type: 'artifacts.created/v1',
    };

    await assertFails(
      appendEvent(h, {
        stream: `other.events/${thread.id}`,
        type: 'artifacts.created/v1',
        row: { ...row, event: { type: 'artifacts.created/v1' } },
      }),
      'invalid_input',
    );
    await assertFails(
      appendEvent(h, {
        stream: `runtime.thread.events/${thread.id}`,
        type: 'artifacts.created/v1',
        row: { ...row, event: 'not an object' },
      }),
      'invalid_input',
    );
    assert.deepEqual(callsOf(h, 'storage.commit'), []);
    assert.equal(await snapshotSequence(h, project.id, thread.id), 0);
  });

  test('13c: EventSinkService.Append before activate resolved fails unavailable', async (t) => {
    const held = gate();
    const h = harness({ registerGate: held.promise });
    t.after(() => h.stop());

    const activation = h.activate();
    await settle();

    await assertFails(
      appendEvent(h, {
        stream: 'runtime.thread.events/t-1',
        type: 'artifacts.created/v1',
        row: { event: {} },
      }),
      'unavailable',
    );

    held.open();
    await within(activation, 'activate');
  });

  test('14: onHostStartHook stages workspace_reconciliation, logs before and after the recovery, and a Thread stored as running reads afterwards as interrupted', async (t) => {
    const h = harness();
    t.after(() => h.stop());
    const { project, thread } = await seedThread(h, { threadState: 'running' });
    await h.start();

    await within(handleHostStart(h), 'Handle (onHostStartHook)');

    const startup = h.calls.filter(({ method }) =>
      method.startsWith('startup.'),
    );
    assert.deepEqual(startup, [
      {
        method: 'startup.stage',
        request: { name: 'workspace_reconciliation' },
      },
      {
        method: 'startup.log',
        request: {
          level: 'info',
          message: 'Reconciling persisted projects and threads',
          fields: {},
        },
      },
      {
        method: 'startup.log',
        request: {
          level: 'info',
          message: 'Workspace reconciled',
          fields: { interruptedThreads: 1, interruptedProjects: 1 },
        },
      },
    ]);

    const controller = new AbortController();
    const items = collect(
      h
        .runtime()
        .watchProject({ projectId: project.id }, { signal: controller.signal }),
    );
    await items.waitFor(1, 'the snapshot');
    controller.abort();
    await items.done;
    const [snapshot] = items.items;
    assert.equal(snapshot?.item.case, 'snapshot');
    const recovered = snapshot.item.value.threads.find(
      ({ id }) => id === thread.id,
    );
    assert.equal(recovered?.state, 'ready');
    assert.equal(recovered?.activePromptId, undefined);
  });

  test("15: onHostStopHook disposes; a later CreateProject fails FAILED_PRECONDITION, code shutting_down, today's message", async (t) => {
    const h = await started(t);

    await within(handleHostStop(h), 'Handle (onHostStopHook)');

    const error = await rejectionOf(
      h.runtime().createProject({ name: 'Late' }),
    );
    assert.ok(error instanceof ConnectError, String(error));
    assert.equal(error.code, Code.FailedPrecondition);
    const failure = await assertFails(Promise.reject(error), 'shutting_down');
    assert.equal(failure.message, 'Doric is shutting down.');
  });
});
