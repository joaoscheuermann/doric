// A host part's `main.ts` whose behavior the test picks by its arguments:
// `node main.js <mode> [log] [ms] [count]`. `tests/platform/supervisor.test.ts`,
// `crash.test.ts` and `shutdown.test.ts` give each bundle its own arguments
// through `commandOf` (spec `docs/designs/grpc-processes.md`, section 7, A64)
// and read the log, a file of lines `<bundleId> <event> <pid>` appended in
// the order they happen. Every process logs `start`, then
// `as-<generation>.<incarnation>`; an activated one logs `deactivate` and
// `deactivated` around its deactivation.
//
// Modes:
// - `alive`: activates at once;
// - `slow-activate`: activation takes `ms`;
// - `activate-fails`: activation throws `fixture activation failed`;
// - `freeze-after-active`: activates, then blocks its event loop forever;
// - `exit-before-hello`: exits with code 3 before it connects;
// - `never-hello`: never connects, and ignores `SIGTERM`;
// - `delay-hello`: connects `ms` after its start;
// - `wrong-instance`: says Hello with a generation that is not its own;
// - `crash-after-active`: activates, then logs `crash` and exits with code 5
//   `ms` later, while the bundle's processes so far (its `start` lines) are at
//   most `count` (unlimited when `count` is absent);
// - `crash-in-activate`: logs `crash` and exits with code 5 during its
//   activation, while its processes so far are at most `count` (unlimited
//   when absent); otherwise activates at once;
// - `serve-settings`: serves `settings/v1`'s `Register`, which answers
//   `registered <id>`;
// - `crash-in-call`: serves `Register`, which logs `call`, then logs `crash`
//   and exits with code 5 50 ms later without answering;
// - `call-provider`: activates, then calls `settings/v1`'s `Register` and logs
//   `call-ok` or `call-failed:<Doric code>`;
// - `call-in-deactivate`: its deactivation calls `Register` and logs
//   `deactivate-call-ok` or `deactivate-call-failed:<Doric code>`;
// - `ignore-stop`: its deactivation never ends, so it never answers `Stop`;
// - `generations`: logs each `GenerationChanged` as
//   `changed:<event>:<generation>.<incarnation>` of its subject and each
//   `PeerSignal` as `signal:<topic>:<generation>.<incarnation>` of its
//   sender (`generations-unavailable` when `context.generations` throws);
//   when the `activated` frame is about itself and its generation is above
//   1, sends `Signal { topic: "hello" }`. Serves `Register`, which logs
//   `call`, waits `ms`, logs `answered` and answers `g<generation>`, or logs
//   `cancelled` and fails when the call is cancelled first;
// - `generations-held`: as `generations`, but `Register` holds its answer
//   until the log holds a line `test answer <anything>`, written by the
//   test, instead of for `ms`;
// - `hold-on-drain`: as `generations`, and its `draining` handler, for
//   itself, takes a `doric.generation/v1` hold (`held`) before it returns
//   and releases it `ms` later (`released`);
// - `call-repeat`: `count` times (1 when absent), one after the other, waits
//   `ms` and calls `Register`, then logs `call-ok:<registrationId>` or
//   `call-failed:<Doric code>`;
// - `call-on-trigger`: as `call-repeat` with a `count` of 1, then waits until
//   the log holds a line `test call <anything>`, written by the test, and
//   calls `Register` once more, logging the same way;
// - `serve-models`: serves `models/v1`'s `Kind`, which logs `call`, waits
//   `ms`, logs `answered` and answers the kind `{ id: <request id>, label:
//   "g<generation>" }`;
// - `http-prefix`: speaks the control protocol itself, since the SDK always
//   reports `httpPort: 0`: serves an HTTP prefix on its own `http.Server`
//   bound to `127.0.0.1:0` and reports its port in the Hello's `httpPort`.
//   A request logs `request`, waits `ms` and answers 200 with the body
//   `g<generation> <method> <url>`; an `upgrade` answers `101`, writes
//   `g<generation>:` and the `head`, then echoes every chunk it reads
//   prefixed with `g<generation>:`. Activates at once, acknowledges every
//   `GenerationChanged`, answers `HealthCheck`, and on `Stop` answers
//   `StopResult`, logs `stopped` and exits 0;
// - `http-server`: answers requests and upgrades as `http-prefix` does, but
//   through `runBundle`'s `httpServer` (the SDK binds it and reports its
//   port);
// - `serve-demo`: serves `demo.v1.DemoService` of `demoFile` (`demo/v1`,
//   `Watch` resumable): `Echo` answers `g<generation>:<text>`; `Watch` logs
//   `watch:<text>`, sends the snapshot `g<generation>:snapshot:<text>` and
//   stays open until the call is cancelled;
// - `serve-api-demo`: serves `doric.api.demo.v1.DemoService` of `demoFile`
//   (`api.demo/v1`, a public API contract): `Echo` and `Hidden` (no
//   `expose`) each log `<method>:<caller bundle id>` (`echo:doric`) and
//   answer `g<generation>:<text>`;
// - `watch-demo`: activates, then opens `demo.v1.DemoService`'s `Watch`
//   `{ text: "h" }` through `context.services.use` with the `resume` request
//   `after-<last item's text>`, and logs each item as `item:<text>`, then
//   `watch-ended` or `watch-failed:<Doric code>`;
// - `describe-platform`: activates, then calls, through
//   `context.services.use`, `doric.bundle/v1`'s `Describe`, logging
//   `bundle:<bundleId>:<version>:<generation>:<environment>`;
//   `doric.catalog/v1`'s `Get`, logging `catalog:<generation>:<bundle ids,
//   comma-separated, in order>` and `storage:<hostId>:<storageGeneration>`
//   or `storage:none`; and `doric.diagnostics/v1`'s `Get`, logging
//   `diagnostics:<mode>:<generation>`. A failed call logs
//   `<bundle|catalog|diagnostics>-failed:<Doric code>`; `described` follows
//   the three;
// - `read-descriptors`: activates, then reads `doric.catalog/v1`'s
//   `Descriptors` twice through `context.services.use`; for each read it
//   logs `descriptors-chunks:<each item's chunk size, comma-separated>`,
//   `descriptors-sha256:<hex SHA-256 of the concatenated chunks>` and
//   `descriptors-files:<the set's file names, comma-separated, in order>`,
//   or `descriptors-failed:<Doric code>`; `descriptors-read` follows both;
// - `serve-storage-identity`: serves `storage.backend/v1`'s `Identity` only,
//   which logs `identity:<caller bundle id>` and answers the identity
//   `{ hostId: fixtureHostId, storageGeneration: 3 }`;
// - `identity-fails`: serves `Identity` only, which logs
//   `identity:<caller bundle id>` and fails with `limit_exceeded`, message
//   `fixture identity failed`;
// - `serve-kv-empty`: serves `storage.kv/v1`'s `KvService` as an empty
//   store: `Get` logs `kv-get:<caller bundle id>` and answers each key
//   absent (no value, version 0); `Commit` reads its items, logs
//   `kv-commit:<caller bundle id>` and answers position 1;
// - `kv-fails`: as `serve-kv-empty`, but `Get` fails with `internal`,
//   message `fixture kv failed`, after its log line;
// - `serve-hooks`: a minimal `hooks/v1` (for `core`): `Define` logs
//   `define:<bundleId>/<generation>/<incarnation>` of its stamped caller,
//   refuses a `doric.*` contract from any caller but `doric` with
//   `not_owner`, and answers the same id for the same contract and stamped
//   caller, a new one otherwise; `Register` logs `register:<bundleId>:<hook>`;
//   `Run` logs `run:<bundleId>/<generation>/<incarnation>:<hook>`, answers
//   `not_owner` unless the caller's bundle defined the contract, then calls
//   each registered handler's `HookHandlerService.Handle` in turn (by
//   `order`, the unordered last, then registration order) and fails with the
//   first handler failure's code;
// - `start-step`: registers an `onHostStartHook` handler (`onHostStart`)
//   whose step stages `fixture_step`, logs `info` `fixture step` with the
//   fields `{ bundleId, count: 2 }`, then stages `''` and logs
//   `invalid-stage:<Doric code>` (or `invalid-stage:accepted`), and logs
//   `step-ran`;
// - `start-step-fails`: registers an `onHostStartHook` handler with order 1
//   whose step logs `step-failed` and fails with `limit_exceeded`, message
//   `fixture step failed`;
// - `log-exit`: activates, logs `count` records `record <i>` (`{ index: i }`)
//   through `context.log`, then calls `process.exit(0)`;
// - `log-uncaught`: activates, logs `before the throw`, then throws
//   `fixture uncaught` from a timer;
// - `log-rejection`: activates, logs `before the rejection`, then leaves a
//   promise rejected with `fixture rejection` unhandled;
// - `log-sigterm`: keeps no `SIGTERM` handler of its own; activates, logs
//   `count` records `record <i>` and runs until a signal ends it.
//
// Every mode but `log-sigterm` ignores `SIGTERM`, so only `SIGKILL` ends one
// that does not exit by itself.

import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  create,
  fromBinary,
  fromJson,
  type MessageInitShape,
} from '@bufbuild/protobuf';
import { FileDescriptorSetSchema, ValueSchema } from '@bufbuild/protobuf/wkt';
import {
  ConnectError,
  createClient,
  type HandlerContext,
  type ServiceImpl,
} from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';

import { ContractError } from '../../../src/contracts/error.js';
import {
  HookHandlerService,
  HooksService,
} from '../../../src/contracts/gen/doric/hooks/v1/hooks_pb.js';
import { ModelsService } from '../../../src/contracts/gen/doric/models/v1/models_pb.js';
import { BundleService } from '../../../src/contracts/gen/doric/platform/bundle/v1/bundle_pb.js';
import { CatalogService } from '../../../src/contracts/gen/doric/platform/catalog/v1/catalog_pb.js';
import { DiagnosticsService } from '../../../src/contracts/gen/doric/platform/diagnostics/v1/diagnostics_pb.js';
import { GenerationService } from '../../../src/contracts/gen/doric/platform/generation/v1/generation_pb.js';
import {
  BundleHostService,
  type ConnectRequest,
  ConnectRequestSchema,
} from '../../../src/contracts/gen/doric/platform/v1/control_pb.js';
import { SettingsService } from '../../../src/contracts/gen/doric/settings/v1/settings_pb.js';
import { BackendService } from '../../../src/contracts/gen/doric/storage/backend/v1/backend_pb.js';
import { KvService } from '../../../src/contracts/gen/doric/storage/kv/v1/kv_pb.js';
import { callOf } from '../../../src/contracts/metadata.js';
import { fromConnectError } from '../../../src/contracts/status.js';
import { runBundle } from '../../../src/index.js';
import { createHookHandlers } from '../../../src/sdk/host/handlers.js';
import type { HostContext, ServiceEntry } from '../../../src/sdk/host/index.js';
import {
  type StampedCaller,
  stampedCallerOf,
} from '../../../src/sdk/host/registrations.js';
import { onHostStart } from '../../../src/sdk/host/start.js';
import {
  type DemoMessage,
  demoFile,
  serviceOf,
} from '../../support/demo-contract.js';

const [mode = 'alive', log, msText, countText] = process.argv.slice(2);
const ms = Number(msText ?? '0');
const count =
  countText === undefined || countText === ''
    ? Number.POSITIVE_INFINITY
    : Number(countText);
const bundleId = process.env.DORIC_BUNDLE_ID ?? 'unknown';

const record = (event: string): void => {
  if (log !== undefined && log !== '') {
    appendFileSync(log, `${bundleId} ${event} ${process.pid}\n`);
  }
};

/** How many processes of this bundle have started, this one included. */
const starts = (): number => {
  if (log === undefined || log === '') {
    return 1;
  }

  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith(`${bundleId} start `)).length;
};

const sleep = (delay: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, delay));

const crash = (): void => {
  record('crash');
  process.exit(5);
};

process.on('SIGTERM', () => {});
record('start');
record(
  `as-${process.env.DORIC_GENERATION ?? '?'}.${process.env.DORIC_INCARNATION ?? '?'}`,
);

const register = { id: 'acme.thing/v1', messageType: 'acme.Thing' };

/** The host id `serve-storage-identity` answers. */
const fixtureHostId = '6f1c2a4e-8b3d-4c5e-9f7a-1b2c3d4e5f60';

/** `g<generation>`, the tag of this process's answers. */
const generationTag = `g${process.env.DORIC_GENERATION ?? '?'}`;

/** `demo.v1.DemoService` of `demo/v1`, its `Watch` resumable. */
const DemoService = serviceOf(
  demoFile({ id: 'demo/v1', package: 'demo.v1', resumable: true }),
  'DemoService',
);

/** `doric.api.demo.v1.DemoService` of `api.demo/v1`. */
const ApiDemoService = serviceOf(
  demoFile({ id: 'api.demo/v1', package: 'doric.api.demo.v1' }),
  'DemoService',
);

/** `settings/v1`'s `Register` from `context`; logs `<prefix>-ok` or the failure. */
const callRegister = async (
  context: HostContext,
  prefix: string,
): Promise<void> => {
  try {
    await context.services.use(SettingsService).register(register);
    record(`${prefix}-ok`);
  } catch (error) {
    const { code } = fromConnectError(ConnectError.from(error));

    record(`${prefix}-failed:${code}`);
  }
};

/** `Register` from `context`; logs `call-ok:<registrationId>` or the failure. */
const callRepeatOnce = async (context: HostContext): Promise<void> => {
  try {
    const { registrationId } = await context.services
      .use(SettingsService)
      .register(register);

    record(`call-ok:${registrationId}`);
  } catch (error) {
    const { code } = fromConnectError(ConnectError.from(error));

    record(`call-failed:${code}`);
  }
};

/** Whether the test has written a line starting with `prefix` to the log. */
const triggered = (prefix = 'test call '): boolean =>
  log !== undefined &&
  log !== '' &&
  readFileSync(log, 'utf8')
    .split('\n')
    .some((line) => line.startsWith(prefix));

const settings = (
  implementation: Partial<ServiceImpl<typeof SettingsService>>,
): ServiceEntry =>
  [
    SettingsService,
    implementation as ServiceImpl<typeof SettingsService>,
  ] as ServiceEntry;

/** The handlers of the `generations` and `hold-on-drain` modes. */
function watchGenerations(context: HostContext, hold: boolean): void {
  const self = context.instance;
  const generation = context.services.use(GenerationService);

  try {
    context.generations.onChanged(async (change) => {
      record(
        `changed:${change.event}:${change.generation}.${change.incarnation}`,
      );

      const aboutSelf =
        change.generation === self.generation &&
        change.incarnation === self.incarnation;

      if (hold && aboutSelf && change.event === 'draining') {
        const { holdId } = await generation.hold({ key: 'fixture' });

        record('held');
        setTimeout(() => {
          void generation.release({ holdId }).then(() => record('released'));
        }, ms);
      }

      if (aboutSelf && change.event === 'activated' && self.generation > 1) {
        void generation.signal({
          topic: 'hello',
          payload: fromJson(ValueSchema, { generation: self.generation }),
        });
      }
    });
    context.generations.onSignal((signal) => {
      record(
        `signal:${signal.topic}:${signal.from.generation}.${signal.from.incarnation}`,
      );
    });
  } catch {
    record('generations-unavailable');
  }
}

const run = (
  activate: (context: HostContext) => Promise<void> | void,
  options: {
    readonly services?: readonly ServiceEntry[];
    readonly deactivate?: (context: HostContext) => Promise<void> | void;
    readonly httpServer?: http.Server;
  } = {},
): void => {
  runBundle({
    services: options.services ?? [],
    ...(options.httpServer === undefined
      ? {}
      : { httpServer: options.httpServer }),
    activate: async (context) => {
      record('activate');
      await activate(context);
      record('activated');
    },
    deactivate: async (context) => {
      record('deactivate');
      await options.deactivate?.(context);
      record('deactivated');
    },
  });
};

/** Logs `count` records `record <i>` through `context.log`. */
const logRecords = (context: HostContext): void => {
  for (let index = 0; index < count; index += 1) {
    context.log.info(`record ${index}`, { index });
  }
};

switch (mode) {
  case 'log-exit':
    run((context) => {
      logRecords(context);
      process.exit(0);
    });
    break;
  case 'log-uncaught':
    run((context) => {
      context.log.info('before the throw');
      setTimeout(() => {
        throw new Error('fixture uncaught');
      }, 0);
    });
    break;
  case 'log-rejection':
    run((context) => {
      context.log.info('before the rejection');
      setTimeout(() => {
        void Promise.reject(new Error('fixture rejection'));
      }, 0);
    });
    break;
  case 'log-sigterm':
    process.removeAllListeners('SIGTERM');
    run((context) => {
      logRecords(context);
      setInterval(() => {}, 1_000);
    });
    break;
  case 'exit-before-hello':
    process.exit(3);
    break;
  case 'never-hello':
    setInterval(() => {}, 1_000);
    break;
  case 'delay-hello':
    setTimeout(() => run(() => {}), ms);
    break;
  case 'wrong-instance':
    process.env.DORIC_GENERATION = String(
      Number(process.env.DORIC_GENERATION ?? '1') + 98,
    );
    run(() => {});
    break;
  case 'slow-activate':
    run(() => sleep(ms));
    break;
  case 'activate-fails':
    run(() => {
      throw new Error('fixture activation failed');
    });
    break;
  case 'freeze-after-active':
    run(() => {
      setTimeout(() => {
        record('freeze');
        for (;;) {
          // Blocks the event loop: no HealthReply is ever sent again.
        }
      }, 50);
    });
    break;
  case 'crash-after-active':
    run(() => {
      if (starts() <= count) {
        setTimeout(crash, ms);
      }
    });
    break;
  case 'crash-in-activate':
    run(async () => {
      if (starts() <= count) {
        await sleep(ms);
        crash();
      }
    });
    break;
  case 'serve-settings':
    run(() => {}, {
      services: [
        settings({
          register: (request) => ({
            registrationId: `registered ${request.id}`,
          }),
        }),
      ],
    });
    break;
  case 'crash-in-call':
    run(() => {}, {
      services: [
        settings({
          register: async () => {
            record('call');
            await sleep(50);
            crash();

            return { registrationId: 'never' };
          },
        }),
      ],
    });
    break;
  case 'call-provider':
    run((context) => {
      setTimeout(() => void callRegister(context, 'call'), ms);
    });
    break;
  case 'call-in-deactivate':
    run(() => {}, {
      deactivate: (context) => callRegister(context, 'deactivate-call'),
    });
    break;
  case 'ignore-stop':
    run(() => {}, { deactivate: () => new Promise<void>(() => {}) });
    break;
  case 'generations':
  case 'generations-held':
  case 'hold-on-drain':
    run((context) => watchGenerations(context, mode === 'hold-on-drain'), {
      services: [
        settings({
          register: async (_request, handler) => {
            record('call');

            const cancelled = await new Promise<boolean>((resolve) => {
              const timer =
                mode === 'generations-held'
                  ? setInterval(() => {
                      if (triggered('test answer ')) {
                        clearInterval(timer);
                        resolve(false);
                      }
                    }, 20)
                  : setTimeout(() => resolve(false), ms);

              handler.signal.addEventListener('abort', () => {
                clearTimeout(timer);
                clearInterval(timer);
                resolve(true);
              });
            });

            if (cancelled) {
              record('cancelled');
              throw new Error('cancelled');
            }

            record('answered');

            return {
              registrationId: `g${process.env.DORIC_GENERATION ?? '?'}`,
            };
          },
        }),
      ],
    });
    break;
  case 'call-repeat':
    run((context) => {
      void (async () => {
        const times = Number.isFinite(count) ? count : 1;

        for (let index = 0; index < times; index += 1) {
          await sleep(ms);
          await callRepeatOnce(context);
        }
      })();
    });
    break;
  case 'call-on-trigger':
    run((context) => {
      void (async () => {
        await sleep(ms);
        await callRepeatOnce(context);

        while (!triggered()) {
          await sleep(20);
        }

        await callRepeatOnce(context);
      })();
    });
    break;
  case 'serve-models':
    run(() => {}, {
      services: [
        [
          ModelsService,
          {
            kind: async (request: { id: string }) => {
              record('call');
              await sleep(ms);
              record('answered');

              return {
                modelKindDescriptor: {
                  id: request.id,
                  label: `g${process.env.DORIC_GENERATION ?? '?'}`,
                },
              };
            },
          } as unknown as ServiceImpl<typeof ModelsService>,
        ] as ServiceEntry,
      ],
    });
    break;
  case 'http-prefix':
    void servePrefix();
    break;
  case 'http-server':
    run(() => {}, { httpServer: prefixServer() });
    break;
  case 'serve-demo':
    run(() => {}, {
      services: [
        [
          DemoService,
          {
            echo: (request: DemoMessage) => ({
              text: `${generationTag}:${request.text}`,
            }),
            watch: async function* (
              request: DemoMessage,
              handler: { readonly signal: AbortSignal },
            ) {
              record(`watch:${request.text}`);
              yield { text: `${generationTag}:snapshot:${request.text}` };
              await new Promise<void>((resolve) => {
                if (handler.signal.aborted) {
                  resolve();
                }

                handler.signal.addEventListener('abort', () => resolve());
              });
            },
          } as unknown as ServiceImpl<typeof DemoService>,
        ] as ServiceEntry,
      ],
    });
    break;
  case 'serve-api-demo': {
    const answer =
      (name: string) => (request: DemoMessage, context: HandlerContext) => {
        record(`${name}:${callOf(context).caller.bundleId}`);

        return { text: `${generationTag}:${request.text}` };
      };

    run(() => {}, {
      services: [
        [
          ApiDemoService,
          { echo: answer('echo'), hidden: answer('hidden') },
        ] as unknown as ServiceEntry,
      ],
    });
    break;
  }
  case 'watch-demo':
    run((context) => {
      const resume = {
        watch: (last: DemoMessage) => ({ text: `after-${last.text}` }),
      };
      const client = context.services.use(DemoService, {
        resume,
      }) as unknown as {
        watch(request: DemoMessage): AsyncIterable<DemoMessage>;
      };

      void (async () => {
        try {
          for await (const item of client.watch({ text: 'h' })) {
            record(`item:${item.text}`);
          }

          record('watch-ended');
        } catch (error) {
          const { code } = fromConnectError(ConnectError.from(error));

          record(`watch-failed:${code}`);
        }
      })();
    });
    break;
  case 'describe-platform':
    run((context) => {
      void describePlatform(context);
    });
    break;
  case 'read-descriptors':
    run((context) => {
      void readDescriptors(context);
    });
    break;
  case 'serve-storage-identity':
  case 'identity-fails':
    run(() => {}, {
      services: [
        [
          BackendService,
          {
            identity: (_request: unknown, context: HandlerContext) => {
              record(`identity:${callOf(context).caller.bundleId}`);

              if (mode === 'identity-fails') {
                throw new ContractError(
                  'limit_exceeded',
                  'fixture identity failed',
                );
              }

              return {
                storageIdentity: {
                  hostId: fixtureHostId,
                  storageGeneration: 3,
                },
              };
            },
          } as unknown as ServiceImpl<typeof BackendService>,
        ] as ServiceEntry,
      ],
    });
    break;
  case 'serve-kv-empty':
  case 'kv-fails':
    run(() => {}, {
      services: [
        [
          KvService,
          {
            get: async function* (
              request: { keys: Uint8Array[] },
              context: HandlerContext,
            ) {
              record(`kv-get:${callOf(context).caller.bundleId}`);

              if (mode === 'kv-fails') {
                throw new ContractError('internal', 'fixture kv failed');
              }

              for (const key of request.keys) {
                yield { key, version: 0 };
              }
            },
            commit: async (
              requests: AsyncIterable<unknown>,
              context: HandlerContext,
            ) => {
              for await (const _ of requests) {
                // Reads every item; the store keeps nothing.
              }

              record(`kv-commit:${callOf(context).caller.bundleId}`);

              return { position: 1 };
            },
          } as unknown as ServiceImpl<typeof KvService>,
        ] as ServiceEntry,
      ],
    });
    break;
  case 'serve-hooks':
    serveHooks();
    break;
  case 'start-step':
  case 'start-step-fails':
    startStep(mode === 'start-step-fails');
    break;
  default:
    run(() => {});
}

/** The Doric code of a failed call. */
function codeOf(error: unknown): string {
  return error instanceof ContractError
    ? error.code
    : fromConnectError(ConnectError.from(error)).code;
}

/** `<bundleId>/<generation>/<incarnation>` of a stamped caller. */
function keyOf(caller: StampedCaller): string {
  return `${caller.bundleId}/${caller.generation}/${caller.incarnation}`;
}

/** The `serve-hooks` mode: a minimal `hooks/v1`. */
function serveHooks(): void {
  let host: HostContext | undefined;
  let next = 0;
  const definitions = new Map<
    string,
    { readonly owner: StampedCaller; readonly id: string }
  >();
  const registrations: {
    readonly contract: string;
    readonly hook: string;
    readonly target: string;
    readonly order: number;
    readonly index: number;
  }[] = [];
  const implementation = {
    define: (request: { contract: string }, context: HandlerContext) => {
      const caller = stampedCallerOf(context);

      record(`define:${keyOf(caller)}`);

      if (request.contract.startsWith('doric.') && caller.bundleId !== 'doric') {
        throw new ContractError(
          'not_owner',
          `Bundle ${caller.bundleId} does not provide ${request.contract}.`,
        );
      }

      const known = definitions.get(request.contract);

      if (known !== undefined && keyOf(known.owner) === keyOf(caller)) {
        return { registrationId: known.id };
      }

      next += 1;

      const id = `d${next}`;

      definitions.set(request.contract, { owner: caller, id });

      return { registrationId: id };
    },
    register: (
      request: { contract: string; hook: string; order?: number },
      context: HandlerContext,
    ) => {
      const caller = stampedCallerOf(context);

      next += 1;
      registrations.push({
        contract: request.contract,
        hook: request.hook,
        target: keyOf(caller),
        order: request.order ?? Number.POSITIVE_INFINITY,
        index: next,
      });
      record(`register:${caller.bundleId}:${request.hook}`);

      return { registrationId: `r${next}` };
    },
    run: async (
      request: { contract: string; hook: string; input?: unknown },
      context: HandlerContext,
    ) => {
      const caller = stampedCallerOf(context);

      record(`run:${keyOf(caller)}:${request.hook}`);

      if (definitions.get(request.contract)?.owner.bundleId !== caller.bundleId) {
        throw new ContractError(
          'not_owner',
          `Bundle ${caller.bundleId} does not serve ${request.contract}.`,
        );
      }

      const handlers = registrations
        .filter(
          (entry) =>
            entry.contract === request.contract && entry.hook === request.hook,
        )
        .sort((a, b) => a.order - b.order || a.index - b.index);

      for (const handler of handlers) {
        try {
          await host?.services
            .use(HookHandlerService, { target: handler.target })
            .handle({
              contract: request.contract,
              hook: request.hook,
              input: request.input as never,
            });
        } catch (error) {
          throw error instanceof ContractError
            ? error
            : fromConnectError(ConnectError.from(error));
        }
      }

      return {};
    },
  };

  run(
    (context) => {
      host = context;
    },
    {
      services: [
        [
          HooksService,
          implementation as unknown as ServiceImpl<typeof HooksService>,
        ] as ServiceEntry,
      ],
    },
  );
}

/** The `start-step` and `start-step-fails` modes. */
function startStep(fails: boolean): void {
  const hooks = createHookHandlers();

  run(
    async (context) => {
      await onHostStart(
        hooks,
        context,
        async (startup) => {
          if (fails) {
            record('step-failed');
            throw new ContractError('limit_exceeded', 'fixture step failed');
          }

          await startup.stage('fixture_step');
          await startup.log('info', 'fixture step', { bundleId, count: 2 });

          try {
            await startup.stage('');
            record('invalid-stage:accepted');
          } catch (error) {
            record(`invalid-stage:${codeOf(error)}`);
          }

          record('step-ran');
        },
        fails ? { order: 1 } : {},
      );
    },
    {
      services: [
        [HookHandlerService, hooks.implementation] as ServiceEntry,
      ],
    },
  );
}

/** The `describe-platform` mode's calls, after the activation. */
async function describePlatform(context: HostContext): Promise<void> {
  try {
    const described = await context.services.use(BundleService).describe({});

    record(
      `bundle:${described.bundleId}:${described.version}:${described.generation}:${described.environment}`,
    );
  } catch (error) {
    record(`bundle-failed:${codeOf(error)}`);
  }

  try {
    const { catalogSnapshot } = await context.services
      .use(CatalogService)
      .get({});
    const ids = (catalogSnapshot?.bundles ?? []).map(({ id }) => id);
    const storage = catalogSnapshot?.storage;

    record(`catalog:${catalogSnapshot?.generation}:${ids.join(',')}`);
    record(
      storage === undefined
        ? 'storage:none'
        : `storage:${storage.hostId}:${storage.storageGeneration}`,
    );
  } catch (error) {
    record(`catalog-failed:${codeOf(error)}`);
  }

  try {
    const diagnostics = await context.services
      .use(DiagnosticsService)
      .get({});

    record(`diagnostics:${diagnostics.mode}:${diagnostics.generation}`);
  } catch (error) {
    record(`diagnostics-failed:${codeOf(error)}`);
  }

  record('described');
}

/** The `read-descriptors` mode's two reads, after the activation. */
async function readDescriptors(context: HostContext): Promise<void> {
  for (let read = 0; read < 2; read += 1) {
    try {
      const chunks: Uint8Array[] = [];

      for await (const { chunk } of context.services
        .use(CatalogService)
        .descriptors({})) {
        chunks.push(chunk);
      }

      const bytes = Buffer.concat(chunks);
      const set = fromBinary(FileDescriptorSetSchema, bytes);

      record(`descriptors-chunks:${chunks.map((c) => c.length).join(',')}`);
      record(
        `descriptors-sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      );
      record(`descriptors-files:${set.file.map(({ name }) => name).join(',')}`);
    } catch (error) {
      record(`descriptors-failed:${codeOf(error)}`);
    }
  }

  record('descriptors-read');
}

/**
 * The HTTP server of the `http-prefix` and `http-server` modes, not yet
 * listening.
 */
function prefixServer(): http.Server {
  const tag = generationTag;
  const server = http.createServer((request, response) => {
    record('request');
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(`${tag} ${request.method} ${request.url}`);
    }, ms);
  });

  server.on('upgrade', (_request, socket, head) => {
    record('upgrade');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: fixture\r\nConnection: Upgrade\r\n\r\n',
    );
    socket.write(Buffer.concat([Buffer.from(`${tag}:`), head]));
    socket.on('data', (chunk: Buffer) => {
      socket.write(Buffer.concat([Buffer.from(`${tag}:`), chunk]));
    });
    socket.on('error', () => {});
  });

  return server;
}

/** The `http-prefix` mode: an HTTP prefix and a hand-written control stream. */
async function servePrefix(): Promise<void> {
  const server = prefixServer();

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const { port } = server.address() as AddressInfo;
  const queue: ConnectRequest[] = [];
  let wake: (() => void) | undefined;
  const send = (frame: MessageInitShape<typeof ConnectRequestSchema>): void => {
    queue.push(create(ConnectRequestSchema, frame));
    wake?.();
  };
  const outbox = async function* (): AsyncGenerator<ConnectRequest> {
    for (;;) {
      const next = queue.shift();

      if (next !== undefined) {
        yield next;
        continue;
      }

      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };
  const client = createClient(
    BundleHostService,
    createGrpcTransport({ baseUrl: process.env.DORIC_ROUTER_URL ?? '' }),
  );

  send({
    frame: {
      case: 'hello',
      value: {
        protocolVersion: 1,
        instance: {
          bundleId,
          generation: Number(process.env.DORIC_GENERATION ?? '0'),
          incarnation: Number(process.env.DORIC_INCARNATION ?? '0'),
        },
        services: [],
        httpPort: port,
      },
    },
  });

  try {
    for await (const response of client.connect(outbox(), {
      headers: {
        authorization: `Bearer ${process.env.DORIC_INSTANCE_TOKEN ?? ''}`,
      },
    })) {
      const { frame } = response;

      switch (frame.case) {
        case 'activate':
          record('activate');
          send({ frame: { case: 'activateResult', value: {} } });
          record('activated');
          break;
        case 'healthCheck':
          send({
            frame: {
              case: 'healthReply',
              value: { nonce: frame.value.nonce },
            },
          });
          break;
        case 'generationChanged':
          send({
            frame: {
              case: 'generationAck',
              value: { event: frame.value.event },
            },
          });
          break;
        case 'stop':
          send({ frame: { case: 'stopResult', value: {} } });
          record('stopped');
          setTimeout(() => process.exit(0), 50);
          break;
        default:
          break;
      }
    }
  } catch {
    // The host is gone.
  }

  process.exit(0);
}
