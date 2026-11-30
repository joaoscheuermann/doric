// RK22's fixture bundle `rk22-bench` (spec `docs/designs/grpc-processes.md`,
// "Phase 4's slices", "The harness of RK22"; slice S83c): a host part that
// serves `rk22-bench/v1.Run` and times, inside its own process, the storage
// calls of the four operations RK22 measures, one call at a time:
//
// - `append`: a `storage/v2.Commit` of one 1 KiB entry appended to the
//   bundle's own stream `rk22-bench.events/<run>`, through `openStorage`,
//   the path of a Thread event append by `runtime`;
// - `event`: an `events/v1.Append` of `rk22-bench.appended/v1` with a 1 KiB
//   body, the path of an event append by `comments`. `core` holds one event
//   sink per generation, `runtime`'s, so the row reaches `runtime`'s
//   `EventSinkService`, which writes it to `runtime.thread.events/<threadId>`
//   of a scope this part makes up, as a `comments` event is;
// - `put`: a `storage/v2.Commit` of one 1 KiB `rk22-bench.item/v1` document
//   with a new id and a new `name` under its unique index `byName`;
// - `query`: a `storage/v2.Query` of a page of 100 documents by `byName`.
//
// The harness (`app/backend/doric-host/tests/bench/rk22.ts`) stages this
// part's compiled `main.js` with a `command.json` of
// `[node, main.js, <staged descriptors.binpb>]`: the descriptors the harness
// built from the fixture's `.proto` files, read here for the service and
// message descriptors, and for the files `openStorage` registers, so the
// fixture holds no generated code. `bundle`, `storage` and `zod` resolve from
// the workspace's `node_modules`.

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

import {
  createFileRegistry,
  type DescMessage,
  type DescMethodUnary,
  type DescService,
  fromBinary,
  fromJson,
  type Message,
  toJson,
} from '@bufbuild/protobuf';
import { anyPack, FileDescriptorSetSchema } from '@bufbuild/protobuf/wkt';
import { ContractError } from 'bundle/contracts';
import { EventsService } from 'bundle/contracts/gen/doric/events/v1/events_pb.js';
import { contractErrorOf, type HostContext, runBundle } from 'bundle/host';
import { openStorage, type Storage } from 'storage';
import { z } from 'zod';

const descriptorsPath = process.argv[2];

if (descriptorsPath === undefined) {
  throw new Error('rk22-bench: the path of descriptors.binpb is missing.');
}

const registry = createFileRegistry(
  fromBinary(FileDescriptorSetSchema, readFileSync(descriptorsPath)),
);

/** `rk22-bench/v1`'s service as the host part serves it: one unary `Run`. */
type BenchServiceDesc = Omit<DescService, 'method'> & {
  readonly method: { readonly run: DescMethodUnary };
};

const isBenchService = (service: DescService): service is BenchServiceDesc =>
  service.method.run?.methodKind === 'unary';

const serviceOf = (typeName: string): BenchServiceDesc => {
  const service = registry.getService(typeName);

  if (service === undefined || !isBenchService(service)) {
    throw new Error(
      `rk22-bench: ${typeName} with a unary Run is not in ${descriptorsPath}.`,
    );
  }

  return service;
};

const messageOf = (typeName: string): DescMessage => {
  const message = registry.getMessage(typeName);

  if (message === undefined) {
    throw new Error(`rk22-bench: ${typeName} is not in ${descriptorsPath}.`);
  }

  return message;
};

const BenchService = serviceOf('doric.rk22_bench.v1.Rk22BenchService');
const RunRequestSchema = messageOf('doric.rk22_bench.v1.RunRequest');
const RunResponseSchema = messageOf('doric.rk22_bench.v1.RunResponse');
const AppendedSchema = messageOf(
  'doric.rk22_bench.appended.v1.Rk22BenchAppended',
);
const ItemSchema = messageOf('doric.rk22_bench.item.v1.Item');
const EntrySchema = messageOf('doric.rk22_bench.v1.Rk22BenchEntry');

/** The bytes of every entry, document and event the operations write. */
const valueBytes = 1024;

/** The page `query` reads. */
const pageSize = 100;

const itemType = 'rk22-bench.item/v1';

const appendedType = 'rk22-bench.appended/v1';

/** `RunRequest` in its JSON form, implicit values left out. */
const runRequestSchema = z.object({
  operation: z.string().default(''),
  count: z.number().int().nonnegative().default(0),
  concurrency: z.number().int().nonnegative().default(0),
  durationMs: z.number().int().nonnegative().default(0),
});

/** `{ ...fields, body }` whose JSON text is exactly `valueBytes` long. */
const padded = <T extends Record<string, unknown>>(
  fields: T,
): T & { body: string } => {
  const empty = JSON.stringify({ ...fields, body: '' }).length;

  return { ...fields, body: 'x'.repeat(Math.max(0, valueBytes - empty)) };
};

/** One call of an operation; `index` counts the calls of its `Run` from 0. */
type Operation = (index: number) => Promise<unknown>;

/**
 * The four operations by name, over `storage` and the `events/v1` client of
 * a scope of its own. Each `Run` of `append` appends to a new stream, and
 * every `put` writes a new id and name, so the measured calls never
 * conflict.
 */
const operationsOf = (
  storage: Storage,
  context: Pick<HostContext, 'services'>,
): ReadonlyMap<string, Operation> => {
  const events = context.services.use(EventsService, {
    scope: {
      projectId: randomUUID(),
      threadId: randomUUID(),
      promptId: randomUUID(),
    },
  });
  let stream = '';
  let puts = 0;

  const append: Operation = async (index) => {
    if (index === 0) stream = `rk22-bench.events/${randomUUID()}`;

    await storage.commit({
      append: [
        { stream, events: [fromJson(EntrySchema, padded({ index }))] },
      ],
    });
  };
  const event: Operation = (index) =>
    events.append({
      type: appendedType,
      payload: anyPack(
        AppendedSchema,
        fromJson(AppendedSchema, padded({ index })),
      ),
    });
  const put: Operation = async () => {
    puts += 1;

    const id = `${randomUUID()}-${String(puts)}`;

    await storage.commit({
      put: [
        {
          type: itemType,
          id,
          value: fromJson(ItemSchema, padded({ name: id })),
        },
      ],
    });
  };
  const query: Operation = async () => {
    const page = await storage.query({
      type: itemType,
      index: 'byName',
      equals: [],
      limit: pageSize,
    });

    if (page.items.length !== pageSize) {
      throw new ContractError(
        'invalid_input',
        `query read ${String(page.items.length)} documents, not ${String(pageSize)}: run put first.`,
      );
    }
  };

  return new Map([
    ['append', append],
    ['event', event],
    ['put', put],
    ['query', query],
  ]);
};

let operations: ReadonlyMap<string, Operation> | undefined;

/** `count` calls of one operation, one at a time, each timed. */
const run = async (message: Message): Promise<Message> => {
  const request = runRequestSchema.parse(toJson(RunRequestSchema, message));

  if (operations === undefined) {
    throw new ContractError('unavailable', 'rk22-bench is not active.');
  }

  if (request.concurrency > 1 || request.durationMs > 0) {
    throw new ContractError(
      'invalid_input',
      'concurrency and durationMs are served from S90 on.',
    );
  }

  const operation = operations.get(request.operation);

  if (operation === undefined) {
    throw new ContractError(
      'invalid_input',
      `Unknown operation "${request.operation}".`,
    );
  }

  const samplesMs: number[] = [];

  for (let index = 0; index < request.count; index += 1) {
    const start = performance.now();

    try {
      await operation(index);
    } catch (error) {
      throw contractErrorOf(error);
    }

    samplesMs.push(performance.now() - start);
  }

  return fromJson(RunResponseSchema, { samplesMs, calls: samplesMs.length });
};

runBundle({
  services: [[BenchService, { run }]],
  activate: async (context) => {
    const [storage] = await Promise.all([
      openStorage(context, [ItemSchema.file, EntrySchema.file]),
      context.registrations.track(EventsService, (client) =>
        client.register({
          type: appendedType,
          messageType: AppendedSchema.typeName,
        }),
      ),
    ]);
    operations = operationsOf(storage, context);
  },
});
