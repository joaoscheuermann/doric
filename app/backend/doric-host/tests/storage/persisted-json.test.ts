// The conversion of 1.x's stored values into 2.0 messages (spec
// `docs/designs/grpc-processes.md`, "Persisted data", step 6 and the table at
// 1765-1772; slice S86, T4.1, AC4.1), and the frozen list of 1.x's
// migrations (step 3). No database: the fixtures of `persisted-v1.ts` are
// converted through the messages of the staged descriptors in
// `app/backend/doric-host/dist/bundles`, which `doric-host:build` stages.

import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import test, { before, describe } from 'node:test';
import { fileURLToPath } from 'node:url';

import { equals, fromBinary, toBinary, toJson } from '@bufbuild/protobuf';
import { discoverBundles } from 'bundle';
import { readStagedCatalogIndex } from 'bundle/platform';

import { legacyMigrations } from '../../src/storage/legacy/schema.js';
import {
  ConversionError,
  type Converted,
  convertCredential,
  convertDocument,
  convertEntry,
  type StoredMessages,
  storedMessages,
} from '../../src/storage/persisted-json.js';
import { migrationDirectory } from '../helpers/persistence-fixture.js';
import {
  credentials,
  type DocumentFixture,
  entries,
  gitCredentialId,
  mcpServer,
  plainDocuments,
  sealedGitSecret,
  settings,
  thread,
  threadStream,
  tokenCredentialId,
} from './persisted-v1.js';

/** The repository's root, from `dist-tests/tests/storage`. */
const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
  '..',
);

const bundlesPath = join(repositoryRoot, 'app/backend/doric-host/dist/bundles');

let messages: StoredMessages;

before(async () => {
  const ids = (await discoverBundles(bundlesPath)).map(
    (bundle) => bundle.read?.manifest.id ?? basename(bundle.dir),
  );

  messages = storedMessages(
    (await readStagedCatalogIndex(bundlesPath, ids)).registry,
  );
});

/**
 * Asserts that `converted` is the message `typeName` whose canonical JSON is
 * `expected`, that it dropped exactly `dropped`, and that it survives the
 * binary form (C1).
 */
const assertConverted = (
  converted: Converted,
  expected: {
    readonly typeName: string;
    readonly json: unknown;
    readonly dropped: readonly string[];
  },
): void => {
  const { schema, message, bytes } = converted;

  assert.equal(schema.typeName, expected.typeName);
  assert.deepEqual(
    toJson(schema, message, { registry: messages.registry }),
    expected.json,
  );
  assert.deepEqual([...converted.dropped].sort(), [...expected.dropped].sort());
  assert.ok(
    equals(schema, fromBinary(schema, toBinary(schema, message)), message),
    'fromBinary(toBinary(m)) equals m',
  );
  assert.ok(
    equals(schema, fromBinary(schema, bytes), message),
    'bytes is the binary form of the message',
  );
};

const convertFixture = (fixture: DocumentFixture): Converted =>
  convertDocument(messages, fixture.type, fixture.id, fixture.value);

const assertDocument = (fixture: DocumentFixture): void =>
  assertConverted(convertFixture(fixture), {
    typeName: fixture.typeName,
    json: fixture.expected,
    dropped: fixture.dropped,
  });

/** A copy of `value` with `edit` applied to it; `value` is not changed. */
const edited = <T>(value: T, edit: (copy: T) => void): T => {
  const copy = structuredClone(value);

  edit(copy);

  return copy;
};

/** Whether `error` is a `ConversionError` that `matches`. */
const conversionError =
  (matches: (error: ConversionError) => boolean) =>
  (error: unknown): boolean =>
    error instanceof ConversionError && matches(error);

describe('persisted-json: 1.x values to 2.0 messages', () => {
  test('P1: core.settings/v1 holding host-config.configuration/v1 nests its value as message JSON, drops unknown keys under value. and removes nulls', () => {
    const original = structuredClone(settings.value);

    assertDocument(settings);
    assert.deepEqual(settings.value, original, 'the 1.x value is not changed');
  });

  for (const fixture of plainDocuments) {
    test(`P2: ${fixture.type} converts with nothing dropped`, () => {
      assertDocument(fixture);
    });
  }

  test('P3: mcp.server/v1 nests the flat transport and keeps every key of clientInformation and discoveryState', () => {
    assertDocument(mcpServer);
  });

  test('P3: mcp.server/v1 whose clientInformation holds a client_secret does not convert', () => {
    const value = edited(mcpServer.value, (copy) => {
      const oauth = copy.oauth as {
        clientInformation: Record<string, unknown>;
      };

      oauth.clientInformation.client_secret = 'shh';
    });

    assert.throws(
      () => convertDocument(messages, mcpServer.type, mcpServer.id, value),
      conversionError(() => true),
    );
  });

  test('P4: runtime.thread/v1 reads 1.x pending as PendingPrompts and reports the dropped source keys at pending[]', () => {
    assertDocument(thread);
  });

  for (const entry of entries) {
    test(`P5: ${entry.name}`, () => {
      const converted = convertEntry(messages, threadStream, entry.value);

      assert.equal(converted.prefix, 'runtime.thread.events/');
      assertConverted(converted, {
        typeName: 'doric.runtime.thread.v1.ThreadEventEnvelope',
        json: entry.expected,
        dropped: entry.dropped,
      });
    });
  }

  test('P5: the S62-encoded comments.added/v1 gives the same message as the flat one', () => {
    const [flat] = entries;
    const s62 = entries.find(({ sequence }) => sequence === 7);

    assert.ok(flat !== undefined && s62 !== undefined);

    const fromFlat = convertEntry(messages, threadStream, flat.value);
    const fromS62 = convertEntry(messages, threadStream, s62.value);

    assert.ok(equals(fromFlat.schema, fromFlat.message, fromS62.message));
  });

  test('P6: a credential row with a secret becomes core.credential/v1 with sealedSecret', () => {
    const row = credentials.find(({ id }) => id === gitCredentialId);

    assert.ok(row !== undefined);
    assertConverted(convertCredential(messages, row), {
      typeName: 'doric.core.credential.v1.Credential',
      json: {
        id: gitCredentialId,
        kind: 'GIT',
        name: 'github',
        username: 'jao',
        email: 'jao@example.com',
        sealedSecret: sealedGitSecret,
        createdAt: '2026-09-25T10:00:00.000Z',
        updatedAt: '2026-10-01T11:30:00.250Z',
      },
      dropped: [],
    });
  });

  test('P6: a credential row with NULL username, email and secret leaves them absent', () => {
    const row = credentials.find(({ id }) => id === tokenCredentialId);

    assert.ok(row !== undefined);
    assertConverted(convertCredential(messages, row), {
      typeName: 'doric.core.credential.v1.Credential',
      json: {
        id: tokenCredentialId,
        kind: 'API_TOKEN',
        name: 'OPENAI_API_KEY',
        createdAt: '2026-09-25T10:00:00.000Z',
        updatedAt: '2026-09-25T10:00:00.000Z',
      },
      dropped: [],
    });
  });

  test('P7: a document type with no message is a ConversionError naming the type', () => {
    assert.throws(
      () => convertDocument(messages, 'ghost.thing/v1', 'ghost-1', {}),
      conversionError(({ message }) => message.includes('ghost.thing/v1')),
    );
  });

  test('P7: a stream with no declared prefix is a ConversionError naming the stream', () => {
    assert.throws(
      () => convertEntry(messages, 'ghost.events/x', {}),
      conversionError(({ message }) => message.includes('ghost.events/x')),
    );
  });

  test('P7: a core.settings/v1 id with no settings message is a ConversionError naming the id', () => {
    assert.throws(
      () =>
        convertDocument(
          messages,
          'core.settings/v1',
          'ghost.settings/v1',
          settings.value,
        ),
      conversionError(({ message }) => message.includes('ghost.settings/v1')),
    );
  });

  test('P7: a discriminator naming no case is a ConversionError at its path', () => {
    const value = edited(mcpServer.value, (copy) => {
      (copy.transport as Record<string, unknown>).kind = 'websocket';
    });

    assert.throws(
      () => convertDocument(messages, mcpServer.type, mcpServer.id, value),
      conversionError(({ path }) => path === 'transport.kind'),
    );
  });

  test('P7: a protovalidate violation is a ConversionError at the field path', () => {
    const value = edited(thread.value, (copy) => {
      copy.id = 'not-a-uuid';
    });

    assert.throws(
      () => convertDocument(messages, thread.type, 'not-a-uuid', value),
      conversionError(({ path }) => path === 'id'),
    );
  });
});

describe('legacy/schema', () => {
  test("P8: legacyMigrations lists the fixture chain's 22 directory names, the last being drop_legacy_runtime_tables", async () => {
    const names = (await readdir(migrationDirectory)).sort();

    assert.equal(names.length, 22);
    assert.deepEqual([...legacyMigrations], names);
    assert.equal(
      legacyMigrations[legacyMigrations.length - 1],
      '20261117000000_drop_legacy_runtime_tables',
    );
  });
});
