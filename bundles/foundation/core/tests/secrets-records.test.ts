// S82a: core's credential records (spec `docs/designs/grpc-processes.md`,
// T4.4, C1). `createCredentialRecords` serves `secrets.backend/v1` over
// `core.credential/v1` documents of a `storage/v2` client, here the `sqlite`
// engine (`openTestStorage('core', [file_doric_core_credential_v1_credential])`):
// a name is unique within its kind, a rename frees the old name, `list`
// orders by name (bytewise UTF-8) then id, the key rules of today's postgres
// backend hold, and the stored value holds the `v1:` envelope, never the
// plaintext.

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';

import { create } from '@bufbuild/protobuf';
import { isContractError } from 'bundle/contracts';
import { RangeRequestSchema } from 'bundle/contracts/gen/doric/storage/kv/v1/kv_pb.js';
import { openTestStorage, type TestStorage } from 'storage/testing';

import {
  type Credential,
  file_doric_core_credential_v1_credential,
} from '../src/contracts/gen/doric/core/credential/v1/credential_pb.js';
import { createSecretCipher } from '../src/host/secrets/envelope.js';
import {
  CREDENTIAL_TYPE,
  type CredentialRecord,
  type CredentialRecords,
  createCredentialRecords,
} from '../src/host/secrets/records.js';

const caseTimeoutMs = 120_000;

/** 32 bytes of 7, the fixed key of every case unless noted. */
const KEY = Buffer.alloc(32, 7).toString('base64');
/** Another usable key, which cannot open what `KEY` sealed. */
const OTHER_KEY = Buffer.alloc(32, 9).toString('base64');

/** 2026-11-28T12:00:00.000Z and one minute later, as epoch milliseconds. */
const T1 = Date.UTC(2026, 10, 28, 12, 0, 0);
const T1_ISO = '2026-11-28T12:00:00.000Z';
const T2 = Date.UTC(2026, 10, 28, 12, 1, 0);
const T2_ISO = '2026-11-28T12:01:00.000Z';

let opened: TestStorage | undefined;

const engine = (): TestStorage => {
  assert.ok(opened, 'the test storage is open');

  return opened;
};

/** Records over the shared storage, with `key` as `DORIC_CREDENTIAL_KEY`; `null` sets no key. */
const records = (
  key: string | null = KEY,
  now: () => number = () => T1,
): CredentialRecords =>
  createCredentialRecords({
    storage: engine().storage,
    environment: key === null ? {} : { DORIC_CREDENTIAL_KEY: key },
    now,
  });

const credential = (
  id: string,
  kind: string,
  name: string,
  values: Partial<CredentialRecord> = {},
): CredentialRecord => ({ id, kind, name, ...values });

/** Rejects with the `ContractError` of `code`. */
const rejectsWith = async (
  promise: Promise<unknown>,
  code: string,
  message?: string,
): Promise<void> => {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(isContractError(error), `a ContractError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (message !== undefined) assert.equal(error.message, message);

    return true;
  });
};

const collect = async <T>(answer: AsyncIterable<T>): Promise<T[]> => {
  const out: T[] = [];

  for await (const item of answer) out.push(item);

  return out;
};

describe('core credential records', { timeout: caseTimeoutMs }, () => {
  before(async () => {
    opened = await openTestStorage('core', [
      file_doric_core_credential_v1_credential,
    ]);
  });

  beforeEach(async () => {
    await engine().reset();
  });

  after(async () => {
    await opened?.close();
  });

  // Test 1 (T4.4).
  void test('a put credential reads back in plaintext, absent fields stay absent, stamped now', async () => {
    const backend = records();

    await backend.put(
      credential('id-full', 'API_TOKEN', 'github', {
        username: 'jao',
        email: 'jao@example.com',
        secret: 's3cret',
      }),
    );
    await backend.put(credential('id-bare', 'API_TOKEN', 'bare'));

    assert.deepEqual(await backend.get('id-full'), {
      id: 'id-full',
      kind: 'API_TOKEN',
      name: 'github',
      username: 'jao',
      email: 'jao@example.com',
      secret: 's3cret',
      createdAt: T1_ISO,
      updatedAt: T1_ISO,
    });
    assert.deepEqual(await backend.get('id-bare'), {
      id: 'id-bare',
      kind: 'API_TOKEN',
      name: 'bare',
      createdAt: T1_ISO,
      updatedAt: T1_ISO,
    });
    assert.equal(await backend.get('id-unknown'), undefined);
  });

  // Test 2.
  void test('a name taken in the same kind is credential_name_taken; another kind may use it', async () => {
    const backend = records();

    await backend.put(credential('id-1', 'API_TOKEN', 'a'));

    await rejectsWith(
      backend.put(credential('id-2', 'API_TOKEN', 'a')),
      'credential_name_taken',
      'A API_TOKEN credential named "a" is already stored.',
    );
    assert.equal(await backend.get('id-2'), undefined);

    await backend.put(credential('id-3', 'PASSWORD', 'a'));
    assert.equal((await backend.get('id-3'))?.name, 'a');
  });

  // Test 3.
  void test('a rename frees the old name', async () => {
    const backend = records();

    await backend.put(credential('id-1', 'API_TOKEN', 'a'));
    await backend.put(credential('id-1', 'API_TOKEN', 'b'));
    await backend.put(credential('id-2', 'API_TOKEN', 'a'));

    assert.equal((await backend.get('id-1'))?.name, 'b');
    assert.equal((await backend.get('id-2'))?.name, 'a');
  });

  // Test 4.
  void test('list orders by name, bytewise UTF-8, then id', async () => {
    const backend = records();

    await backend.put(credential('id-b', 'API_TOKEN', 'b'));
    await backend.put(credential('id-2', 'API_TOKEN', 'a'));
    await backend.put(credential('id-1', 'PASSWORD', 'a'));
    await backend.put(credential('id-z', 'API_TOKEN', 'Z'));
    await backend.put(credential('id-e', 'API_TOKEN', 'é'));

    assert.deepEqual(
      (await backend.list()).map(({ name, id }) => [name, id]),
      [
        ['Z', 'id-z'],
        ['a', 'id-1'],
        ['a', 'id-2'],
        ['b', 'id-b'],
        ['é', 'id-e'],
      ],
    );
  });

  // Test 5.
  void test('without a key, list and get work while no credential holds a secret', async () => {
    await records().put(credential('id-none', 'API_TOKEN', 'none'));
    await records().put(
      credential('id-empty', 'API_TOKEN', 'empty', { secret: '' }),
    );

    const keyless = records(null);

    assert.deepEqual(
      (await keyless.list()).map(({ id, secret }) => ({ id, secret })),
      [
        { id: 'id-empty', secret: '' },
        { id: 'id-none', secret: undefined },
      ],
    );
    assert.equal((await keyless.get('id-empty'))?.secret, '');

    const none = await keyless.get('id-none');
    assert.ok(none);
    assert.equal('secret' in none, false);
  });

  // Test 6.
  void test('without a key, once one credential holds a secret, reads need the key and so do secret writes', async () => {
    await records().put(
      credential('id-held', 'API_TOKEN', 'held', { secret: 's3cret' }),
    );

    const keyless = records(null);

    await rejectsWith(keyless.list(), 'credential_key_required');
    await rejectsWith(keyless.get('id-held'), 'credential_key_required');
    await rejectsWith(
      keyless.put(credential('id-new', 'API_TOKEN', 'new', { secret: 'x' })),
      'credential_storage_unavailable',
    );
    await rejectsWith(
      keyless.put(credential('id-new', 'API_TOKEN', 'new', { secret: '' })),
      'credential_storage_unavailable',
    );

    await keyless.put(credential('id-plain', 'API_TOKEN', 'plain'));
    assert.equal((await keyless.get('id-plain'))?.name, 'plain');
  });

  // Test 7 (C1: the raw value holds the envelope, never the plaintext).
  void test('the stored value holds a v1 envelope that opens with the key, never the plaintext', async () => {
    const plaintext = 'plaintext-marker-6f81d4ea';

    await records().put(
      credential('id-sealed', 'API_TOKEN', 'sealed', { secret: plaintext }),
    );

    const encoder = new TextEncoder();
    const entries = await collect(
      engine().kv.range(
        create(RangeRequestSchema, {
          start: encoder.encode('core/'),
          end: encoder.encode('core0'),
          limit: 1000,
        }),
      ),
    );
    assert.ok(entries.length > 0, 'core/ holds the credential');
    for (const entry of entries)
      assert.equal(
        Buffer.from(entry.value).includes(Buffer.from(plaintext, 'utf8')),
        false,
      );

    const stored = await engine().storage.get<Credential>({
      type: CREDENTIAL_TYPE,
      id: 'id-sealed',
    });
    const sealed = stored?.value.sealedSecret;
    assert.ok(sealed !== undefined, 'the document holds a sealed secret');
    assert.ok(sealed.startsWith('v1:'));
    assert.equal(sealed.split(':').length, 4);
    assert.equal(createSecretCipher(KEY)?.decrypt(sealed), plaintext);
  });

  // Test 8.
  void test('a stored secret read with another key is credential_unreadable', async () => {
    await records().put(
      credential('id-held', 'API_TOKEN', 'held', { secret: 's3cret' }),
    );

    const wrong = records(OTHER_KEY);

    await rejectsWith(wrong.get('id-held'), 'credential_unreadable');
    await rejectsWith(wrong.list(), 'credential_unreadable');
  });

  // Test 9.
  void test('a malformed key fails list, get and put', async () => {
    const malformed = records('not-a-key');
    const keyError = {
      message: 'DORIC_CREDENTIAL_KEY must be 32 base64-encoded bytes.',
    };

    await assert.rejects(malformed.list(), keyError);
    await assert.rejects(malformed.get('id-1'), keyError);
    await assert.rejects(
      malformed.put(credential('id-1', 'API_TOKEN', 'a')),
      keyError,
    );
  });

  // Test 10.
  void test('an update keeps the stored kind and createdAt and stamps updatedAt now', async () => {
    let now = T1;
    const backend = records(KEY, () => now);

    await backend.put(
      credential('id-1', 'API_TOKEN', 'first', {
        createdAt: '1999-01-01T00:00:00.000Z',
        updatedAt: '1999-01-01T00:00:00.000Z',
      }),
    );

    now = T2;
    await backend.put(
      credential('id-1', 'PASSWORD', 'second', {
        createdAt: '2000-01-01T00:00:00.000Z',
        updatedAt: '2000-01-01T00:00:00.000Z',
      }),
    );

    assert.deepEqual(await backend.get('id-1'), {
      id: 'id-1',
      kind: 'API_TOKEN',
      name: 'second',
      createdAt: T1_ISO,
      updatedAt: T2_ISO,
    });
  });

  // Test 11 (Q4: delete never reads the key).
  void test('delete answers deleted, then missing, and the credential is gone', async () => {
    await records().put(
      credential('id-1', 'API_TOKEN', 'a', { secret: 's3cret' }),
    );

    const keyless = records(null);

    assert.equal(await keyless.delete('id-1'), 'deleted');
    assert.equal(await keyless.delete('id-1'), 'missing');
    assert.equal(await records().get('id-1'), undefined);
  });
});
