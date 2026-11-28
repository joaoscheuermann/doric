// The backends tier (spec `docs/designs/grpc-processes.md`, section 7; S83):
// the scheduled foundation bundles that provide `storage.kv/v1` or
// `storage/v2`, and the gate `SupervisorOptions.afterBackends` holds closed
// at the boot until every tier bundle is active and the hook resolved.

import type { ResolvedEnvironment } from '../../runtime/catalog.js';

/** The contracts whose providers make the backends tier. */
const backendContracts: readonly string[] = ['storage.kv/v1', 'storage/v2'];

/**
 * The backends tier of `resolved`: its `scheduled` entries of phase
 * `foundation` that provide `storage.kv/v1` or `storage/v2` in
 * `resolved.contracts`.
 */
export const backendsTier = (
  resolved: ResolvedEnvironment,
): ReadonlySet<string> => {
  const providers = new Set(
    resolved.contracts
      .filter(({ id }) => backendContracts.includes(id))
      .flatMap(({ providers }) => providers.map(({ bundleId }) => bundleId)),
  );

  return new Set(
    resolved.entries
      .filter(
        ({ id, state, phase }) =>
          state === 'scheduled' && phase === 'foundation' && providers.has(id),
      )
      .map(({ id }) => id),
  );
};

/** The boot's gate before the bundles outside the backends tier. */
export interface BackendsGate {
  /** Resolves when the gate opens; never rejects. */
  readonly opened: Promise<void>;
  /**
   * Waits for every tier bundle's outcome, then runs `afterBackends` and
   * opens the gate. Opens it without the hook when there is no hook, the
   * tier is empty or a tier bundle is quarantined; returns without opening
   * it when `stopped` resolves first. Rejects with the hook's rejection, and
   * the gate then never opens.
   */
  run(): Promise<void>;
}

export const createBackendsGate = (options: {
  readonly tier: ReadonlySet<string>;
  readonly afterBackends: (() => Promise<void>) | undefined;
  /** The boot outcome of a tier bundle. */
  readonly outcome: (bundleId: string) => Promise<'active' | 'quarantined'>;
  /** Resolves when the shutdown starts. */
  readonly stopped: Promise<void>;
}): BackendsGate => {
  const { tier, afterBackends, outcome, stopped } = options;
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });

  if (afterBackends === undefined || tier.size === 0) {
    open();

    return { opened, run: () => Promise.resolve() };
  }

  return {
    opened,
    run: async () => {
      const outcomes = await Promise.race([
        Promise.all([...tier].map(outcome)),
        stopped.then(() => undefined),
      ]);

      if (outcomes === undefined) {
        return;
      }

      if (outcomes.every((result) => result === 'active')) {
        await afterBackends();
      }

      open();
    },
  };
};
