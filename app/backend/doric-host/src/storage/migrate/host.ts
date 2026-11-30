// The migration's check that no host uses the store (spec "Persisted data",
// "Beside a running host"; plan Q14). A host commits
// `doric/("meta","host")` every 15 seconds and deletes it in a clean stop.

import type { HostHeartbeat } from 'bundle/platform';

/** A heartbeat younger than this, in milliseconds, means a host uses the store. */
export const heartbeatFresh = 60_000;

/** What `copy` does with a heartbeat it found. */
export interface HostCheck {
  /** True: `copy` exits 2 with `line` and writes nothing. False: it prints `line` and goes on. */
  readonly refuse: boolean;
  /**
   * When `refuse` is true, the stderr message
   * `A Doric host is using this store (last seen <n> s ago on <hostname>); stop it first.`
   * Otherwise the report line
   * `ignored a stale host heartbeat: last seen <n> s ago on <hostname>`.
   */
  readonly line: string;
}

/**
 * Judges the heartbeat `copy` read at its step 1.
 * - It returns `undefined` when `heartbeat` is `undefined` (no host, or one
 *   that stopped cleanly).
 * - Otherwise it returns `refuse: now - heartbeatAt < heartbeatFresh`.
 *
 * `<n>` is `max(0, Math.floor((now - heartbeatAt) / 1000))`, in decimal: a
 * heartbeat 59,999 ms old reads `59 s` and refuses, and one 60,000 ms old
 * reads `60 s` and does not. `<hostname>` is `heartbeat.hostname` as stored.
 * `now` is epoch milliseconds. Pure and total.
 */
export const hostInUse = (
  heartbeat: HostHeartbeat | undefined,
  now: number,
): HostCheck | undefined => {
  if (heartbeat === undefined) return undefined;

  const age = now - heartbeat.heartbeatAt;
  const seen = `last seen ${Math.max(0, Math.floor(age / 1000))} s ago on ${heartbeat.hostname}`;

  return age < heartbeatFresh
    ? {
        refuse: true,
        line: `A Doric host is using this store (${seen}); stop it first.`,
      }
    : { refuse: false, line: `ignored a stale host heartbeat: ${seen}` };
};
