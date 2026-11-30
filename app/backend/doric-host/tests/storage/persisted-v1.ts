// T4.1's fixtures (spec `docs/designs/grpc-processes.md`, "Persisted data",
// the table at 1765-1772): stored values as 1.x's writer left them, each with
// the message JSON 2.0 reads it as. 1.x's shapes follow the last 1.x schema,
// commit `4677b54c`, kept byte-identical under
// `tests/fixtures/postgres-v1/migrations/`:
// - the tables: `20261009000000_generic_storage/migration.sql`
//   (`storage_document`, `storage_stream`, `storage_stream_entry`,
//   `storage_blob`) and `20260925000000_add_credential_store/migration.sql`
//   (`credential`, `kind` as TEXT since `20261012000000_registered_credential_kinds`);
// - the settings document: `20261009000000_generic_storage/migration.sql`
//   (`version`, `updatedAt`, `generation`, `value`);
// - the runtime's documents and the thread event envelope:
//   `20261010000000_runtime_documents/migration.sql`.
// A flat union is keyed by its discriminator (`kind`, `form`); `null` stands
// for an absent value; a loose schema let unknown keys through.
//
// The expected JSON is the message's canonical `toJson` (no implicit
// fields), except inside `SettingsDocument.value` and an event's `event`,
// which hold the inner message's JSON with every implicit field (Q9).

import { createCipheriv, createHash } from 'node:crypto';

import type { StorageIdentity } from 'bundle/platform';
import type pg from 'pg';

import { credentialKey } from '../helpers/host.js';

type Json = Record<string, unknown>;

export const projectId = '11111111-1111-4111-8111-111111111111';
export const threadId = '22222222-2222-4222-8222-222222222222';
export const promptId = '33333333-3333-4333-8333-333333333333';
export const mcpServerId = '44444444-4444-4444-8444-444444444444';
export const tokenCredentialId = '55555555-5555-4555-8555-555555555555';
export const gitCredentialId = '66666666-6666-4666-8666-666666666666';

/** The thread's event stream. */
export const threadStream = `runtime.thread.events/${threadId}`;

const at = '2026-10-20T09:30:00.000Z';
const createdKey = (id: string): string => `${at}|${id}`;

/** One stored document: its key, 1.x's value and the expected message. */
export interface DocumentFixture {
  readonly type: string;
  readonly id: string;
  readonly value: Json;
  /** The expected message's `typeName`. */
  readonly typeName: string;
  /** The expected message's canonical JSON. */
  readonly expected: Json;
  /** The dropped paths, in any order. */
  readonly dropped: readonly string[];
}

/** `core.settings/v1` holding `host-config.configuration/v1` (P1). */
export const settings: DocumentFixture = {
  type: 'core.settings/v1',
  id: 'host-config.configuration/v1',
  value: {
    version: '1.0.0',
    updatedAt: at,
    generation: 3,
    value: {
      providers: [
        {
          id: 'openai',
          kind: 'openai',
          configuration: {
            endpoint: 'https://api.openai.com/v1',
            token: tokenCredentialId,
          },
          models: [
            {
              name: 'gpt-5',
              reasonings: ['low', 'high'],
              defaultEffort: 'low',
            },
          ],
          label: 'OpenAI',
        },
        {
          id: 'codex',
          kind: 'codex',
          configuration: { token: tokenCredentialId },
        },
      ],
      models: {
        execution: { providerId: 'openai', model: 'gpt-5', effort: 'high' },
      },
      execution: { maxTurns: 32, maxToolResultChars: null, streaming: true },
      tools: { webSearch: { enabled: 'true' } },
    },
  },
  typeName: 'doric.core.settings.v1.SettingsDocument',
  expected: {
    value: {
      providers: [
        {
          id: 'openai',
          kind: 'openai',
          configuration: {
            endpoint: 'https://api.openai.com/v1',
            token: tokenCredentialId,
          },
          models: [
            {
              name: 'gpt-5',
              reasonings: ['low', 'high'],
              defaultEffort: 'low',
            },
          ],
        },
        {
          id: 'codex',
          kind: 'codex',
          configuration: { token: tokenCredentialId },
          models: [],
        },
      ],
      models: {
        execution: { providerId: 'openai', model: 'gpt-5', effort: 'high' },
      },
      execution: { maxTurns: 32 },
      tools: { webSearch: { enabled: 'true' } },
    },
    version: '1.0.0',
    updatedAt: at,
    generation: 3,
  },
  dropped: ['value.providers[].label', 'value.execution.streaming'],
};

/** The documents that convert with nothing dropped (P2). */
export const plainDocuments: readonly DocumentFixture[] = [
  {
    type: 'core.settings-generation/v1',
    id: 'global',
    value: { generation: 3 },
    typeName: 'doric.core.settings_generation.v1.SettingsGenerationDocument',
    expected: { generation: 3 },
    dropped: [],
  },
  {
    type: 'runtime.project/v1',
    id: projectId,
    value: {
      id: projectId,
      name: 'Doric',
      color: null,
      state: 'ready',
      open: true,
      configRevision: 2,
      configSnapshot: { model: 'gpt-5', tools: null },
      errorCode: null,
      createdAt: at,
      updatedAt: at,
      startedAt: at,
      finishedAt: null,
      createdKey: createdKey(projectId),
    },
    typeName: 'doric.runtime.project.v1.ProjectDocument',
    expected: {
      id: projectId,
      name: 'Doric',
      state: 'ready',
      open: true,
      configRevision: 2,
      configSnapshot: { model: 'gpt-5', tools: null },
      createdAt: at,
      updatedAt: at,
      startedAt: at,
      createdKey: createdKey(projectId),
    },
    dropped: [],
  },
  {
    type: 'runtime.history/v1',
    id: `${threadId}:messages`,
    value: {
      threadId,
      projectId,
      format: 'direct.history/v1',
      part: 'messages',
      value: [
        { role: 'user', content: 'Hello', name: null },
        { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
      ],
    },
    typeName: 'doric.runtime.history.v1.HistoryDocument',
    expected: {
      threadId,
      projectId,
      format: 'direct.history/v1',
      part: 'messages',
      value: [
        { role: 'user', content: 'Hello', name: null },
        { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
      ],
    },
    dropped: [],
  },
  {
    type: 'runtime.attachment/v1',
    id: `sha256-${'ab'.repeat(32)}`,
    value: {
      projectId,
      threadId,
      id: `sha256-${'ab'.repeat(32)}`,
      name: 'screen.png',
      mediaType: 'image/png',
      size: 2048,
      createdAt: at,
    },
    typeName: 'doric.runtime.attachment.v1.AttachmentDocument',
    expected: {
      projectId,
      threadId,
      id: `sha256-${'ab'.repeat(32)}`,
      name: 'screen.png',
      mediaType: 'image/png',
      size: 2048,
      createdAt: at,
    },
    dropped: [],
  },
  {
    type: 'runtime.migration/v1',
    id: 'legacy-prisma',
    value: {
      source: 'prisma-legacy',
      completedAt: at,
      counts: { projects: 1, threads: 1, events: 7, histories: 2 },
    },
    typeName: 'doric.runtime.migration.v1.MigrationDocument',
    expected: {
      source: 'prisma-legacy',
      completedAt: at,
      counts: { projects: 1, threads: 1, events: 7, histories: 2 },
    },
    dropped: [],
  },
];

/** `mcp.server/v1` with a flat `transport` and two loose `Struct`s (P3). */
export const mcpServer: DocumentFixture = {
  type: 'mcp.server/v1',
  id: mcpServerId,
  value: {
    name: 'docs',
    enabled: true,
    transport: {
      kind: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: [{ name: 'X-Team', value: 'core' }],
    },
    id: mcpServerId,
    projectId,
    createdKey: createdKey(mcpServerId),
    createdAt: at,
    updatedAt: at,
    oauth: {
      clientInformation: {
        client_id: 'doric-client',
        redirect_uris: ['http://127.0.0.1:8080/callback'],
        client_name: null,
        software: { id: 'doric', version: 1 },
      },
      discoveryState: {
        authorizationServerUrl: 'https://auth.example.com',
        metadata: { issuer: 'https://auth.example.com', scopes: null },
      },
      tokenType: 'Bearer',
      scope: null,
      accessCredentialId: tokenCredentialId,
    },
  },
  typeName: 'doric.mcp.server.v1.ServerDocument',
  expected: {
    name: 'docs',
    enabled: true,
    transport: {
      http: {
        url: 'https://mcp.example.com/mcp',
        headers: [{ name: 'X-Team', value: 'core' }],
      },
    },
    id: mcpServerId,
    projectId,
    createdKey: createdKey(mcpServerId),
    createdAt: at,
    updatedAt: at,
    oauth: {
      clientInformation: {
        client_id: 'doric-client',
        redirect_uris: ['http://127.0.0.1:8080/callback'],
        client_name: null,
        software: { id: 'doric', version: 1 },
      },
      discoveryState: {
        authorizationServerUrl: 'https://auth.example.com',
        metadata: { issuer: 'https://auth.example.com', scopes: null },
      },
      tokenType: 'Bearer',
      accessCredentialId: tokenCredentialId,
    },
  },
  dropped: [],
};

/** `runtime.thread/v1` with 1.x's `pending` array (P4). */
export const thread: DocumentFixture = {
  type: 'runtime.thread/v1',
  id: threadId,
  value: {
    id: threadId,
    projectId,
    parentThreadId: null,
    name: 'Main',
    state: 'running',
    open: true,
    cwd: '/workspace',
    cwdRepo: null,
    queuePaused: false,
    activePromptId: promptId,
    errorCode: null,
    lastSequence: 7,
    result: null,
    lastStarted: { promptId, at },
    usage: { inputTokens: 10, outputTokens: 5 },
    pending: [
      {
        promptId,
        text: 'Hello',
        revision: 1,
        source: { kind: 'user', clientId: 'desktop' },
        started: true,
        attempts: 1,
        acceptedAt: at,
        acceptedSequence: 1,
      },
    ],
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    finishedAt: null,
    createdKey: createdKey(threadId),
  },
  typeName: 'doric.runtime.thread.v1.ThreadDocument',
  expected: {
    id: threadId,
    projectId,
    name: 'Main',
    state: 'running',
    open: true,
    cwd: '/workspace',
    activePromptId: promptId,
    lastSequence: 7,
    lastStarted: { promptId, at },
    usage: { inputTokens: 10, outputTokens: 5 },
    pending: {
      prompts: [
        {
          promptId,
          text: 'Hello',
          revision: 1,
          source: { user: {} },
          started: true,
          attempts: 1,
          acceptedAt: at,
          acceptedSequence: 1,
        },
      ],
    },
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    createdKey: createdKey(threadId),
  },
  dropped: ['pending[].source.clientId'],
};

/** Every document `seedLegacy` writes. */
export const documents: readonly DocumentFixture[] = [
  settings,
  ...plainDocuments,
  mcpServer,
  thread,
];

/** One entry of the thread's stream (P5). */
export interface EntryFixture {
  readonly name: string;
  readonly sequence: number;
  readonly value: Json;
  /** The expected `ThreadEventEnvelope`'s canonical JSON. */
  readonly expected: Json;
  readonly dropped: readonly string[];
}

const envelope = (type: string, event: unknown): Json => ({
  projectId,
  threadId,
  promptId,
  type,
  event,
});

/** `comments.added/v1`'s message, every implicit field included. */
const commentAdded = {
  commentId: 'comment-1',
  target: {
    kind: 'file',
    id: 'src/app.ts',
    revision: 2,
    anchor: { source: { path: 'src/app.ts', line: 3 } },
  },
  text: 'Rename this.',
  author: 'jao',
  createdAt: at,
};

/** The thread's entries, in sequence order. */
export const entries: readonly EntryFixture[] = [
  {
    name: 'comments.added/v1, flat anchor keyed by form, an unknown key',
    sequence: 1,
    value: envelope('comments.added/v1', {
      commentId: 'comment-1',
      target: {
        kind: 'file',
        id: 'src/app.ts',
        revision: 2,
        anchor: { form: 'source', path: 'src/app.ts', line: 3, color: 'red' },
      },
      text: 'Rename this.',
      author: 'jao',
      createdAt: at,
      inReplyTo: null,
    }),
    expected: envelope('comments.added/v1', commentAdded),
    dropped: ['event.target.anchor.color'],
  },
  {
    name: 'comments.resolved/v1 with an unknown key',
    sequence: 2,
    value: envelope('comments.resolved/v1', {
      commentId: 'comment-1',
      resolved: true,
      by: 'jao',
    }),
    expected: envelope('comments.resolved/v1', {
      commentId: 'comment-1',
      resolved: true,
    }),
    dropped: ['event.by'],
  },
  {
    name: 'runtime.prompt-finished/v1 with a loose source',
    sequence: 3,
    value: envelope('runtime.prompt-finished/v1', {
      status: 'completed',
      text: 'Done.',
      source: { kind: 'user', clientId: 'desktop' },
    }),
    expected: envelope('runtime.prompt-finished/v1', {
      status: 'completed',
      text: 'Done.',
      source: { user: {} },
    }),
    dropped: ['event.source.clientId'],
  },
  {
    name: 'openui.answered/v1',
    sequence: 4,
    value: envelope('openui.answered/v1', {
      questionPromptId: promptId,
      digest: 'cd'.repeat(32),
      answers: [{ id: 'q1', options: ['yes'], other: null }],
    }),
    expected: envelope('openui.answered/v1', {
      questionPromptId: promptId,
      digest: 'cd'.repeat(32),
      answers: [{ id: 'q1', options: ['yes'] }],
    }),
    dropped: [],
  },
  {
    name: 'papercraft.cwd/v1',
    sequence: 5,
    value: envelope('papercraft.cwd/v1', { cwd: '/workspace/app' }),
    expected: envelope('papercraft.cwd/v1', { cwd: '/workspace/app' }),
    dropped: [],
  },
  {
    name: "the executor's tool.finished, kept whole",
    sequence: 6,
    value: envelope('tool.finished', {
      toolCallId: 'call-1',
      name: 'terminal',
      output: { stdout: 'ok', exitCode: 0 },
      error: null,
    }),
    expected: envelope('tool.finished', {
      toolCallId: 'call-1',
      name: 'terminal',
      output: { stdout: 'ok', exitCode: 0 },
      error: null,
    }),
    dropped: [],
  },
  {
    name: 'comments.added/v1 as S62 wrote it (message JSON)',
    sequence: 7,
    value: envelope('comments.added/v1', commentAdded),
    expected: envelope('comments.added/v1', commentAdded),
    dropped: [],
  },
];

/** One entry over the 2.0 limits (plan S87, Q9), seeded after `entries`. */
export interface OversizedEntry {
  readonly name: string;
  readonly sequence: number;
  readonly value: Json;
}

const mib = 1_048_576;

/** A `tool.finished` event whose `record.output` holds 600,000 characters. */
export const longOutputEntry: OversizedEntry = {
  name: 'tool.finished with a 600,000-character record.output',
  sequence: entries.length + 1,
  value: envelope('tool.finished', {
    type: 'tool.finished',
    call: { id: 'call-2', name: 'terminal' },
    record: { id: 'call-2', output: 'o'.repeat(600_000) },
  }),
};

/** An executor event of 4 MiB of text across three strings (2, 1.5 and 0.5 MiB). */
export const largeEventEntry: OversizedEntry = {
  name: 'an executor event of 4 MiB',
  sequence: entries.length + 2,
  value: envelope('tool.output', {
    toolCallId: 'call-3',
    stdout: 'a'.repeat(2 * mib),
    stderr: 'b'.repeat(1.5 * mib),
    log: 'c'.repeat(0.5 * mib),
  }),
};

/**
 * A `tool.finished` event with a 600,000-character `record.output` and a
 * 3 MiB `record.input`: still over 3 MiB after the output cut.
 */
export const stillLargeEntry: OversizedEntry = {
  name: 'tool.finished still over 3 MiB after the output cut',
  sequence: entries.length + 3,
  value: envelope('tool.finished', {
    type: 'tool.finished',
    call: { id: 'call-4', name: 'terminal' },
    record: {
      id: 'call-4',
      input: 'i'.repeat(3 * mib),
      output: 'o'.repeat(600_000),
    },
  }),
};

/** The oversized entries, in sequence order. */
export const oversizedEntries: readonly OversizedEntry[] = [
  longOutputEntry,
  largeEventEntry,
  stillLargeEntry,
];

/** The GIT credential's secret in clear. */
export const gitSecret = 'ghp_1xGitToken';

/**
 * `gitSecret` as 1.x stored it: the AES-256-GCM `v1:` envelope
 * (`v1:<nonce>:<tag>:<ciphertext>`, each base64) under `credentialKey`, the
 * key the host and platform helpers boot with, with a fixed nonce so the
 * fixture is deterministic. The copy keeps it as it is; core decrypts it.
 */
export const sealedGitSecret = ((): string => {
  const nonce = Buffer.alloc(12, 7);
  const cipher = createCipheriv(
    'aes-256-gcm',
    Buffer.from(credentialKey, 'base64'),
    nonce,
  );
  const ciphertext = Buffer.concat([
    cipher.update(gitSecret, 'utf8'),
    cipher.final(),
  ]);

  return [
    'v1',
    nonce.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
})();

/** One `credential` row, as `LegacyCredential` reads it (P6). */
export interface CredentialFixture {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly username: string | null;
  readonly email: string | null;
  readonly secret: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export const credentials: readonly CredentialFixture[] = [
  {
    id: gitCredentialId,
    kind: 'GIT',
    name: 'github',
    username: 'jao',
    email: 'jao@example.com',
    secret: sealedGitSecret,
    createdAt: new Date('2026-09-25T10:00:00.000Z'),
    updatedAt: new Date('2026-10-01T11:30:00.250Z'),
  },
  {
    id: tokenCredentialId,
    kind: 'API_TOKEN',
    name: 'OPENAI_API_KEY',
    username: null,
    email: null,
    secret: null,
    createdAt: new Date('2026-09-25T10:00:00.000Z'),
    updatedAt: new Date('2026-09-25T10:00:00.000Z'),
  },
];

/** The blob's bytes and key: `sha256:` and the lowercase hex SHA-256. */
export const blobBytes = Buffer.from('a 1.x attachment', 'utf8');
export const blobHash = `sha256:${createHash('sha256').update(blobBytes).digest('hex')}`;

/**
 * The identity `seedLegacy` writes to `storage_meta` `identity`, which the copy
 * keeps: `{ hostId: <fixed UUID>, storageGeneration: 3 }`.
 */
export const legacyIdentity: StorageIdentity = {
  hostId: '77777777-7777-4777-8777-777777777777',
  storageGeneration: 3,
};

/** The truncation mark `seedLegacy` writes on `threadStream` (plan S87c). */
export const seededTruncation = {
  /** Its `storage_commit` position. */
  position: 7,
  afterSequence: 2,
  atSequence: 4,
} as const;

/**
 * The `storage_type` row `seedLegacy` writes: `runtime.thread/v1` with one of
 * the descriptors' three indexes, so its indexes differ from theirs.
 */
export const seededDeclaredType = {
  type: 'runtime.thread/v1',
  indexes: [{ name: 'byProject', fields: ['projectId', 'createdKey'] }],
} as const;

/**
 * Writes the fixtures into a 1.x schema that holds the full chain (the
 * `search_path` of `client`): every document (upserting the chain's own
 * `core.settings/v1`, `core.settings-generation/v1` and
 * `runtime.migration/v1`), the thread's stream with its entries, both
 * credentials, and one blob. With `oversized`, `oversizedEntries` follow
 * `entries` on the thread's stream, and its `last_sequence` counts them.
 *
 * It also writes `storage_commit` position 7 with the `storage_truncation`
 * row `seededTruncation` on `threadStream`, `storage_meta` `identity` =
 * `legacyIdentity`, and the `storage_type` row `seededDeclaredType`.
 */
export const seedLegacy = async (
  client: pg.Client,
  options: { readonly oversized?: boolean } = {},
): Promise<void> => {
  const streamEntries: readonly { sequence: number; value: Json }[] =
    options.oversized === true ? [...entries, ...oversizedEntries] : entries;

  for (const { type, id, value } of documents) {
    await client.query(
      `INSERT INTO "storage_document" ("type", "id", "revision", "value", "updated_at")
       VALUES ($1, $2, 1, $3::jsonb, $4)
       ON CONFLICT ("type", "id") DO UPDATE SET "value" = EXCLUDED."value"`,
      [type, id, JSON.stringify(value), at],
    );
  }

  await client.query(
    'INSERT INTO "storage_stream" ("stream", "last_sequence") VALUES ($1, $2)',
    [threadStream, streamEntries.length],
  );

  for (const { sequence, value } of streamEntries) {
    await client.query(
      `INSERT INTO "storage_stream_entry" ("stream", "sequence", "value", "created_at")
       VALUES ($1, $2, $3::jsonb, $4)`,
      [threadStream, sequence, JSON.stringify(value), at],
    );
  }

  for (const row of credentials) {
    await client.query(
      `INSERT INTO "credential" ("id", "kind", "name", "username", "email", "secret", "created_at", "updated_at")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        row.id,
        row.kind,
        row.name,
        row.username,
        row.email,
        row.secret,
        row.createdAt,
        row.updatedAt,
      ],
    );
  }

  await client.query(
    'INSERT INTO "storage_blob" ("hash", "bytes", "size") VALUES ($1, $2, $3)',
    [blobHash, blobBytes, blobBytes.length],
  );

  await client.query(
    `INSERT INTO "storage_commit" ("position", "documents", "streams")
     VALUES ($1, '[]', $2::jsonb)`,
    [seededTruncation.position, JSON.stringify([threadStream])],
  );
  await client.query(
    `INSERT INTO "storage_truncation" ("stream", "position", "after_sequence", "at_sequence")
     VALUES ($1, $2, $3, $4)`,
    [
      threadStream,
      seededTruncation.position,
      seededTruncation.afterSequence,
      seededTruncation.atSequence,
    ],
  );
  await client.query(
    `INSERT INTO "storage_meta" ("key", "value") VALUES ('identity', $1::jsonb)`,
    [JSON.stringify(legacyIdentity)],
  );
  await client.query(
    'INSERT INTO "storage_type" ("type", "indexes") VALUES ($1, $2::jsonb)',
    [seededDeclaredType.type, JSON.stringify(seededDeclaredType.indexes)],
  );
};
