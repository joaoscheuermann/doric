# storage

The package of `storage/v2`'s client, `openStorage`, through which a bundle
stores its documents in the `sqlite` engine, with its JSON edge `jsonStorage`;
of `Kv`, the client of `storage.kv/v1`, the engine's key-value contract, which
only the platform calls; of the stream-id rule; and of `storage/testing`, which
spawns that engine for a test ([sqlite README](../../bundles/foundation/sqlite/README.md)).
Its conformance kits, of `storage/v2` and of `storage.kv/v1`, are internal to
its tests.

Phase 4 of [`grpc-processes.md`](../../docs/designs/grpc-processes.md) built
it. Slice S85a deleted `storage/memory`; slice S85b deleted what was left of
`storage.backend/v1`'s protocol: the index-key helpers, the query cursor, the
conflict and limit helpers, the batch accounting, the v1 adapters of
`storage/rpc` and the v1 conformance kit with the export `storage/conformance`.
There is no storage library over `Kv` (A79): the engine owns the layout.

Since slice S77b1 the package root also exports the `storage/v2` client
(`src/client/`): `openStorage(context, files)` registers the bundle's
descriptor files once (a descriptor set of at most 2,097,152 bytes, checked
before any call, else `limit_exceeded` with `details.limit` `"descriptorSet"`) and answers a `Storage` with `get`, `query`,
`commit`, `read`, `health`, `putBlob`, `getBlob`, `deleteBlob` and `watch`. Values are
checked against their type and protovalidate before they are written
(`invalid_input` with `{type, id}` and the first violation), stored in chunks
of at most 1 MiB, and a value that does not decode is `invalid_output`. Since
S78a the engine applies stream items and serves `read`, and since S78b
`health` and the blob methods, and since S78c `watch` (`src/client/watch.ts`):
`watch(request, call?)` gives an `AsyncIterable<StorageChange>` (the types
`StorageWatch` and `StorageChange` are exported), one change per commit that
touches a named type or stream, listing only the named entries; a type or
stream with no message is `invalid_input` on the first step, and a watcher
that falls behind its buffer of 1,024 ends with `unavailable`. Before the
engine's activation every method answers `unavailable`, after its own checks:
the caller `doric` gets `not_owner` first, and each method's request checks
run before the engine's store is read. A blob over 33,554,432 bytes is
`limit_exceeded` with `details.limit` `"blob"`, from the engine. The client's own refusals, made before any call, are
`invalid_input`, and a call's signal or deadline makes it `cancelled` or
`deadline_exceeded`; `limit_exceeded` (`"descriptorSet"`) comes only from
`openStorage` and the registration that `TestEngine.storage` shares with it. `storage/testing` adds
`TestEngine.storage(bundleId, files, generation = 1)` and
`openTestStorage(bundleId, files)`, whose `TestStorage {storage, kv, reset,
close}` registers the files again after each `reset()`, since the KV clear
deletes the declarations. The conformance messages `Note`, `Thread` and
`Plain` are in `proto/doric/storage/conformance/v1/conformance.proto`,
generated into `src/contracts/gen/` (`./contracts/gen/*`, target
`generate-proto`).

### The JSON edge: `jsonCodec` and `jsonStorage`

Since slice S80a the package root also exports the JSON edge, for stores that
keep each value as the JSON object of a zod type. The contracts are in
[`src/client/json.ts`](src/client/json.ts), the code in
[`src/client/json/codec.ts`](src/client/json/codec.ts) and
[`src/client/json/storage.ts`](src/client/json/storage.ts). `runtime`, `mcp`
and `core` store through it since slice S84.

- `jsonCodec(schema, { nullFields? })` answers a `JsonCodec`. `toMessage(value,
dropped?)` nests each flat union into its `oneof` case, chosen by the
  `(doric.platform.v1.oneof).discriminator` key, and removes keys holding
  `null` or `undefined`, except a `null` in a `google.protobuf.Value` field,
  which is kept. It never enters `Value`, `Struct`, `ListValue` or any other
  `google.protobuf.*` message, where it removes only `undefined` keys. An
  unknown key is `invalid_input` with `details.path`, or, given `dropped`, is
  left out and its path pushed; a key that is not a field and holds `null` is
  removed silently. A discriminator that is `null`, names no case or names a
  scalar case is `invalid_input` with its path. Paths are dotted JSON names,
  with `field[]` for lists and maps of messages. `fromMessage(message)` flattens
  the unions back and writes `null` at each absent path of `nullFields`; a path
  inside a discriminated case is written only when that case is active. A
  `nullFields` path that names no field throws when the codec is built.
- `jsonStorage(storage, codecs)` wraps a `Storage` in a `JsonStorage`, today's
  `bundle/contracts` `Storage` without `defineType`. `codecs` is
  `{ types, streams }`, by type id and by stream prefix (`<owner>.<family>/`);
  a type or stream with no codec is `invalid_input` with `{type}` or
  `{stream}`, before any call. A page's `nextCursor` becomes `cursor`, left out
  when `null`; blobs are base64 text.

The test proto `proto/doric/storage/conformance/v1/json.proto` declares
`JsonRecord` (`conformance.record/v1`, with a `group` field and the index
`byGroup`) and `JournalEntry` (stream prefix `conformance.journal/`);
`tests/json.test.ts` covers the edge.

Since slice S77b2 the `storage/v2` conformance kit is in
`src/conformance/v2/`, not exported; since slice S85b its index tuples are
encoded and decoded by its own `tuple.ts`. `runStorageV2Conformance(options)` (`v2/index.ts`) opens a
`V2Harness` over a spawned engine before the cases and closes it after them,
as `runKvConformance` does, with a default timeout of 120 s per case; the case
lists are `storageV2Cases`, `instanceV2Cases` and `registrationV2Cases`
(`v2ConformanceCases` holds all three). `V2Harness` (`v2/harness.ts`) has
`open(bundleId?, files?, generation?)`, `raw(caller, generation)`, `reset()`
and `fresh()`, a new engine for a case of generations, since `reset()` keeps
the remembered highest generation; the kit closes it when the case ends.
`openV2Harness(options?: V2HarnessOptions {name, openEngine})` answers a
`V2HarnessHandle`, a `V2Harness` with `close()`, and `V2RunOptions` holds
`name`, `cases`, `openEngine`, `skip` and `timeout`. Its 63 cases all run: D1–D7, `T4.3-prefix` and `T4.3-16MiB` (`documents.ts`), R1–R3
(`revisions.ts`), Q1–Q4 (`indexes.ts`), Q5, Q6 and T4.9 (`paging.ts`),
Q7–Q10 (`keyed.ts`; its TypeScript parity case of T4.23 left in S85b with `encodeIndexKey`), C1, C4 and `not_owner` through raw clients
(`concurrency.ts`), the document parts of X1, X2 and X5 (`failure.ts`), L2,
`L2-bytes` and L3 (`limits.ts`, no L1), REG1–REG5 (`registration.ts`) and
GEN1–GEN3 (`generations.ts`, each on `fresh()`), C2, C3, `X1-streams`, X3,
X4, `X5-streams`, P1 and P2; S1–S6, `T4.3-event-3MiB` (`streams.ts`, an event
of exactly 3,145,728 bytes round-trips and one byte more is `limit_exceeded`
`"append"`) and `T4.3-prefix-records` (every new key of an append, a
truncate or a `putBlob` starts with the bundle's prefix), and `not_owner-streams`
(`concurrency.ts`, run by `storage-instances.test.ts`), since S78a; and B1–B5
and `T4.3-health` (`blobs.ts`), since S78b. None is skipped. The cases also pin that a range bound of
another kind is allowed, an empty type id is `invalid_input`, a no-field index
lists every document in id order, a `Storage` registered without a type
refuses a get of it with `invalid_input` before any call, and
`limit_exceeded`'s details are exactly `{limit}`. S77b2 also fixed three drifts
of the client: an appended event is chunked like a value (an `event` item of at
most 1 MiB, then `chunk` items); an event that encodes to 0 bytes is
`invalid_input` `{stream}`; an append with no events is `invalid_input`
`{stream}`; and `dropStreams` or `truncate` on an undeclared stream is
`invalid_input`, all before any call.

`jsonStorage(storage, codecs)` answers a `JsonStorage`, the interface the
stores of `runtime`, `mcp` and `core` are typed over since slice S85a. Its
methods take an optional `call` and answer JSON values: `get(key)` a
`JsonStoredDocument` (`type`, `id`, `revision`, `value`) or `undefined`;
`query(StorageQuery)` a `JsonStoragePage` (`items`, and `cursor` exactly when
the list goes on); `read(StreamRead)` a `JsonStreamPage` (`entries` of
`JsonStreamEntry` with `sequence`, `value` and `createdAt`, `lastSequence`,
`truncations`); `commit(JsonCommitBatch)` a `CommitResult`, the batch applied
all or nothing; `health()` a `StorageHealth`; and `putBlob`, `getBlob` and
`deleteBlob`. The root exports the five `Json*` types.

The client's transport mapping, `clientFailure(error, call?)` and
`connectOptionsOf(call?)`, is in [`client/call.ts`](src/client/call.ts) since
slice S85a; its rule is unchanged.

`storage/v2` itself is declared in
[`storage.proto`](../bundle/proto/doric/storage/v2/storage.proto) of the
`bundle` package.
How the bundles that store data reach the engine is in
[Storage and history](../../docs/architecture/bundles/storage.md).

## Who uses it

| Entry point          | Imported by                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `storage`            | Bundles that store documents, through `openStorage`, `jsonStorage` and the `Storage` types; the platform, through `Kv`                                                                                                                                                                                                                                                         |
| `storage/rpc/chunks` | The `runtime` bundle, whose own contracts send JSON in chunks through its codec ([`executor-serving.ts`](../../bundles/runtime/runtime/src/contracts/executor-serving.ts), [`routed-sandbox.ts`](../../bundles/runtime/runtime/src/host/routed-sandbox.ts))                                                                                                                    |
| `storage/testing`    | This package's engine tests ([`kv.test.ts`](tests/kv.test.ts), [`kv-heavy.test.ts`](tests/kv-heavy.test.ts), [`kv-client.test.ts`](tests/kv-client.test.ts), [`test-engine.test.ts`](tests/test-engine.test.ts), [`storage-client.test.ts`](tests/storage-client.test.ts)) and the `storage/v2` kit in `src/conformance/v2/`, which spawns the engine through `test-engine.ts` |

Bundles that store documents import `openStorage` and `jsonStorage` from
`storage` ([Storage and history](../../docs/architecture/bundles/storage.md)).

## Entry points

The package is ESM (`"type": "module"`) and private; it declares `bundle`,
`@bufbuild/protobuf`, `@bufbuild/protovalidate`, `@connectrpc/connect`, `tslib` and `zod` as
dependencies, and it runs on Node.js (`Buffer`, `node:crypto`, `node:fs`, and
`node:os`, `node:path`, `node:url`, and `node:test` in the kits)
([`package.json`](package.json)). Each entry resolves to `src/` under the
`@org/source` condition and to the built `dist/` otherwise.

| Specifier                 | Source                                     | Contents                                                                                                                                                                                                                           |
| ------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storage`                 | [`src/index.ts`](src/index.ts)             | Stream ids; `Kv`, `kvLimits`, `kvClient`; `openStorage` and the `Storage` types (`Storage`, `StorageQuery`, `CommitBatch`, `StreamAppend` and the rest of `src/client/types.ts`); `jsonCodec`, `jsonStorage` and the `Json*` types |
| `storage/contracts/gen/*` | [`src/contracts/gen/`](src/contracts/gen/) | The generated conformance messages `Note`, `Thread` and `Plain`                                                                                                                                                                    |
| `storage/rpc/chunks`      | [`src/rpc/chunks.ts`](src/rpc/chunks.ts)   | The chunked JSON codec alone, without `node:` imports, for browser-safe callers such as `runtime/contracts`                                                                                                                        |
| `storage/testing`         | [`src/testing.ts`](src/testing.ts)         | `openTestEngine`, `TestEngine`, `TestEngineOptions`, `openTestStorage`, `TestStorage`                                                                                                                                              |
| `storage/package.json`    | [`package.json`](package.json)             | The manifest                                                                                                                                                                                                                       |

Every error the helpers raise is a `ContractError` of
`bundle/contracts`, `new ContractError(code, message, details?)`, recognized
with `isContractError` ([bundle README](../bundle/README.md#errors)); a
case of the internal kits fails with an `AssertionError` of `node:assert/strict`.

## `storage`: stream ids and `Kv`

### Stream ids

```ts
const streamIdPattern: RegExp; // /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+\/[^\s]+$/

interface StreamId {
  readonly owner: string; // the first segment: the bundle that owns the stream
  readonly family: string; // everything before the first slash, owner included
  readonly key: string; // everything after the first slash
}

function parseStreamId(id: string): StreamId;
```

A stream id is `<owner>.<family>/<key>`: a qualified family name whose first
segment is the owning bundle, a slash, and a non-empty key without whitespace.
`parseStreamId("runtime.thread.events/t1")` answers
`{ owner: 'runtime', family: 'runtime.thread.events', key: 't1' }`. An id that
does not match `streamIdPattern` is `invalid_stream`, with the message
`"<id>" is not a stream ID of the form <owner>.<family>/<key>.` and the details
`{ stream: id }` ([`streams.ts`](src/streams.ts)).

### `Kv`: the client of `storage.kv/v1`

`Kv` is the TypeScript face of the `sqlite` engine's `KvService`
([`kv.ts`](src/kv.ts)), which serves only the platform, the caller `doric`:

```ts
interface Kv {
  get(request: GetRequest, call?: CallArg): AsyncIterable<GetResponse>;
  range(request: RangeRequest, call?: CallArg): AsyncIterable<RangeResponse>;
  commit(
    items: Iterable<CommitRequest> | AsyncIterable<CommitRequest>,
    call?: CallArg,
  ): Promise<CommitResponse>;
}
```

- `get` yields one answer per key, in request order; an absent key has no
  `value` and version 0.
- `range` yields at most `limit` entries of `[start, end)` in unsigned bytewise
  order, or reversed with `reverse`, without values when `keysOnly` is set.
- `commit` sends its items as one commit and resolves with its `position` once
  it is durable: above every earlier commit's, and the version of every key it
  wrote. Mutations apply in item order, all or none; the first condition that
  fails rejects the commit with `condition_failed`. A commit with no mutation
  is `invalid_input`.

A refused call reads or writes nothing, and each `get` or `range` reads one
committed state. `kvLimits` is frozen and names the limits as
`limit_exceeded` reports them in `details.limit`:

| Limit         | Value               |
| ------------- | ------------------- |
| `keyBytes`    | 4096                |
| `valueBytes`  | 1 048 576 (1 MiB)   |
| `getKeys`     | 1000                |
| `rangeLimit`  | 1000                |
| `commitItems` | 200 000             |
| `commitBytes` | 67 108 864 (64 MiB) |

Every refusal is a `ContractError` with the contract's code and details:

| Code                | When                                                                                                                                                            | Details                           |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `invalid_input`     | a `get` with no keys; a `range` with `limit` 0; a `start` after `end` in a `range` or a `clearRange`; a commit item with no case set; a commit with no mutation | —                                 |
| `limit_exceeded`    | a limit of the table above is passed                                                                                                                            | `{ limit }`, the limit's name     |
| `not_owner`         | any caller but `doric`, before any other check (message `storage.kv/v1 serves only the platform.`)                                                              | —                                 |
| `condition_failed`  | the first condition that fails, in item order                                                                                                                   | `{ key }`, the key in hexadecimal |
| `cancelled`         | the call's signal aborted                                                                                                                                       | —                                 |
| `deadline_exceeded` | the call's deadline passed                                                                                                                                      | —                                 |
| `unavailable`       | the engine cannot be reached                                                                                                                                    | —                                 |

The engine serves only the caller `doric`, the platform: any other caller is
`not_owner` before any limit, store or I/O. The library `doric-sqlite` also
checks each key against the caller's prefix (`engine/src/limits.rs`), but over
`storage.kv/v1` that check never refuses, since `doric` passes every key. It
then checks a call in a fixed
order and answers the first refusal:

- `get`: no keys; more than `getKeys` keys; then, key by key, the caller's
  prefix and `keyBytes`.
- `range`: `limit` 0; `limit` above `rangeLimit`; `start` after `end`; the
  prefix of `start`, then of `end`; then `keyBytes`.
- `commit`, item by item as they arrive: no case set; the prefix; `keyBytes`
  (a positioned put counts its `key_prefix` plus 8 bytes); `valueBytes`; a
  `clearRange` whose `start` is after its `end`; `commitItems`; `commitBytes`
  (every key an item names plus every value). Each item's prefix is thus
  checked before `commitItems`. Once the items end, a commit with no mutation
  is `invalid_input`; conditions are checked inside the transaction.

The engine's side of these errors is in the
[sqlite README](../../bundles/foundation/sqlite/README.md#errors).

`kvClient(client)` adapts a Connect client of `KvService` to a `Kv`. It maps
transport codes as `clientFailure(error, call?)` of [`client/call.ts`](src/client/call.ts) does:
`CANCELLED` becomes `cancelled`, `DEADLINE_EXCEEDED` becomes
`deadline_exceeded` and `UNAVAILABLE` becomes `unavailable`, while a Doric
refusal keeps its code and details. When the call's signal has aborted or its
deadline has passed, an `internal` or `cancelled` failure answers `cancelled`
or `deadline_exceeded` instead, so the `Kv` errors above hold for the client. A `Call` or `CallOptions` becomes the Connect options
of its signal and deadline; an already-aborted signal rejects with `cancelled`
before any call. The client's transport fixes the caller every call is stamped
with.

## `storage/rpc/chunks`: the chunked JSON codec

A value crosses as JSON text in UTF-8, in chunks of at most `maxChunkBytes`
(1 MiB) sent after its item: `encodeJson`, `decodeJson`, `chunkBytes` and
`joinChunks` ([`chunks.ts`](src/rpc/chunks.ts)). It has no `node:` import, so
browser-safe callers such as `runtime/contracts` use it. The rest of
`storage/rpc`, the adapters of `storage.backend/v1` and `secrets.backend/v1`,
was deleted in slice S85b.

## The KV kit (internal)

`runKvConformance(harness, options?)` registers one `node:test` suite, titled
`harness.name`, with one test per case of `storage.kv/v1`
([`kv/index.ts`](src/conformance/kv/index.ts)). A case marked `heavy`
(`KvCase.heavy`) streams a commit of 200,001 items and takes minutes: with
`{ heavy: true }` (`KvConformanceOptions`) the suite registers only the heavy
cases, and without it every other case:

```ts
interface KvTarget {
  kv(caller: string): Kv; // every call stamped with `caller`; only `doric` is served
  reset(): Promise<void>; // removes every key of every caller
  close(): Promise<void>;
}

interface KvConformanceHarness {
  readonly name: string;
  open(): Promise<KvTarget>; // the engine, empty
}
```

The suite opens one target in `before`, resets it before each case and closes
it in `after`, even when a case fails. Its 30 cases (28 in a default run; `{ heavy: true }` runs the 2 heavy ones),
every one calling as `doric` but the refusal case,
cover range order and
reverse ranges, `limit` and continuation
([`order.ts`](src/conformance/kv/order.ts)); versions, positions, positioned
puts, conditions, item order, `clearRange` and concurrent commits
([`commit.ts`](src/conformance/kv/commit.ts)); every limit and the order of
refusals ([`limits.ts`](src/conformance/kv/limits.ts)); the caller rule, one
case refusing a caller but `doric` with `not_owner` for a `Get`, a `Range` and
a `Commit` and one where `doric` reaches every prefix
([`access.ts`](src/conformance/kv/access.ts)); and a seeded sequence of 2,000
operations checked against a model
([`random.ts`](src/conformance/kv/random.ts)). The seed is 20261127, or
`DORIC_KV_SEED` when set, and a failure names the seed and the index of the
first operation that differs. A refusal is matched on its code and `details`;
the hexadecimal `details.key` is compared without regard to case.

The `sqlite` engine runs the kit through `openTestEngine`
([`kv.test.ts`](tests/kv.test.ts)):

```ts
runKvConformance({ name: 'sqlite', open: () => openTestEngine() });
```

and runs the heavy cases in [`kv-heavy.test.ts`](tests/kv-heavy.test.ts),
with `{ heavy: true }`.

## `storage/testing`: the test engine

`openTestEngine(options?)` spawns `dist/target/doric-sqlite/debug/doric-sqlite`,
the debug build of `npx nx run sqlite:compile`, through `startTestProcess` of
`bundle/testing`, with `DORIC_STORAGE_PATH` set to its directory, and resolves
once the process is active ([`testing.ts`](src/testing.ts),
[`test-engine.ts`](src/test-engine.ts)). It finds the binary from the
repository root, the nearest directory above the module that holds `nx.json`
(`repoRoot` and `testEngineBinary(profile = 'debug')` in `test-engine.ts`,
which answers `dist/target/doric-sqlite/<profile>/doric-sqlite`;
`testEngineBinary('release')` names the release build that `bench-rk27`
measures). The internal
`openTestEngineAt(binary, options?)` answers a `TestEngine` plus
`raw(caller, generation = 1)`, raw `storage/v2` clients that the v2 kit's
`not_owner` cases use; `openTestEngine` is typed `Promise<TestEngine>`, but the
object it answers is the same one and also has `raw`.
There is no in-process `Kv`: a test that needs one opens an engine.

- Without `path`, the engine runs in a new
  `mkdtemp(join(tmpdir(), 'doric-test-engine-'))` directory, which `close()`
  removes once the process has stopped.
- With `path`, a directory the test made, `close()` leaves it in place, so a
  second engine on the same `path` reads what the first wrote.
- `kv(caller)` answers the same `Kv` for the same caller; `reset()` is one
  commit of the caller `doric` that clears every key; the engine refuses any
  caller but `doric` with `not_owner`; a second `close()`
  answers the first one's promise: while that close is pending it waits for
  it, and once it has settled it resolves at once.
- `storage(bundleId, files, generation = 1)` registers `files` (and their
  imports) as `bundleId` of `generation` and answers that bundle's `Storage`,
  every call stamped `{ bundleId, generation }` as the router stamps it, so
  its records are under `<bundleId>/`; each call registers again. It rejects
  as `openStorage` does, and with `unavailable` once the engine is closed.
- `reset()`'s clear writes outside `doric/`. It also deletes the declarations, but it
  does not reset the engine's remembered highest generation: after
  `storage(x, f, 2)`, `reset()` and `storage(x, f, 1)`, nothing is registered,
  since generation 1 is below the highest. A test of generations uses a fresh
  engine per case.
- `openTestStorage(bundleId, files)` opens an engine of its own and answers
  `TestStorage { storage, kv, reset(), close() }`: `storage` is
  `engine.storage(bundleId, files)`, `kv` the engine's `kv('doric')`, and
  `reset()` calls the engine's `reset()` and registers the files again, so
  the next case starts on an empty store with the bundle's declarations.
- It rejects with
  `Error('doric-sqlite is not built: run npx nx run sqlite:compile')` when the
  binary is missing, and with the failure of `startTestProcess` when the
  process does not start.

```ts
import { create } from '@bufbuild/protobuf';
import { CommitRequestSchema } from 'bundle/contracts/gen/doric/storage/kv/v1/kv_pb.js';
import { openTestEngine } from 'storage/testing';

const engine = await openTestEngine();
const kv = engine.kv('doric');
const bytes = (text: string) => new TextEncoder().encode(text);

await kv.commit([
  create(CommitRequestSchema, {
    item: {
      case: 'put',
      value: { key: bytes('doric/notes/a'), value: bytes('1') },
    },
  }),
]);
await engine.close();
```

## Build and test

Run from the repository root ([`project.json`](project.json)):

```console
npx nx run storage:build      # tsc --build tsconfig.lib.json into dist/
npx nx run storage:typecheck  # tsc --build tsconfig.json --emitDeclarationOnly
npx nx run storage:test       # tsc -p tsconfig.spec.json, then node --test dist-tests/tests/*.test.js except kv-heavy
npx nx run storage:test-heavy # the same build, then node --test dist-tests/tests/kv-heavy.test.js (30 min timeout)
npx nx run storage:bench-rk27 # sqlite:compile:production, tsc -p tsconfig.spec.json, then node dist-tests/tests/bench/rk27.js (cache: false)
```

`test` depends on `generate-proto`, which generates the conformance messages
into `src/contracts/gen/`; `test-heavy` gets it through its dependency on
`build` ([`project.json`](project.json), `test-heavy`'s `dependsOn`). Both
targets depend on `sqlite:compile`, so running them needs the Rust toolchain
(cargo). Each target builds its dependencies (`bundle`) first. `bench-rk27` depends on
`generate-proto`, `^build` and `build`, and runs `sqlite:compile:production`
as its first command.

These tests spawn the debug `doric-sqlite` binary:
[`kv.test.ts`](tests/kv.test.ts), the KV kit on the engine;
[`kv-heavy.test.ts`](tests/kv-heavy.test.ts), its heavy cases, which only
`test-heavy` runs; [`kv-file.test.ts`](tests/kv-file.test.ts), the storage
path and file format; [`test-engine.test.ts`](tests/test-engine.test.ts),
`openTestEngine`; [`kv-client.test.ts`](tests/kv-client.test.ts), `kvClient`;
[`storage-client.test.ts`](tests/storage-client.test.ts), the `storage/v2`
client through `openTestStorage`; and the v2 kit,
[`storage.test.ts`](tests/storage.test.ts) (49 cases),
[`storage-instances.test.ts`](tests/storage-instances.test.ts) (6)
and [`registration.test.ts`](tests/registration.test.ts) (8); and
[`watch.test.ts`](tests/watch.test.ts) (5), `watch`.

The other tests do not spawn it:
[`storage-client-items.test.ts`](tests/storage-client-items.test.ts), the
items the client sends (CI1–CI10), over a recording `Storage`;
[`protocol.test.ts`](tests/protocol.test.ts), the stream ids;
[`client-call.test.ts`](tests/client-call.test.ts), `client/call.ts`;
and [`rpc-chunks.test.ts`](tests/rpc-chunks.test.ts) and
[`rpc-chunks-export.test.ts`](tests/rpc-chunks-export.test.ts), the chunked
codec.

[`tests/bench/rk27.ts`](tests/bench/rk27.ts) is a script, not a test: it
measures RK27's write stalls over
`openTestEngineAt(testEngineBinary('release'))`, (b) three `Commit`s of 10,000
`Note` puts and 67,108,864 value bytes, then (c) three `Import`s by the caller
`doric` of the same 10,000 documents, `start`'s descriptor set registered in
the same transaction (S87a), then (a) a `Register` that adds the
non-unique `byTagTitle[tag, title]` over 100,000 `Note`s of 1,024 bytes,
written in 10 commits of 10,000: exactly the engine's `rebuild` limit
(`REBUILD_DOCUMENTS`), so a change to that limit must change the literal
`backfillDocuments`. It prints JSON lines: `rk27.environment`; `rk27.b`, one
line per run, three in all; `rk27.c`, likewise; `rk27.a`; and `rk27.rule`, with `backfillWithin5s`,
`rebuildLimit` (only when (a) takes over 5,000 ms), `commitOver5s` and
`importOver5s`. It
exits 1 only on an error; without the release binary it says
to run `npx nx run sqlite:compile:production`. Its results are in
[the feature doc](../../docs/features/bundle-processes.md), "Phase 4: write
stalls".

CI runs `storage:test` in its platform test step, `storage:test-heavy` in
its step "Run heavy storage tests" and `storage:bench-rk27`, report-only, in
its step "Run the RK27 measurements"
([`ci.yml`](../../.github/workflows/ci.yml)); both heavy steps have a
30-minute timeout.

## Related documents

- [Storage and history](../../docs/architecture/bundles/storage.md): the
  storage contracts and the data model.
- [sqlite README](../../bundles/foundation/sqlite/README.md): the
  `storage.kv/v1` engine behind `Kv` and `storage/testing`.
- [gRPC processes](../../docs/designs/grpc-processes.md): the spec of
  `storage.kv/v1`, `Kv` and the KV kit.
- [Local history](../../docs/features/local-history.md): how the storage
  identity keys the desktop's snapshots.
