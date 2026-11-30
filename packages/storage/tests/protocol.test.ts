import assert from 'node:assert/strict';
import test from 'node:test';

import { isContractError } from 'bundle/contracts';

import { parseStreamId, streamIdPattern } from '../src/index.js';

const isCode = (code: string, details?: unknown) => (error: unknown) => {
  assert.ok(isContractError(error), String(error));
  assert.equal(error.code, code);

  if (details !== undefined) {
    assert.deepEqual(error.details, details);
  }

  return true;
};

void test('a stream ID names its owner, family and key', () => {
  assert.deepEqual(parseStreamId('runtime.thread.events/thread-1'), {
    owner: 'runtime',
    family: 'runtime.thread.events',
    key: 'thread-1',
  });
  assert.deepEqual(parseStreamId('my-bundle.log/a/b:c'), {
    owner: 'my-bundle',
    family: 'my-bundle.log',
    key: 'a/b:c',
  });
});

void test('a stream ID outside <owner>.<family>/<key> is invalid_stream', () => {
  for (const id of [
    'runtime/thread-1',
    'Runtime.thread/1',
    'runtime.thread/',
    'runtime.thread/a b',
    'runtime.thread',
    '1runtime.thread/1',
    'runtime..thread/1',
  ]) {
    assert.equal(streamIdPattern.test(id), false, id);
    assert.throws(
      () => parseStreamId(id),
      isCode('invalid_stream', { stream: id }),
    );
  }
});
