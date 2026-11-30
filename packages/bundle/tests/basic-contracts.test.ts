import assert from 'node:assert/strict';
import test from 'node:test';

import { z } from 'zod';

import {
  builtinCredentialKinds,
  type CatalogSnapshot,
  type ContractErrorCode,
  type ContractTool,
  type CredentialKindDefinition,
  contractErrorCodes,
  credentialFieldsMessage,
  credentialFieldsSatisfied,
  credentialKindDefinitionSchema,
  eventSinkSpecSchema,
  isContractError,
  isSecretsView,
  SecretsV1,
  type SecretsView,
  SettingsV1,
  secretsMethods,
  settingsEntrySchema,
  settingsMethods,
  storageIdentitySchema,
  toolsMethods,
} from '../src/contracts/index.js';
import {
  catalogSnapshotSchema,
  storageIdentitySchema as platformStorageIdentitySchema,
} from '../src/contracts/platform.js';
import { platformSchemaDocuments } from '../src/index.js';
import { createTestServices } from '../src/testing/index.js';
import { basicProvider } from './support/basic.js';

const codeOf = (expected: string) => (error: unknown) =>
  isContractError(error) && error.code === expected;

const accepts =
  (schema: { safeParse(value: unknown): { success: boolean } }) =>
  (value: unknown) =>
    schema.safeParse(value).success;

const uuid = '0b8f4d1e-3c2a-4f6b-9a7d-5e1c2b3a4d5f';

// storage identity ----------------------------------------------------------

void test('a storage identity is a UUID host ID with a positive generation', () => {
  // It lives with the platform's contracts and bundle/contracts still exports it.
  assert.equal(storageIdentitySchema, platformStorageIdentitySchema);

  const identity = accepts(storageIdentitySchema);

  assert.ok(identity({ hostId: uuid, storageGeneration: 1 }));
  assert.equal(identity({ hostId: 'host-1', storageGeneration: 1 }), false);
  assert.equal(identity({ hostId: uuid, storageGeneration: 0 }), false);
});

// secrets/v1 ------------------------------------------------------------------

const view: SecretsView = {
  list: () => [{ id: 'c1', kind: 'API_TOKEN', name: 'openai', secret: 's1' }],
  redactions: () => ['s1'],
  addRedaction: () => undefined,
};

const secretsFixture = () => {
  const received: { input: unknown; aborted: boolean | undefined }[] = [];
  const signal = new AbortController().signal;
  const services = createTestServices({
    bundle: { id: 'consumer' },
    provide: [
      basicProvider(SecretsV1.id, secretsMethods, {
        resolveByKind: (input: never, call) => {
          received.push({ input, aborted: call.signal.aborted });

          return undefined;
        },
        redactions: () => ['s1', 'added'],
        registerReferences: (source: never) => {
          received.push({
            input: [...(source as () => Iterable<string>)()],
            aborted: undefined,
          });

          return { dispose: () => undefined };
        },
        view: () => view,
      }),
    ],
  });

  return { services, received, signal };
};

void test('resolveByKind takes a kind, optional exclusions and an optional call', async () => {
  const { services, received, signal } = secretsFixture();
  const secrets = services.services.use(SecretsV1);

  await secrets.resolveByKind('API_TOKEN');
  await secrets.resolveByKind('API_TOKEN', { exclude: ['c1'] });
  await secrets.resolveByKind('GIT', undefined, services.call());
  await secrets.resolveByKind('GIT', { exclude: [] }, { signal });
  // A lone call-options object is the call, not the exclusions.
  await secrets.resolveByKind('GIT', { signal } as never);

  assert.deepEqual(
    received.map(({ input }) => input),
    [
      ['API_TOKEN'],
      ['API_TOKEN', { exclude: ['c1'] }],
      ['GIT', undefined],
      ['GIT', { exclude: [] }],
      ['GIT'],
    ],
  );
  assert.throws(
    () => secrets.resolveByKind('API_TOKEN', { exclude: [1] } as never),
    codeOf('invalid_input'),
  );
  assert.throws(
    () => secrets.resolveByKind('API_TOKEN', { claimed: ['c1'] } as never),
    codeOf('invalid_input'),
  );
  // A malformed kind name is refused here; a well-formed name nothing registers
  // is the host's `unknown_kind`.
  assert.throws(
    () => secrets.resolveByKind('api_token' as never),
    codeOf('invalid_input'),
  );

  await services.dispose();
});

void test('view and registerReferences stay local; redactions is serializable', async () => {
  const { services, received } = secretsFixture();
  const secrets = services.services.use(SecretsV1);

  assert.equal(secrets.view(), view);
  assert.deepEqual(await secrets.redactions(), ['s1', 'added']);

  const registration = secrets.registerReferences(() => new Set(['c1']));

  assert.equal(typeof registration.dispose, 'function');
  assert.deepEqual(received.at(-1)?.input, ['c1']);
  assert.throws(
    () => secrets.registerReferences(['c1'] as never),
    codeOf('invalid_input'),
  );

  // The published schema marks the local members; redactions stays JSON.
  const defs = (
    platformSchemaDocuments().get('contracts/secrets/v1.json') as {
      $defs: Record<string, unknown>;
    }
  ).$defs;

  assert.deepEqual(defs['view.output'], { 'x-doric-local': true });
  assert.deepEqual(defs['registerReferences.input'], {
    'x-doric-local': true,
  });
  assert.deepEqual(defs['redactions.output'], {
    type: 'array',
    items: { type: 'string' },
  });

  await services.dispose();
});

void test('a secrets view must expose list, redactions and addRedaction', async () => {
  assert.ok(isSecretsView(view));
  assert.equal(isSecretsView({ list: () => [], redactions: () => [] }), false);
  assert.equal(isSecretsView(null), false);

  const services = createTestServices({
    bundle: { id: 'consumer' },
    provide: [
      basicProvider(SecretsV1.id, secretsMethods, { view: () => ({}) }),
    ],
  });

  assert.throws(
    () => services.services.use(SecretsV1).view(),
    codeOf('invalid_output'),
  );

  await services.dispose();
});

// The rules as the registrations state them: the two built-in kinds, and GIT as
// the git bundle registers it.
const rules = {
  API_TOKEN: { id: 'API_TOKEN', required: ['secret'], optional: [] },
  USERNAME_PASSWORD: {
    id: 'USERNAME_PASSWORD',
    required: ['username', 'secret'],
    optional: [],
  },
  GIT: { id: 'GIT', required: ['username', 'email'], optional: [] },
} satisfies Record<string, CredentialKindDefinition>;

void test('the credential field rule: required fields present, every other field absent', () => {
  const cases: readonly [
    keyof typeof rules,
    Record<string, string>,
    boolean,
  ][] = [
    ['API_TOKEN', { secret: 'sk' }, true],
    ['API_TOKEN', { secret: '' }, true],
    ['API_TOKEN', {}, false],
    ['API_TOKEN', { secret: 'sk', username: 'me' }, false],
    ['USERNAME_PASSWORD', { username: 'me', secret: 'pw' }, true],
    ['USERNAME_PASSWORD', { username: 'me' }, false],
    [
      'USERNAME_PASSWORD',
      { username: 'me', secret: 'pw', email: 'a@b.c' },
      false,
    ],
    ['GIT', { username: 'me', email: 'me@example.com' }, true],
    ['GIT', { username: 'me', email: 'me@example.com', secret: 's' }, false],
    ['GIT', { email: 'me@example.com' }, false],
  ];

  for (const [kind, values, expected] of cases) {
    assert.equal(
      credentialFieldsSatisfied(rules[kind], values),
      expected,
      `${kind} ${JSON.stringify(values)}`,
    );
  }

  assert.deepEqual(
    builtinCredentialKinds.map(({ id }) => id),
    ['API_TOKEN', 'USERNAME_PASSWORD'],
  );
});

void test('the credential field rule reads as the API rejection message', () => {
  assert.equal(
    credentialFieldsMessage(rules.API_TOKEN),
    'A API_TOKEN credential requires secret and carries no other field.',
  );
  assert.equal(
    credentialFieldsMessage(rules.USERNAME_PASSWORD),
    'A USERNAME_PASSWORD credential requires username, secret and carries no other field.',
  );
  assert.equal(
    credentialFieldsMessage(rules.GIT),
    'A GIT credential requires username, email and carries no other field.',
  );
});

void test('a registered kind names a pattern-shaped id and no field both required and optional', () => {
  assert.equal(
    credentialKindDefinitionSchema.safeParse(rules.GIT).success,
    true,
  );
  assert.equal(
    credentialKindDefinitionSchema.safeParse({
      id: 'GIT',
      required: ['username'],
      optional: ['username'],
    }).success,
    false,
  );
  assert.equal(
    credentialKindDefinitionSchema.safeParse({ ...rules.GIT, id: 'git' })
      .success,
    false,
  );
});

// settings/v1 and events/v1 -------------------------------------------------

void test('a settings entry carries its write time and the global generation', async () => {
  const entry = {
    value: { a: 1 },
    revision: 3,
    version: '1.0.0',
    updatedAt: '2026-10-09T12:00:00.000Z',
    generation: 9,
  };

  assert.ok(accepts(settingsEntrySchema)(entry));
  assert.equal(
    accepts(settingsEntrySchema)({ value: 1, revision: 1, version: '1.0.0' }),
    false,
  );
  assert.equal(
    accepts(settingsEntrySchema)({ ...entry, revision: 1.5 }),
    false,
  );
  assert.throws(
    () =>
      createTestServices({
        bundle: { id: 'consumer' },
        provide: [basicProvider(SettingsV1.id, settingsMethods, {}, ['entry'])],
      }),
    codeOf('contract_mismatch'),
  );
});

void test('an event sink names its scope keys, unique and within the scope grammar, and every placeholder among them', () => {
  const sink = {
    scopeKeys: ['projectId', 'threadId', 'promptId'],
    stream: 'runtime.thread.events/{threadId}',
    scopeDescription: 'a project, a Thread and a prompt',
  };

  assert.ok(accepts(eventSinkSpecSchema)(sink));
  assert.ok(
    accepts(eventSinkSpecSchema)({ scopeKeys: ['a'], stream: 'x.y/z' }),
  );
  // A placeholder that is not a scope key, a repeated key, a key outside the
  // grammar, an empty key list and an extra field are all refused.
  assert.equal(
    accepts(eventSinkSpecSchema)({ ...sink, stream: 'runtime.x/{other}' }),
    false,
  );
  assert.equal(
    accepts(eventSinkSpecSchema)({
      ...sink,
      scopeKeys: ['threadId', 'threadId'],
    }),
    false,
  );
  assert.equal(
    accepts(eventSinkSpecSchema)({ ...sink, scopeKeys: ['9lives'] }),
    false,
  );
  assert.equal(accepts(eventSinkSpecSchema)({ ...sink, scopeKeys: [] }), false);
  assert.equal(accepts(eventSinkSpecSchema)({ ...sink, extra: true }), false);
  assert.equal(
    accepts(eventSinkSpecSchema)({
      ...sink,
      scopeKeys: Array.from({ length: 17 }, (_, index) => `key${index}`),
    }),
    false,
  );
});

// errors and catalog ----------------------------------------------------------

void test('storage, settings, events and secrets codes are platform error codes', () => {
  const expected: readonly ContractErrorCode[] = [
    'revision_conflict',
    'sequence_conflict',
    'unique_conflict',
    'limit_exceeded',
    'unknown_type',
    'invalid_index_value',
    'invalid_stream',
    'unknown_settings',
    'settings_missing',
    'settings_conflict',
    'unknown_event',
    'invalid_scope',
    'credential_missing',
    'credential_invalid',
    'credential_name_taken',
    'credential_kind_immutable',
    'credential_ambiguous',
    'credential_storage_unavailable',
    'credential_key_required',
    'credential_unreadable',
  ];

  for (const code of expected) {
    assert.ok(contractErrorCodes.includes(code), code);
  }
});

void test('a catalog snapshot may carry the storage identity', () => {
  const snapshot: CatalogSnapshot = {
    generation: 1,
    composition: { core: 'core', enabled: ['core'], providers: {} },
    bundles: [],
    order: [],
    contracts: [],
  };

  assert.ok(accepts(catalogSnapshotSchema)(snapshot));
  assert.ok(
    accepts(catalogSnapshotSchema)({
      ...snapshot,
      storage: { hostId: uuid, storageGeneration: 2 },
    }),
  );
  assert.equal(
    accepts(catalogSnapshotSchema)({
      ...snapshot,
      storage: { hostId: 'nope', storageGeneration: 2 },
    }),
    false,
  );
});

// tools/v1 -------------------------------------------------------------------

void test('a tool registration may name a non-empty Project and nothing else', () => {
  const tool: ContractTool = {
    name: 'lookup',
    input: z.object({}),
    output: z.unknown(),
    definition: {
      name: 'lookup',
      inputSchema: { type: 'object' },
      outputSchema: {},
    },
    settings: [],
    execute: async () => undefined,
  };
  const valid = accepts(toolsMethods.register.input);

  assert.ok(valid([tool, { alwaysAvailable: false }]));
  assert.ok(valid([tool, { alwaysAvailable: false, projectId: 'p1' }]));
  assert.equal(valid([tool, { alwaysAvailable: false, projectId: '' }]), false);
  assert.equal(
    valid([tool, { alwaysAvailable: false, projectId: 'p1', scope: 'p1' }]),
    false,
  );
});
