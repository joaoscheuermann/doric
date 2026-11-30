// `runtime`'s host part over the router (phase 3, slice S46a): its routed
// services and the steps that bind them to the instance. S46b adds
// `runtime.threads/v1` and the generation handover.

import type { ServiceImpl } from '@connectrpc/connect';
import { ContractError, callOf } from 'bundle/contracts';
import type { EventSinkService } from 'bundle/contracts/gen/doric/events/v1/events_pb.js';
import { OnHostStopHookInputSchema } from 'bundle/contracts/gen/doric/platform/app/hooks/v1/hooks_pb.js';
import { type HookHandlers, type HostContext, onHostStart } from 'bundle/host';

import type { SessionService } from '../contracts/gen/doric/executor/session/v1/session_pb.js';
import type { AttachmentsService } from '../contracts/gen/doric/runtime/attachments/v1/attachments_pb.js';
import type { LeaseService } from '../contracts/gen/doric/runtime/lease/v1/lease_pb.js';
import type { ThreadsService } from '../contracts/gen/doric/runtime/threads/v1/threads_pb.js';
import type { UsageService } from '../contracts/gen/doric/runtime/usage/v1/usage_pb.js';
import type { RuntimeService } from '../contracts/gen/doric/runtime/v2/runtime_pb.js';
import type { WorkspaceService } from '../contracts/gen/doric/runtime/workspace/v1/workspace_pb.js';
import { appendThreadEvent } from './appends.js';
import { createRuntimeCore, type RuntimeCore, runtimeStores } from './core.js';
import type { ArchiveSchedule } from './domain/archiver.js';
import type { Bindings } from './domain/bindings.js';
import { createNotices } from './domain/notices.js';
import { createExecutorSessions } from './executor-sessions.js';
import {
  routedPorts,
  routedRegistrations,
  routedRuntimeHooks,
} from './routed.js';
import { routedExecutor } from './routed-executor.js';
import { routedAttachmentsService } from './rpc/attachments.js';
import { detached, routed, SHUTTING_DOWN } from './rpc/errors.js';
import { installRoutedHandover } from './rpc/handover.js';
import { routedLeaseService } from './rpc/lease.js';
import { routedRuntimeService } from './rpc/runtime.js';
import { routedSessionService } from './rpc/session.js';
import { routedThreadsService } from './rpc/threads.js';
import { routedUsageService } from './rpc/usage.js';
import { routedWorkspaceService } from './rpc/workspace.js';
import { createThreadSessions } from './sessions.js';

/**
 * Each routed service by name, for `main.ts`'s static list (S48). S46b adds
 * `threads`; S47 `lease`, `workspace`; S48 `session`.
 */
export interface RuntimeImplementations {
  readonly runtime: ServiceImpl<typeof RuntimeService>;
  readonly attachments: ServiceImpl<typeof AttachmentsService>;
  readonly usage: ServiceImpl<typeof UsageService>;
  /** `runtime.threads/v1`. */
  readonly threads: ServiceImpl<typeof ThreadsService>;
  /** `runtime.lease/v1` (S47a). */
  readonly lease: ServiceImpl<typeof LeaseService>;
  /** `runtime.workspace/v1` (S47b). */
  readonly workspace: ServiceImpl<typeof WorkspaceService>;
  /** `executor.session/v1` (S48). */
  readonly session: ServiceImpl<typeof SessionService>;
  /**
   * `events/v1`'s `EventSinkService` (S84): the rows other bundles append
   * to a Thread's log, through `appendThreadEvent` over the activated
   * storage and Thread store. `unavailable` before `activate` resolved.
   */
  readonly eventSink: ServiceImpl<typeof EventSinkService>;
}

export interface RuntimeServicesOptions {
  /** Test hooks, as `createRuntimeCore` takes them. */
  readonly bindings?: Bindings;
  readonly archiveSchedule?: ArchiveSchedule;
  /** Tests only: `routedExecutor`'s `cancelGraceMs`. */
  readonly executorCancelGraceMs?: number;
}

/** runtime's routed services and the steps that bind them to the instance. */
export interface RuntimeServices {
  /**
   * Built at load with no I/O.
   * - Before `activate` resolved, every RPC fails with `unavailable`.
   * - After `deactivate`, every RPC fails as the disposed domain does
   *   (`shutting_down` for mutations).
   * - Each RPC keeps today's method's semantics: the request is `decode`d
   *   and parsed with today's input schema (`runtimeMethods.<m>.input`, built
   *   as today's tuple where the kernel takes one), so `invalid_input` issues
   *   match 1.x.
   * - The domain is called with `callOf(context)`.
   * - The answer is `encode`d with `runtimeOneofs`.
   * - Failures pass through `routedError`.
   */
  readonly implementations: RuntimeImplementations;
  /**
   * From `BundleDefinition.activate`:
   * 1. `routedRegistrations(context)` (awaited; its refusal rejects).
   * 2. `routedRuntimeHooks(context)`; `defined` is not awaited, and a failure
   *    is logged at `warn`.
   * 3. `routedPorts`, `runtimeStores(storage, ports,
   *    notices.publisher.event)`, then `createRuntimeCore`; from then on
   *    `eventSink` serves `appendThreadEvent(storage, threads)`.
   * 4. (No hook: since S84 the rows other bundles append arrive through
   *    `EventSinkService`, which `core` calls.)
   * 5. `onHostStart(hooks, context, step)`. The step, under the run's call,
   *    does `stage('workspace_reconciliation')`, `log('info', 'Reconciling
   *    persisted projects and threads')`, `lifecycle.recover()`, then
   *    `log('info', 'Workspace reconciled', {interruptedThreads,
   *    interruptedProjects})`. A failure fails the start (sequence hook).
   * 6. `hooks.register(context, OnHostStopHookInputSchema, () =>
   *    lifecycle.dispose())`, after `sessions.endAll(shutting_down)` (S47b).
   * 7. `installRoutedHandover(context, lifecycle)` (S46b), whose `drain` ends
   *    every session the same way first (S47b).
   * 8. `context.instances.onGone((instance) =>
   *    sessions.dropInstance(instance))` (S47b).
   * The RPCs are served once steps 1–3 are done. Steps 5–6 are awaited too;
   * a refusal rejects `activate`. Throws a `TypeError` on a second call.
   */
  activate(context: HostContext, hooks: HookHandlers): Promise<void>;
  /**
   * From `BundleDefinition.deactivate`: removes the `onGone` handler,
   * `sessions.endAll(shutting_down)`, then `lifecycle.dispose()`
   * (idempotent) and the core's cleanup. Never rejects.
   */
  deactivate(): Promise<void>;
}

/** Builds the routed services. No I/O; never throws. One per process; tests make one per router. */
export const createRuntimeServices = (
  options: RuntimeServicesOptions,
): RuntimeServices => {
  let activated = false;
  /** The core `activate` built; the RPCs are served once it is set. */
  let bound: RuntimeCore | undefined;
  /** The activated instance's log, for what `deactivate` cannot report. */
  let log: HostContext['log'] | undefined;
  /** Removes the generation handover's handlers (step 7). */
  let removeHandover: (() => void) | undefined;
  /** Removes the `onGone` handler that drops a gone instance's sessions (step 8). */
  let removeGone: (() => void) | undefined;
  /** The Thread sessions `runtime.workspace/v1` opens (S47b); empty until then. */
  const sessions = createThreadSessions();
  /** The executor sessions of running `executor/v1` calls (S48b). */
  const executorSessions = createExecutorSessions();
  /** `appendThreadEvent` over the activated stores; set in step 3. */
  let append: ReturnType<typeof appendThreadEvent> | undefined;
  const core = (): RuntimeCore => {
    if (bound === undefined)
      throw new ContractError('unavailable', 'runtime is not activated.');
    return bound;
  };
  /** Ends every open session, its stream failing `shutting_down`: before a Project lock is taken. */
  const endSessions = () =>
    sessions.endAll(
      new ContractError(SHUTTING_DOWN, 'Doric is shutting down.'),
    );

  return {
    implementations: {
      runtime: routedRuntimeService(core),
      attachments: routedAttachmentsService(core),
      usage: routedUsageService(core),
      threads: routedThreadsService(core),
      lease: routedLeaseService(core, sessions),
      workspace: routedWorkspaceService(core, sessions, () => log),
      session: routedSessionService(executorSessions),
      eventSink: {
        append: (request, context) =>
          routed(async () => {
            const sink = append;
            if (sink === undefined)
              throw new ContractError(
                'unavailable',
                'runtime is not activated.',
              );
            const call = callOf(context);
            await detached(() => sink(request, call));
            return {};
          }),
      },
    },
    activate: async (context, hooks) => {
      if (activated) throw new TypeError('runtime is already activated.');
      activated = true;
      log = context.log;

      const { storage } = await routedRegistrations(context);
      const runtimeHooks = routedRuntimeHooks(context);
      runtimeHooks.defined.catch((error: unknown) => {
        context.log.warn('runtime.hooks/v1 could not be defined', {
          err: error,
        });
      });
      const ports = routedPorts(
        context,
        storage,
        runtimeHooks.hooks,
        routedExecutor(
          context,
          executorSessions,
          options.executorCancelGraceMs === undefined
            ? {}
            : { cancelGraceMs: options.executorCancelGraceMs },
        ),
      );
      const notices = createNotices(ports.log);
      const stores = runtimeStores(storage, ports, notices.publisher.event);
      const runtime = createRuntimeCore({
        ...stores,
        ports,
        notices,
        ...(options.bindings === undefined
          ? {}
          : { bindings: options.bindings }),
        ...(options.archiveSchedule === undefined
          ? {}
          : { archiveSchedule: options.archiveSchedule }),
      });
      bound = runtime;
      append = appendThreadEvent(storage, stores.threads);
      await onHostStart(hooks, context, async (startup) => {
        await startup.stage('workspace_reconciliation');
        await startup.log('info', 'Reconciling persisted projects and threads');
        const { interruptedThreads, interruptedProjects } = await detached(() =>
          runtime.lifecycle.recover(),
        );
        await startup.log('info', 'Workspace reconciled', {
          interruptedThreads,
          interruptedProjects,
        });
      });
      await hooks.register(context, OnHostStopHookInputSchema, async () => {
        // Running prompts are suspended while their tool bundles are active.
        endSessions();
        await detached(() => runtime.lifecycle.dispose());
      });
      removeHandover = installRoutedHandover(context, {
        ...runtime.lifecycle,
        drain: (released) => {
          endSessions();
          return runtime.lifecycle.drain(released);
        },
      });
      removeGone = context.instances.onGone((instance) =>
        sessions.dropInstance(instance),
      );
    },
    deactivate: async () => {
      if (bound === undefined) return;
      removeHandover?.();
      removeHandover = undefined;
      removeGone?.();
      removeGone = undefined;
      endSessions();
      try {
        await bound.lifecycle.dispose();
        await bound.service.dispose();
      } catch (error) {
        log?.warn('runtime could not be disposed', { err: error });
      }
    },
  };
};
