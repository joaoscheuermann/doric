import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import type { WorkspaceService } from '../../src/host/domain/types.js';
import { messagesOf } from '../support/executor.js';
import { createHarness, deferred } from './support/harness.js';

/*
 * Ported from agents/doric tests/rewind.test.ts (design 57 §13.1, stage 5
 * "Mutation lock, rewind, replay"; §4.10): the store removes the turn and
 * every later one and commits the executor's rewind patch with it, so the
 * provider history is cut at the rewound turn's checkpoint.
 */

const createThread = async (service: WorkspaceService, projectId: string) => {
  const result = await service.threads.create(projectId, 'Thread');
  if (result.status !== 'created') throw new Error('Thread creation failed');
  return result.thread;
};

/**
 * A live Thread whose turns append two provider messages each and can be held
 * open, so running and queued states are deterministic. The harness is
 * disposed after the case, also when an assertion fails.
 */
const conversation = async (t: TestContext) => {
  const published: string[] = [];
  /** The prompts whose turn the runtime published as settled. */
  const settled = new Set<string>();
  const gates = new Map<
    string,
    { readonly started: () => void; readonly held: Promise<void> }
  >();
  const harness = createHarness({
    execute: async ({ job, append }) => {
      const gate = gates.get(job.prompt);
      gate?.started();
      await gate?.held;
      await append(
        { role: 'user', content: job.prompt },
        { role: 'assistant', content: `${job.prompt} answer` },
      );
      return `${job.prompt} answer`;
    },
  });
  t.after(() => harness.dispose());
  harness.listen((notice) => {
    if (notice.kind === 'event') published.push(notice.value.type);
    // A Thread's turn has settled once the runtime publishes it `ready` with
    // that turn's result: the stored state alone can turn `ready` before the
    // turn's trailing events are committed.
    if (
      notice.kind === 'threadUpdated' &&
      notice.value.state === 'ready' &&
      notice.value.result !== undefined
    )
      settled.add(notice.value.result.promptId);
  });
  const { service } = harness;
  const project = await harness.readyProject();
  const thread = await createThread(service, project.id);
  /** Holds the named turn open until its `release` is called. */
  const gate = (prompt: string) => {
    const started = deferred();
    const held = deferred();
    gates.set(prompt, { started: started.resolve, held: held.promise });
    return { started: started.promise, release: held.resolve };
  };
  const submit = async (prompt: string, target = thread.id) => {
    const accepted = await service.threads.prompt(target, prompt);
    if (accepted.status !== 'accepted')
      throw new Error(`Prompt was not accepted: ${accepted.status}`);
    return accepted.promptId;
  };
  /** Runs one complete turn of the conversation Thread and returns its ID. */
  const run = async (prompt: string) => {
    const turn = gate(prompt);
    const promptId = await submit(prompt);
    await turn.started;
    turn.release();
    await harness.waitFor(async () => settled.has(promptId));
    return promptId;
  };
  const events = async (id = thread.id) => {
    const page = await service.threads.events(id, 0);

    assert.ok(page !== undefined);

    return page.events.filter(
      // Rewind assertions concern inputs, results and truncation boundaries.
      ({ type }) => !type.startsWith('queue.') && type !== 'prompt.started',
    );
  };
  /** The Thread's record and its executor history. */
  const record = async (id = thread.id) => {
    const found = await harness.stores.threads.record(id);

    assert.ok(found !== undefined);

    const history = await harness.stores.threads.history(id);
    const meta = (await history.read('meta')) as
      | { readonly checkpoints: Record<string, number> }
      | undefined;

    return {
      thread: found,
      messages: await messagesOf(history),
      checkpoints: meta?.checkpoints ?? {},
    };
  };
  return {
    service,
    harness,
    thread,
    published,
    gate,
    submit,
    run,
    events,
    record,
  };
};

void test('rewinds an earlier prompt onto the history that preceded it', async (t) => {
  const { service, harness, thread, published, gate, run, events, record } =
    await conversation(t);
  const first = await run('first');
  const firstEnd = (await record()).thread.lastSequence;
  const second = await run('second');
  await run('third');
  const before = await events();
  const lastSequence = (await record()).thread.lastSequence;
  published.length = 0;

  const edited = gate('edited');
  const result = await service.threads.rewind(thread.id, second, 'edited');

  if (result.status !== 'accepted')
    assert.fail(`Rewind was refused: ${result.status}`);
  // Subscribers must learn the surviving boundary before the replacement input.
  assert.deepEqual(published.slice(0, 2), [
    'history.truncated',
    'prompt.accepted',
  ]);
  const after = await events();
  // The edited turn and the later turn are gone; the earlier turn is intact.
  assert.equal(after.length, 4);
  assert.ok(after.slice(2).every(({ sequence }) => sequence > lastSequence));
  assert.deepEqual(after.slice(0, 2), before.slice(0, 2));
  const marker = after[2];
  assert.deepEqual(marker, {
    projectId: thread.projectId,
    threadId: thread.id,
    promptId: second,
    sequence: lastSequence + 1,
    type: 'history.truncated',
    event: { type: 'history.truncated', afterSequence: firstEnd },
    createdAt: marker?.createdAt,
  });
  assert.equal(typeof marker?.createdAt, 'string');
  assert.equal(after[3]?.promptId, result.promptId);
  assert.deepEqual(after[3]?.event, {
    type: 'prompt.accepted',
    text: 'edited',
    source: { kind: 'user' },
    queued: false,
  });
  // The replacement turn continues from the new tail, not from a reused number.
  assert.equal(after[3]?.sequence, marker.sequence + 1);

  await edited.started;
  edited.release();
  await harness.threadState(thread.id, 'ready');
  const settled = await events();
  assert.deepEqual(
    settled.map(({ type }) => type),
    [
      'prompt.accepted',
      'prompt.finished',
      'history.truncated',
      'prompt.accepted',
      'prompt.finished',
    ],
  );
  // Provider history is cut at the edited turn's checkpoint and regrown by it.
  const history = await record();
  assert.deepEqual(history.messages, [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'first answer' },
    { role: 'user', content: 'edited' },
    { role: 'assistant', content: 'edited answer' },
  ]);
  assert.deepEqual(history.checkpoints, {
    [first]: 0,
    [result.promptId]: 2,
  });
  const last = settled.at(-1);

  assert.ok(last !== undefined);

  assert.ok(last.sequence > after[3].sequence);
  assert.ok(history.thread.lastSequence >= last.sequence);
});

void test('truncates to empty history when the first turn is edited', async (t) => {
  const { service, harness, thread, gate, run, events, record } =
    await conversation(t);
  const first = await run('first');
  await run('second');
  const lastSequence = (await record()).thread.lastSequence;

  const edited = gate('edited');
  const result = await service.threads.rewind(thread.id, first, 'edited');
  if (result.status !== 'accepted')
    assert.fail(`Rewind was refused: ${result.status}`);

  const after = await events();
  assert.deepEqual(
    after.map(({ sequence, type }) => [sequence, type]),
    [
      [lastSequence + 1, 'history.truncated'],
      [lastSequence + 2, 'prompt.accepted'],
    ],
  );
  assert.deepEqual(after[0]?.event, {
    type: 'history.truncated',
    afterSequence: 0,
  });
  assert.deepEqual((await record()).messages, []);

  await edited.started;
  edited.release();
  await harness.threadState(thread.id, 'ready');
  assert.deepEqual((await record()).messages, [
    { role: 'user', content: 'edited' },
    { role: 'assistant', content: 'edited answer' },
  ]);
});

void test('refuses to rewind while the Thread is running', async (t) => {
  const { service, harness, thread, gate, submit, events, record } =
    await conversation(t);
  const running = gate('first');
  const promptId = await submit('first');
  await running.started;

  const result = await service.threads.rewind(thread.id, promptId, 'edited');
  assert.deepEqual(result, { status: 'busy' });
  assert.deepEqual(
    (await events()).map(({ type }) => type),
    ['prompt.accepted'],
  );
  assert.deepEqual((await record()).messages, []);

  running.release();
  await harness.threadState(thread.id, 'ready');
  assert.deepEqual(
    (await events()).map(({ type }) => type),
    ['prompt.accepted', 'prompt.finished'],
  );
  assert.deepEqual((await record()).messages, [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'first answer' },
  ]);
});

void test('refuses to rewind while inputs are queued and preserves their order', async (t) => {
  const { service, harness, thread, gate, submit, events, record } =
    await conversation(t);
  const first = gate('first');
  const second = gate('second');
  const third = gate('third');
  const promptId = await submit('first');
  await first.started;
  await submit('second');
  await submit('third');

  const result = await service.threads.rewind(thread.id, promptId, 'edited');
  assert.deepEqual(result, { status: 'busy' });

  first.release();
  await second.started;
  second.release();
  await third.started;
  third.release();
  await harness.threadState(thread.id, 'ready');
  const settled = await events();
  assert.equal(
    settled.filter(({ type }) => type === 'prompt.accepted').length,
    3,
  );
  assert.equal(
    settled.filter(({ type }) => type === 'prompt.finished').length,
    3,
  );
  assert.deepEqual((await record()).messages, [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'first answer' },
    { role: 'user', content: 'second' },
    { role: 'assistant', content: 'second answer' },
    { role: 'user', content: 'third' },
    { role: 'assistant', content: 'third answer' },
  ]);
});

void test('rejects a prompt that belongs to another Thread', async (t) => {
  const { service, harness, thread, gate, submit, run, events, record } =
    await conversation(t);
  const other = await createThread(service, thread.projectId);
  const own = await run('first');
  const foreign = gate('foreign');
  const promptId = await submit('foreign', other.id);
  await foreign.started;
  foreign.release();
  await harness.threadState(other.id, 'ready');
  const before = await events();
  const otherBefore = await events(other.id);

  const result = await service.threads.rewind(thread.id, promptId, 'edited');
  assert.deepEqual(result, { status: 'unknown_prompt' });
  assert.deepEqual(await events(), before);
  assert.deepEqual(await events(other.id), otherBefore);
  assert.deepEqual((await record()).messages, [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'first answer' },
  ]);
  assert.equal(before[0]?.promptId, own);
});
