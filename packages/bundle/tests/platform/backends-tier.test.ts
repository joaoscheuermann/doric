// The backends tier (spec `docs/designs/grpc-processes.md`, section 7; slice
// S83a): the scheduled foundation bundles that provide `storage.kv/v1` or
// `storage/v2`. With `SupervisorOptions.afterBackends` no other bundle is
// activated at the boot until every tier bundle is active and the hook
// resolved; the shutdown stops the tier last, in its own level, after
// `beforeBackendsStop`. `startPlatform` with `platformKeys` runs the
// platform's keys check there. The tests run the fixture
// `tests/fixtures/scripted` (`tests/support/scripted-host.ts`) against a real
// router: `kvprov` provides `storage.kv/v1@1.0.0` and `core` requires it, so
// `kvprov` is the tier; every test stops what it started in `after`.

import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import test, { describe } from 'node:test';

import { ContractError } from '../../src/contracts/error.js';
import { file_doric_settings_v1_settings } from '../../src/contracts/gen/doric/settings/v1/settings_pb.js';
import { file_doric_storage_kv_v1_kv } from '../../src/contracts/gen/doric/storage/kv/v1/kv_pb.js';
import { file_doric_tools_v1_tools } from '../../src/contracts/gen/doric/tools/v1/tools_pb.js';
import {
  createCatalogIndex,
  storageNotMigratedMessage,
} from '../../src/platform/index.js';
import {
  bootPlatform,
  type FixtureBundle,
  isAlive,
  resolveHost,
  setupSupervisor,
  sleep,
  until,
  within,
} from '../support/scripted-host.js';

/** `core` requires `storage.kv/v1` and the composition chooses `kvprov`. */
const kvComposition = {
  coreRequires: ['storage.kv/v1@^1.0.0'],
  providers: { 'storage.kv/v1': 'kvprov' },
};

const kvprov: FixtureBundle = {
  mode: 'alive',
  provides: ['storage.kv/v1@1.0.0'],
};

const alpha: FixtureBundle = { mode: 'alive' };

/** `kvprov` (the tier) and `alpha`, which requires nothing. */
const tier: Readonly<Record<string, FixtureBundle>> = { kvprov, alpha };

/** The fixtures' contracts and `storage.kv/v1`, which `doric` calls. */
const kvIndex = () =>
  createCatalogIndex([
    file_doric_tools_v1_tools,
    file_doric_settings_v1_settings,
    file_doric_storage_kv_v1_kv,
  ]);

/** The index of `event` in `events`; fails the test when it is not there. */
const indexIn = (events: readonly string[], event: string): number => {
  const index = events.indexOf(event);

  assert.ok(index >= 0, `${event} in ${events.join(', ')}`);

  return index;
};

/** What `promise` rejected with; fails the test when it resolves. */
const rejectionOf = async (
  promise: Promise<unknown>,
  what: string,
): Promise<unknown> => {
  const outcome = await within(
    promise.then(
      () => ({ resolved: true as const }),
      (error: unknown) => ({ resolved: false as const, error }),
    ),
    what,
  );

  if (outcome.resolved) {
    return assert.fail(`${what} resolved`);
  }

  return outcome.error;
};

// The resolution the tests rely on: kvprov is a foundation bundle that
// provides storage.kv/v1.
void test('the fixture resolution makes kvprov a scheduled foundation bundle', () => {
  const resolved = resolveHost(tier, kvComposition);
  const entry = resolved.entries.find(({ id }) => id === 'kvprov');

  assert.equal(entry?.state, 'scheduled', resolved.issues.join('\n'));
  assert.equal(entry?.phase, 'foundation');
  assert.deepEqual(
    resolved.contracts
      .find(({ id }) => id === 'storage.kv/v1')
      ?.providers.map(({ bundleId }) => bundleId),
    ['kvprov'],
  );
});

// ---------------------------------------------------------------------------
// afterBackends

describe('afterBackends', () => {
  test('B1: alpha and core are activated after kvprov is active and the hook resolved; alpha waits connected meanwhile', async (t) => {
    let calls = 0;
    let states: (string | undefined)[] = [];
    const env = await setupSupervisor(
      t,
      tier,
      {},
      {
        ...kvComposition,
        afterBackends: async () => {
          calls += 1;
          await sleep(300);
          await until(
            () => env.supervisor.state('alpha') === 'connected',
            'alpha to wait connected',
          );
          states = ['kvprov', 'alpha', 'core'].map((id) =>
            env.diagnostics.state(id),
          );
          appendFileSync(env.log.path, `test hook-resolved ${process.pid}\n`);
        },
      },
    );

    await within(env.supervisor.boot(), 'the boot');

    assert.equal(calls, 1);

    const events = env.log.events();
    const resolvedAt = indexIn(events, 'test hook-resolved');

    assert.equal(states[0], 'active');
    assert.notEqual(states[1], 'active');
    assert.notEqual(states[2], 'active');
    assert.ok(indexIn(events, 'kvprov activated') < resolvedAt);
    assert.ok(resolvedAt < indexIn(events, 'alpha activate'));
    assert.ok(resolvedAt < indexIn(events, 'core activate'));
    assert.deepEqual(
      ['kvprov', 'alpha', 'core'].map((id) => env.diagnostics.state(id)),
      ['active', 'active', 'active'],
    );
  });

  test('B2: kvprov failing its activation: the hook is not run, alpha is active, the bundles requiring storage.kv/v1 are dependency_quarantined', async (t) => {
    let calls = 0;
    const env = await setupSupervisor(
      t,
      {
        kvprov: { ...kvprov, mode: 'activate-fails' },
        alpha,
        beta: { mode: 'alive', requires: ['storage.kv/v1@^1.0.0'] },
      },
      {},
      {
        ...kvComposition,
        afterBackends: async () => {
          calls += 1;
        },
      },
    );

    await within(env.supervisor.boot(), 'the boot');

    assert.equal(calls, 0);
    assert.equal(env.diagnostics.state('alpha'), 'active');
    assert.ok(
      env.quarantines.includes('kvprov activate_failed'),
      env.quarantines.join(', '),
    );
    assert.ok(
      env.quarantines.includes('beta dependency_quarantined'),
      env.quarantines.join(', '),
    );
  });

  test('B3: a rejection rejects boot() with it and alpha is never activated', async (t) => {
    const failure = new ContractError('internal', 'fixture hook failed');
    const env = await setupSupervisor(
      t,
      tier,
      {},
      {
        ...kvComposition,
        afterBackends: async () => {
          throw failure;
        },
      },
    );
    const error = await rejectionOf(env.supervisor.boot(), 'the boot');

    assert.equal(error, failure);

    await sleep(200);

    assert.equal(env.log.countOf('alpha', 'activate'), 0);
    assert.equal(env.log.countOf('core', 'activate'), 0);
  });

  test('B3: through startPlatform with platformKeys, a failing KV read rejects startPlatform with its ContractError and leaves no fixture process alive', async (t) => {
    const host = bootPlatform(
      t,
      { kvprov: { ...kvprov, mode: 'kv-fails' }, alpha },
      { ...kvComposition, platformKeys: true, index: kvIndex() },
    );
    const error = await rejectionOf(host.booting, 'startPlatform');

    assert.ok(error instanceof ContractError, String(error));
    assert.equal(error.code, 'internal', error.message);
    assert.equal(host.log.countOf('kvprov', 'kv-get:doric'), 1);
    assert.equal(host.log.countOf('alpha', 'activate'), 0);
    await until(
      () => host.log.pids().every((pid) => !isAlive(pid)),
      'every fixture process to end',
    );
  });

  test('B4: through startPlatform with platformKeys, an empty store sets structuralFault to the storage_not_migrated message', async (t) => {
    const host = bootPlatform(
      t,
      { kvprov: { ...kvprov, mode: 'serve-kv-empty' }, alpha },
      {
        ...kvComposition,
        platformKeys: true,
        index: kvIndex(),
        publicAddress: '127.0.0.1:0',
      },
    );
    const platform = await within(host.booting, 'startPlatform');

    assert.equal(platform.structuralFault, storageNotMigratedMessage);
    assert.equal(platform.publicPort, undefined);
    assert.equal(host.log.countOf('kvprov', 'kv-get:doric'), 1);
    assert.notEqual(host.diagnostics.state('alpha'), 'active');
  });

  test('B5: without afterBackends, alpha is activated without a gate', async (t) => {
    const env = await setupSupervisor(t, tier, {}, kvComposition);

    await within(env.supervisor.boot(), 'the boot');

    assert.equal(env.log.countOf('alpha', 'activated'), 1);
    assert.deepEqual(
      ['kvprov', 'alpha', 'core'].map((id) => env.diagnostics.state(id)),
      ['active', 'active', 'active'],
    );
  });
});

// ---------------------------------------------------------------------------
// beforeBackendsStop and the shutdown

describe('beforeBackendsStop', () => {
  test('B6: kvprov gets Stop after every other bundle, and the hook runs in between with kvprov alive', async (t) => {
    const seen: {
      kvprovAlive: boolean;
      kvprovEvents: string[];
      others: string[][];
    }[] = [];
    const env = await setupSupervisor(
      t,
      tier,
      {},
      {
        ...kvComposition,
        beforeBackendsStop: async () => {
          seen.push({
            kvprovAlive: env.log.pidsOf('kvprov').every(isAlive),
            kvprovEvents: env.log.eventsOf('kvprov'),
            others: ['alpha', 'core'].map((id) => env.log.eventsOf(id)),
          });
        },
      },
    );

    await within(env.supervisor.boot(), 'the boot');
    await within(env.supervisor.shutdown(), 'the shutdown');

    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.kvprovAlive, true);
    assert.ok(!seen[0]?.kvprovEvents.includes('deactivate'));
    assert.ok(
      seen[0]?.others.every((events) => events.includes('deactivated')),
    );

    const events = env.log.events();
    const stopAt = indexIn(events, 'kvprov deactivate');

    assert.ok(indexIn(events, 'alpha deactivated') < stopAt);
    assert.ok(indexIn(events, 'core deactivated') < stopAt);
  });

  test('B7: a rejecting hook is logged with console.warn and ignored; kvprov still stops', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    let calls = 0;
    const env = await setupSupervisor(
      t,
      tier,
      {},
      {
        ...kvComposition,
        beforeBackendsStop: async () => {
          calls += 1;
          throw new Error('fixture stop failed');
        },
      },
    );

    await within(env.supervisor.boot(), 'the boot');
    await within(env.supervisor.shutdown(), 'the shutdown');

    assert.equal(calls, 1);
    assert.ok(env.log.pidsOf('kvprov').every((pid) => !isAlive(pid)));
    assert.deepEqual(
      warn.mock.calls.map(({ arguments: args }) => args),
      [['beforeBackendsStop failed', { message: 'fixture stop failed' }]],
    );
  });

  test('B7: a hook that hangs past the deadline does not hold the shutdown; kvprov is stopped or killed', async (t) => {
    let calls = 0;
    const env = await setupSupervisor(
      t,
      tier,
      {},
      {
        ...kvComposition,
        beforeBackendsStop: () => {
          calls += 1;

          return new Promise<void>(() => {});
        },
      },
    );

    await within(env.supervisor.boot(), 'the boot');
    await within(
      env.supervisor.shutdown(Date.now() + 1_000),
      'the shutdown',
      3_000,
    );

    assert.equal(calls, 1);
    assert.ok(env.log.pidsOf('kvprov').every((pid) => !isAlive(pid)));
  });

  test('B8: without a storage.kv/v1 or storage/v2 provider there is no tier: no gate, and the shutdown levels are as before', async (t) => {
    let calls = 0;
    const env = await setupSupervisor(
      t,
      {
        backend: {
          mode: 'serve-storage-identity',
          provides: ['storage.backend/v1@1.0.0'],
        },
        alpha,
        beta: { mode: 'alive', requires: ['storage.backend/v1@^1.0.0'] },
      },
      {},
      {
        coreRequires: ['storage.backend/v1@^1.0.0'],
        providers: { 'storage.backend/v1': 'backend' },
        afterBackends: async () => {
          calls += 1;
        },
      },
    );

    await within(env.supervisor.boot(), 'the boot');

    assert.equal(calls, 0);
    assert.deepEqual(
      ['backend', 'alpha', 'beta', 'core'].map((id) =>
        env.diagnostics.state(id),
      ),
      ['active', 'active', 'active', 'active'],
    );

    await within(env.supervisor.shutdown(), 'the shutdown');

    // Today's levels: beta (which requires backend) first, then backend,
    // alpha and core together.
    const events = env.log.events();

    assert.ok(
      indexIn(events, 'beta deactivated') <
        indexIn(events, 'backend deactivate'),
    );
    assert.ok(
      indexIn(events, 'beta deactivated') < indexIn(events, 'core deactivate'),
    );
  });
});
