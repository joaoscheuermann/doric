// S81: `mcp`'s storage/v2 codecs (spec `docs/designs/grpc-processes.md`,
// T4.1, AC4.1, T4.29, :1766). Every `mcp.server/v1` document today's writer
// stores converts to a `ServerDocument` and back with no key dropped (absent
// stays absent, `clientInformation` and `discoveryState` keep every key and
// null), survives the binary wire, and reads back as written through
// `jsonStorage` with `mcpCodecs` over the `sqlite` engine
// (`openTestStorage('mcp', mcpStorageFiles)`), where the stored
// `clientInformation` shape rule refuses a client secret or a missing
// `client_id`.

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';

import { equals, fromBinary, toBinary } from '@bufbuild/protobuf';
import { createdKey } from 'runtime/contracts';
import { type JsonCodec, type JsonStorage, jsonStorage } from 'storage';
import { openTestStorage, type TestStorage } from 'storage/testing';

import {
  file_doric_mcp_server_v1_server,
  ServerDocumentSchema,
  type ServerDocument as ServerMessage,
} from '../src/contracts/gen/doric/mcp/server/v1/server_pb.js';
import { serverType } from '../src/host/store.js';
import { mcpCodecs, mcpStorageFiles } from '../src/host/store-codecs.js';
import { codeOf } from './support/wait.js';

const SERVER = 'mcp.server/v1';

const P = '3f0c8a52-7d1e-4b6a-9c2f-0a1b2c3d4e5f';
const OTHER_PROJECT = 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f';
const STDIO_ID = '8a6b5c4d-3e2f-4a1b-9c0d-1e2f3a4b5c6d';
const HTTP_ID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const BARE_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const SECRETLESS_ID = '9e8d7c6b-5a49-4382-a716-05f4e3d2c1b0';
const ELSEWHERE_ID = '5b4a3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d';

const at = (minute: number) =>
  `2026-11-28T12:${String(minute).padStart(2, '0')}:00.000Z`;

const stamps = (id: string, minute: number) => ({
  createdKey: createdKey(at(minute), id),
  createdAt: at(minute),
  updatedAt: at(minute + 1),
});

/** Test 1: a stdio server with nothing optional set. */
const minimalStdio = (id = STDIO_ID, project = P, minute = 0) => ({
  name: 'Local tools',
  enabled: false,
  transport: {
    kind: 'stdio' as const,
    command: 'npx',
    args: [],
    env: [],
  },
  id,
  projectId: project,
  ...stamps(id, minute),
});

/** Test 2: an http server with every field set, OAuth state included. */
const fullHttp = (id = HTTP_ID, project = P, minute = 2) => ({
  name: 'GitHub Copilot',
  enabled: true,
  transport: {
    kind: 'http' as const,
    url: 'https://mcp.example.com/mcp',
    headers: [
      { name: 'X-Team', value: 'doric' },
      { name: 'Authorization', credentialId: 'credential-7' },
    ],
    clientName: 'Doric Desktop',
    scopes: ['repo', 'read:user'],
    clientInfo: { name: 'doric-desktop', version: '2.1.0' },
  },
  id,
  projectId: project,
  ...stamps(id, minute),
  oauth: {
    clientInformation: {
      client_id: 'client-abc',
      client_id_issued_at: 1_764_331_200,
      redirect_uris: ['http://127.0.0.1:4100/callback'],
      registration: { grant_types: ['authorization_code'], nested: { a: 1 } },
      logo_uri: null,
    },
    discoveryState: {
      authorizationServerUrl: 'https://auth.example.com',
      authorizationServerMetadata: {
        issuer: 'https://auth.example.com',
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
      },
      resourceMetadata: { resource: 'https://mcp.example.com/mcp' },
    },
    tokenType: 'Bearer',
    scope: 'repo read:user',
    accessCredentialId: 'credential-8',
    refreshCredentialId: 'credential-9',
    clientSecretCredentialId: 'credential-10',
  },
});

/** Test 3: an http server without scopes, empty clientInfo and oauth. */
const bareHttp = (id = BARE_ID, project = P, minute = 4) => ({
  name: 'Bare',
  enabled: true,
  transport: {
    kind: 'http' as const,
    url: 'http://localhost:8080/mcp',
    headers: [],
    clientInfo: {},
  },
  id,
  projectId: project,
  ...stamps(id, minute),
  oauth: {},
});

/** Test 3: client information written with an explicit undefined secret. */
const secretlessHttp = () => ({
  ...bareHttp(SECRETLESS_ID, P, 6),
  name: 'Secretless',
  oauth: {
    clientInformation: { client_id: 'client-xyz', client_secret: undefined },
  },
});

/** What `secretlessHttp` reads back as: the undefined key left out. */
const secretlessRead = () => ({
  ...bareHttp(SECRETLESS_ID, P, 6),
  name: 'Secretless',
  oauth: { clientInformation: { client_id: 'client-xyz' } },
});

interface Fixture {
  readonly name: string;
  readonly id: string;
  readonly value: Record<string, unknown>;
  /** What reads back, when it differs from `value`. */
  readonly read?: Record<string, unknown>;
}

const fixtures: readonly Fixture[] = [
  { name: 'minimal stdio server', id: STDIO_ID, value: minimalStdio() },
  { name: 'full http server', id: HTTP_ID, value: fullHttp() },
  { name: 'bare http server', id: BARE_ID, value: bareHttp() },
  {
    name: 'http server with an undefined client_secret',
    id: SECRETLESS_ID,
    value: secretlessHttp(),
    read: secretlessRead(),
  },
];

/** The fixture is a document today's writer stores. */
const assertStored = (value: unknown) => {
  const parsed = serverType.schema.safeParse(value);
  assert.ok(parsed.success, `fixture is valid: ${String(parsed.error)}`);
};

/** `mcpCodecs`'s codec of `mcp.server/v1`, failing the case when it has none. */
const serverCodec = (): JsonCodec => {
  const codec = Object.hasOwn(mcpCodecs.types, SERVER)
    ? mcpCodecs.types[SERVER]
    : undefined;
  assert.ok(codec !== undefined, `mcpCodecs maps ${SERVER}`);

  return codec;
};

/** `value` as a message, with every key it dropped. */
const messageOf = (value: unknown) => {
  const dropped: string[] = [];
  const message = serverCodec().toMessage(value, dropped) as ServerMessage;

  return { message, dropped };
};

const assertBinaryRoundTrip = (message: ServerMessage) => {
  const decoded = fromBinary(
    ServerDocumentSchema,
    toBinary(ServerDocumentSchema, message),
  );
  assert.ok(
    equals(ServerDocumentSchema, decoded, message),
    'fromBinary(toBinary(m)) equals m',
  );
};

describe('mcpCodecs: mcp.server/v1 as a ServerDocument', () => {
  // 1
  test('a minimal stdio server converts with nothing dropped and reads back as written', () => {
    const value = minimalStdio();
    assertStored(value);

    const { message, dropped } = messageOf(value);

    assert.deepEqual(dropped, []);
    assert.equal(message.transport?.kind.case, 'stdio');
    assert.deepEqual(serverCodec().fromMessage(message), value);
    assertBinaryRoundTrip(message);
  });

  // 2
  test('a full http server keeps every key, nested value and null', () => {
    const value = fullHttp();
    assertStored(value);

    const { message, dropped } = messageOf(value);

    assert.deepEqual(dropped, []);
    assert.equal(message.transport?.kind.case, 'http');
    assert.deepEqual(serverCodec().fromMessage(message), value);
    assertBinaryRoundTrip(message);
  });

  // 3
  test('what is absent stays absent: no scopes, empty clientInfo and oauth, an undefined client_secret', () => {
    const bare = bareHttp();
    assertStored(bare);
    const secretless = secretlessHttp();
    assertStored(secretless);

    const bareMessage = messageOf(bare);
    const bareRead = serverCodec().fromMessage(bareMessage.message);
    const secretlessMessage = messageOf(secretless);

    assert.deepEqual(bareMessage.dropped, []);
    assert.deepEqual(bareRead, bare);
    assert.ok(
      !Object.hasOwn(
        (bareRead as { transport: Record<string, unknown> }).transport,
        'scopes',
      ),
      'absent scopes read back absent, not []',
    );
    assert.deepEqual(secretlessMessage.dropped, []);
    assert.deepEqual(
      serverCodec().fromMessage(secretlessMessage.message),
      secretlessRead(),
    );
  });

  // 6
  test('exports: the one server file, and a codec for mcp.server/v1 only, with no streams', () => {
    assert.equal(mcpStorageFiles.length, 1);
    assert.equal(mcpStorageFiles[0], file_doric_mcp_server_v1_server);
    assert.deepEqual(Object.keys(mcpCodecs.types), [SERVER]);
    assert.equal(mcpCodecs.types[SERVER]?.schema, ServerDocumentSchema);
    assert.deepEqual(Object.keys(mcpCodecs.streams), []);
  });
});

describe('mcpCodecs over the sqlite engine', () => {
  let opened: TestStorage;
  let json: JsonStorage;

  before(async () => {
    opened = await openTestStorage('mcp', mcpStorageFiles);
    json = jsonStorage(opened.storage, mcpCodecs);
  });

  after(async () => {
    await opened?.close();
  });

  beforeEach(async () => {
    await opened.reset();
  });

  // 4
  for (const fixture of fixtures)
    test(`${fixture.name} reads back as written`, async () => {
      assertStored(fixture.value);

      await json.commit({
        put: [{ type: SERVER, id: fixture.id, value: fixture.value }],
      });
      const stored = await json.get({ type: SERVER, id: fixture.id });

      assert.deepEqual(stored?.value, fixture.read ?? fixture.value);
    });

  // 4
  test('byProject lists the Project’s servers in createdKey order, two per page, the last page without a cursor', async () => {
    // Written out of creation order, beside another Project's server.
    const servers = [
      bareHttp(BARE_ID, P, 4),
      minimalStdio(STDIO_ID, P, 0),
      minimalStdio(ELSEWHERE_ID, OTHER_PROJECT, 1),
      fullHttp(HTTP_ID, P, 2),
    ];
    for (const value of servers) assertStored(value);
    await json.commit({
      put: servers.map((value) => ({ type: SERVER, id: value.id, value })),
    });

    const query = {
      type: SERVER,
      index: 'byProject',
      equals: [P],
      order: 'asc' as const,
      limit: 2,
    };
    const first = await json.query(query);
    assert.ok(first.cursor !== undefined, 'a cursor after the first page');
    const second = await json.query({ ...query, cursor: first.cursor });

    assert.deepEqual(
      first.items.map(({ id }) => id),
      [STDIO_ID, HTTP_ID],
    );
    assert.deepEqual(
      second.items.map(({ id }) => id),
      [BARE_ID],
    );
    assert.equal(second.cursor, undefined);
    assert.deepEqual(
      [...first.items, ...second.items].map(({ value }) => value),
      [minimalStdio(), fullHttp(), bareHttp()],
    );
  });

  // 5
  for (const [name, clientInformation] of [
    [
      'holding a client_secret',
      { client_id: 'client-abc', client_secret: 's' },
    ],
    ['without a client_id', { client_name: 'Doric' }],
  ] as const)
    test(`client information ${name} is invalid_input, and nothing is stored`, async () => {
      // A valid document commits, so the refusal below is the shape rule's.
      await json.commit({
        put: [{ type: SERVER, id: HTTP_ID, value: fullHttp() }],
      });
      const value = {
        ...bareHttp(),
        oauth: { clientInformation },
      };

      await assert.rejects(
        json.commit({ put: [{ type: SERVER, id: BARE_ID, value }] }),
        (error: unknown) => {
          assert.equal(codeOf(error), 'invalid_input', String(error));
          return true;
        },
      );
      assert.equal(await json.get({ type: SERVER, id: BARE_ID }), undefined);
    });
});
