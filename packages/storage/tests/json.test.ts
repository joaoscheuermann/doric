// S80a: the JSON edge of the `storage/v2` client (spec
// `docs/designs/grpc-processes.md`, T4.29): `jsonCodec` maps a store's flat
// JSON to and from its message (flat unions nest into their oneof case,
// nullable fields read back `null`, unknown keys are refused or dropped), and
// `jsonStorage` serves today's `storage/v1` shape over a `storage/v2`
// `Storage`, here the `sqlite` engine's (`openTestStorage`), and a counting
// stub for the refusals made before any call.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';

import { create, equals } from '@bufbuild/protobuf';
import { isContractError } from 'bundle/contracts';

import type { Storage } from '../src/client/types.js';
import {
  file_doric_storage_conformance_v1_json,
  JournalEntrySchema,
  JsonRecordSchema,
} from '../src/contracts/gen/doric/storage/conformance/v1/json_pb.js';
import {
  type JsonCodecs,
  type JsonStorage,
  jsonCodec,
  jsonStorage,
} from '../src/index.js';
import { openTestStorage, type TestStorage } from '../src/testing.js';

const recordType = 'conformance.record/v1';
const journal = 'conformance.journal/';

const recordCodec = () =>
  jsonCodec(JsonRecordSchema, {
    nullFields: ['finishedAt', 'items[].finishedAt'],
  });

const codecs = (): JsonCodecs => ({
  types: { [recordType]: recordCodec() },
  streams: {
    [journal]: jsonCodec(JournalEntrySchema, { nullFields: ['finishedAt'] }),
  },
});

/** Asserts `invalid_input`, and `details.path` when `path` is given. */
const invalidInput =
  (path?: string) =>
  (error: unknown): boolean => {
    assert.ok(
      isContractError(error),
      `expected invalid_input, got ${String(error)}`,
    );
    assert.equal(error.code, 'invalid_input', error.message);

    if (path !== undefined) {
      assert.equal(
        (error.details as { path?: unknown } | undefined)?.path,
        path,
        'details.path',
      );
    }

    return true;
  };

/**
 * A record in its store's flat JSON, as `fromMessage` writes it: every
 * implicit field, `null` at each absent nullable field, no `note`.
 */
const flatRecord = (group: string, n: number) => ({
  group,
  finishedAt: null,
  items: [
    { name: `step-${n}`, finishedAt: null },
    { name: `done-${n}`, finishedAt: '2026-11-28T12:00:00.000Z' },
  ],
  source: { kind: 'bundle', bundleId: `bundle-${n}` },
  data: { count: n, missing: null, nested: { list: [1, 'x', null] } },
  score: n + 0.5,
});

const flatEntry = (text: string) => ({
  text,
  source: { kind: 'user' },
  finishedAt: null,
});

describe('jsonCodec', () => {
  // 1
  test('a flat union nests into its oneof case and flattens back', () => {
    const codec = recordCodec();
    const bundle = codec.toMessage({
      source: { kind: 'bundle', bundleId: 'b1' },
    });
    const user = codec.toMessage({ source: { kind: 'user' } });

    assert.ok(
      equals(
        JsonRecordSchema,
        bundle,
        create(JsonRecordSchema, {
          source: { kind: { case: 'bundle', value: { bundleId: 'b1' } } },
        }),
      ),
      'bundle nests into source.bundle',
    );
    assert.ok(
      equals(
        JsonRecordSchema,
        user,
        create(JsonRecordSchema, {
          source: { kind: { case: 'user', value: {} } },
        }),
      ),
      'user nests into source.user',
    );
    assert.deepEqual(
      (codec.fromMessage(bundle) as { source: unknown }).source,
      { kind: 'bundle', bundleId: 'b1' },
    );
    assert.deepEqual((codec.fromMessage(user) as { source: unknown }).source, {
      kind: 'user',
    });
  });

  // 2
  test('an unknown key is invalid_input with its path, or dropped and listed', () => {
    const codec = recordCodec();

    assert.throws(
      () => codec.toMessage({ group: 'g', bogus: 1 }),
      invalidInput('bogus'),
    );
    assert.throws(
      () => codec.toMessage({ items: [{ name: 'a', x: 1 }] }),
      invalidInput('items[].x'),
    );
    assert.throws(
      () => codec.toMessage({ source: { kind: 'robot' } }),
      invalidInput('source.kind'),
    );

    const dropped: string[] = [];
    const message = codec.toMessage(
      { group: 'g', bogus: 1, items: [{ name: 'a', x: 1 }] },
      dropped,
    );

    assert.ok(
      equals(
        JsonRecordSchema,
        message,
        create(JsonRecordSchema, { group: 'g', items: [{ name: 'a' }] }),
      ),
      'the known fields convert',
    );
    assert.deepEqual([...dropped].sort(), ['bogus', 'items[].x']);
  });

  // 3
  test('a null at a nullFields path reads back null; absent stays absent; Struct keeps its nulls', () => {
    const codec = recordCodec();
    const message = codec.toMessage({
      group: 'g',
      finishedAt: null,
      note: undefined,
      items: [{ name: 'a', finishedAt: null }],
      data: { a: null, b: { c: null } },
    });

    assert.equal(message.finishedAt, undefined, 'finishedAt removed on write');
    assert.equal(message.note, undefined, 'undefined note is absent');
    assert.equal(message.items.length, 1);
    assert.equal(message.items[0]?.finishedAt, undefined);

    const json = codec.fromMessage(message) as Record<string, unknown>;

    assert.equal(json.finishedAt, null);
    assert.ok(!('note' in json), 'note stays absent');
    assert.deepEqual(json.items, [{ name: 'a', finishedAt: null }]);
    assert.deepEqual(json.data, { a: null, b: { c: null } });
  });

  // 2b
  test('a nullFields path that names no field throws at construction', () => {
    assert.throws(() => jsonCodec(JsonRecordSchema, { nullFields: ['nope'] }));
  });
});

describe('jsonStorage over the sqlite engine', () => {
  let opened: TestStorage;
  let json: JsonStorage;

  before(async () => {
    opened = await openTestStorage('conformance', [
      file_doric_storage_conformance_v1_json,
    ]);
  });

  after(async () => {
    await opened?.close();
  });

  beforeEach(async () => {
    await opened.reset();
    json = jsonStorage(opened.storage, codecs());
  });

  // 4
  test('put then get answers the same JSON value', async () => {
    const value = flatRecord('g', 1);

    await json.commit({ put: [{ type: recordType, id: 'r1', value }] });

    assert.deepEqual(await json.get({ type: recordType, id: 'r1' }), {
      type: recordType,
      id: 'r1',
      revision: 1,
      value,
    });
  });

  // 5
  test('append then read answers the same JSON events', async () => {
    const stream = `${journal}j1`;
    const events = [flatEntry('one'), flatEntry('two')];

    await json.commit({ append: [{ stream, events }] });

    const page = await json.read({ stream, afterSequence: 0, limit: 10 });

    assert.deepEqual(
      page.entries.map(({ sequence, value }) => ({ sequence, value })),
      [
        { sequence: 1, value: events[0] },
        { sequence: 2, value: events[1] },
      ],
    );
    assert.equal(page.lastSequence, 2);
    assert.deepEqual(page.truncations, []);
    for (const entry of page.entries) {
      assert.equal(typeof entry.createdAt, 'string');
    }
  });

  // 6
  test('a query pages with cursor and its last page has none', async () => {
    const ids = Array.from(
      { length: 10 },
      (_, n) => `r${String(n).padStart(2, '0')}`,
    );

    await json.commit({
      put: ids.map((id, n) => ({
        type: recordType,
        id,
        value: flatRecord('g', n),
      })),
    });

    const query = {
      type: recordType,
      index: 'byGroup',
      equals: ['g'],
      limit: 3,
    };
    const seen: string[] = [];
    const pages: { size: number; cursor: boolean }[] = [];
    let cursor: string | undefined;

    do {
      const page = await json.query(
        cursor === undefined ? query : { ...query, cursor },
      );

      seen.push(...page.items.map((item) => item.id));
      pages.push({ size: page.items.length, cursor: 'cursor' in page });
      cursor = page.cursor;
    } while (cursor !== undefined && pages.length < 10);

    assert.deepEqual(pages, [
      { size: 3, cursor: true },
      { size: 3, cursor: true },
      { size: 3, cursor: true },
      { size: 1, cursor: false },
    ]);
    assert.deepEqual(seen, ids);
  });

  // 7
  test('putBlob takes base64 and getBlob answers it; an absent blob is undefined', async () => {
    const text = 'hello, blob';
    const base64 = Buffer.from(text).toString('base64');
    const hash = `sha256:${createHash('sha256').update(text).digest('hex')}`;

    assert.deepEqual(await json.putBlob(base64), { hash });
    assert.equal(await json.getBlob(hash), base64);
    assert.equal(await json.getBlob(`sha256:${'0'.repeat(64)}`), undefined);

    await json.deleteBlob(hash);

    assert.equal(await json.getBlob(hash), undefined);
  });

  // 9
  test('commit passes expect, delete, truncate and dropStreams as they are', async () => {
    const kept = `${journal}kept`;
    const dropped = `${journal}dropped`;

    await json.commit({
      put: [
        { type: recordType, id: 'r1', value: flatRecord('g', 1) },
        { type: recordType, id: 'r2', value: flatRecord('g', 2) },
      ],
      append: [
        {
          stream: kept,
          events: [flatEntry('a'), flatEntry('b'), flatEntry('c')],
        },
        { stream: dropped, events: [flatEntry('d')] },
      ],
    });

    await assert.rejects(
      json.commit({
        expect: [{ type: recordType, id: 'r1', revision: 5 }],
        delete: [{ type: recordType, id: 'r2' }],
      }),
      (error: unknown) =>
        isContractError(error) && error.code === 'revision_conflict',
    );
    assert.notEqual(await json.get({ type: recordType, id: 'r2' }), undefined);

    await json.commit({
      expect: [{ type: recordType, id: 'r1', revision: 1 }],
      delete: [{ type: recordType, id: 'r2' }],
      truncate: { stream: kept, afterSequence: 1 },
      dropStreams: [dropped],
    });

    assert.equal(await json.get({ type: recordType, id: 'r2' }), undefined);
    assert.equal((await json.get({ type: recordType, id: 'r1' }))?.revision, 1);

    const keptPage = await json.read({
      stream: kept,
      afterSequence: 0,
      limit: 10,
    });

    assert.deepEqual(
      keptPage.entries.map(({ value }) => value),
      [flatEntry('a')],
    );
    assert.equal(keptPage.lastSequence, 3);

    const droppedPage = await json.read({
      stream: dropped,
      afterSequence: 0,
      limit: 10,
    });

    assert.deepEqual(droppedPage.entries, []);
    assert.equal(droppedPage.lastSequence, 0);
  });

  // 10
  test('health passes the engine answer', async () => {
    const expected = await opened.storage.health();
    const health = await json.health();

    assert.equal(health.status, expected.status);
    assert.equal(health.writable, expected.writable);
    assert.deepEqual(Object.keys(health).sort(), Object.keys(expected).sort());
  });
});

describe('jsonStorage with no codec', () => {
  // 8
  test('a type or stream without a codec is invalid_input before any call', async () => {
    let calls = 0;
    const count = (): never => {
      calls += 1;
      throw new Error('the stub was called');
    };
    const stub: Storage = {
      get: count,
      query: count,
      read: count,
      commit: count,
      health: count,
      putBlob: count,
      getBlob: count,
      deleteBlob: count,
      watch: count,
    };
    const json = jsonStorage(stub, codecs());
    const otherType = 'conformance.other/v1';
    const otherStream = 'conformance.other/s1';

    await assert.rejects(
      async () => json.get({ type: otherType, id: 'x' }),
      invalidInput(),
    );
    await assert.rejects(
      async () =>
        json.query({ type: otherType, index: 'byGroup', equals: [], limit: 1 }),
      invalidInput(),
    );
    await assert.rejects(
      async () =>
        json.commit({ put: [{ type: otherType, id: 'x', value: {} }] }),
      invalidInput(),
    );
    await assert.rejects(
      async () =>
        json.commit({
          append: [{ stream: otherStream, events: [{ text: 'a' }] }],
        }),
      invalidInput(),
    );
    await assert.rejects(
      async () =>
        json.read({ stream: otherStream, afterSequence: 0, limit: 1 }),
      invalidInput(),
    );
    assert.equal(calls, 0, 'no call reached the storage');
  });
});
