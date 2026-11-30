// The rule `src/client/call.ts` documents (Q36): the Connect options of a
// client call made for a `call`, and the `ContractError` a failed client call
// rejects with. The rule is the one `rpc/call.ts` had; it now lives with the
// clients of `storage`.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Code, ConnectError } from '@connectrpc/connect';
import { ContractError, toConnectError } from 'bundle/contracts';

import { clientFailure, connectOptionsOf } from '../src/client/call.js';

const coded = (code: string) => (error: unknown) => {
  assert.ok(error instanceof Error);
  assert.equal((error as ContractError).code, code);

  return true;
};

describe('connectOptionsOf', () => {
  test('without a call there are no options', () => {
    assert.deepEqual(connectOptionsOf(), {});
  });

  test('a call whose signal already aborted is cancelled before any call', () => {
    const controller = new AbortController();

    controller.abort();
    assert.throws(
      () => connectOptionsOf({ signal: controller.signal }),
      coded('cancelled'),
    );
  });

  test('a live signal is passed on', () => {
    const controller = new AbortController();

    assert.equal(
      connectOptionsOf({ signal: controller.signal }).signal,
      controller.signal,
    );
  });

  test('a future deadline becomes a positive timeout no longer than it', () => {
    const { timeoutMs } = connectOptionsOf({ deadline: Date.now() + 5_000 });

    assert.ok(timeoutMs !== undefined && timeoutMs >= 1 && timeoutMs <= 5_000);
  });

  test('a deadline already past is a timeout of at least 1', () => {
    assert.equal(
      connectOptionsOf({ deadline: Date.now() - 1_000 }).timeoutMs,
      1,
    );
  });
});

describe('clientFailure', () => {
  test('a ContractError stays as it is', () => {
    const refusal = new ContractError('revision_conflict', 'Stale.');

    assert.equal(clientFailure(refusal), refusal);
  });

  test('a ConnectError with ErrorInfo keeps its Doric code', () => {
    const failure = clientFailure(
      toConnectError(new ContractError('unique_conflict', 'Taken.')),
    );

    assert.equal(failure.code, 'unique_conflict');
  });

  for (const [code, expected] of [
    [Code.Canceled, 'cancelled'],
    [Code.DeadlineExceeded, 'deadline_exceeded'],
    [Code.Unavailable, 'unavailable'],
  ] as const) {
    test(`the transport's own ${Code[code]} is ${expected}`, () => {
      assert.equal(
        clientFailure(new ConnectError('transport', code)).code,
        expected,
      );
    });
  }

  test('anything else is internal', () => {
    assert.equal(clientFailure(new Error('boom')).code, 'internal');
  });

  test('an internal failure of a call whose signal aborted is cancelled', () => {
    const controller = new AbortController();

    controller.abort();
    assert.equal(
      clientFailure(new Error('boom'), { signal: controller.signal }).code,
      'cancelled',
    );
  });

  test('a cancelled failure of a call whose deadline passed is deadline_exceeded', () => {
    assert.equal(
      clientFailure(new ConnectError('ended', Code.Canceled), {
        deadline: Date.now() - 1_000,
      }).code,
      'deadline_exceeded',
    );
  });

  test('a contract refusal of an ended call keeps its code', () => {
    const controller = new AbortController();

    controller.abort();
    assert.equal(
      clientFailure(new ContractError('not_owner', 'Not yours.'), {
        signal: controller.signal,
      }).code,
      'not_owner',
    );
  });

  test('an internal failure of a live call stays internal', () => {
    assert.equal(
      clientFailure(new Error('boom'), { deadline: Date.now() + 60_000 }).code,
      'internal',
    );
  });
});
