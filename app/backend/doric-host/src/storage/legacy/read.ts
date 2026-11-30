// The read-only reader of a 1.x PostgreSQL database (spec "Persisted data":
// `legacy/` uses `pg` 8.16 with plain `SELECT`s and never writes the 1.x
// tables). It reads `_prisma_migrations`, `storage_document`, `storage_stream`,
// `storage_stream_entry`, `storage_truncation`, `storage_blob`, `storage_meta`,
// `storage_type`, `storage_commit` and `credential`. The column shapes follow
// the fixtures' `20261009000000_generic_storage`,
// `20260925000000_add_credential_store` and
// `20261012000000_registered_credential_kinds`.

import { type StorageIdentity, storageIdentitySchema } from 'bundle/contracts';
import pg from 'pg';

import { legacyMigrations } from './schema.js';

/** One `storage_document` row. */
export interface LegacyDocument {
  /** `type`, e.g. `runtime.thread/v1`. */
  readonly type: string;
  readonly id: string;
  /** `revision` (INTEGER). */
  readonly revision: number;
  /** `value`, JSONB as `pg` parses it: any JSON value, never `undefined`. */
  readonly value: unknown;
  /** `updated_at`. */
  readonly updatedAt: Date;
}

/** One `storage_stream` row. */
export interface LegacyStream {
  /** `stream`, e.g. `runtime.thread.events/<threadId>`. */
  readonly stream: string;
  /** `last_sequence` (INTEGER), the head; 0 for a stream with no entry. */
  readonly lastSequence: number;
}

/** One `storage_stream_entry` row. */
export interface LegacyEntry {
  readonly stream: string;
  /** `sequence` (INTEGER), at least 1. */
  readonly sequence: number;
  /** `value`, JSONB as `pg` parses it. */
  readonly value: unknown;
  /** `created_at`. */
  readonly createdAt: Date;
}

/** One `storage_blob` row. */
export interface LegacyBlob {
  /** `hash`, the key: `sha256:<64 lowercase hex>` as 1.x wrote it. */
  readonly hash: string;
  /** `bytes` (BYTEA). */
  readonly bytes: Uint8Array;
  /** `size` (INTEGER), as stored; not checked against `bytes`. */
  readonly size: number;
}

/** One `credential` row. */
export interface LegacyCredential {
  /** `id` (UUID), as text. */
  readonly id: string;
  /** `kind` (TEXT since `registered_credential_kinds`), e.g. `API_TOKEN`. */
  readonly kind: string;
  readonly name: string;
  readonly username: string | null;
  readonly email: string | null;
  /** `secret`: the `v1:` AES-256-GCM envelope, `""`, or `null`; never decrypted. */
  readonly secret: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** One `storage_truncation` row: a truncation mark 1.x committed on a stream. */
export interface LegacyTruncation {
  /** The stream's full name, e.g. `runtime.thread.events/<id>`. */
  readonly stream: string;
  /** The `storage_commit.position` that wrote the mark (BIGINT, below 2^53). */
  readonly position: number;
  /** Entries above this sequence were removed; at most `atSequence`. */
  readonly afterSequence: number;
  /** The stream's `lastSequence` when the truncation committed. */
  readonly atSequence: number;
}

/** One `storage_type` row: a type 1.x declared, with its indexes. */
export interface LegacyDeclaredType {
  /** The storage type, e.g. `runtime.thread/v1`. */
  readonly type: string;
  /**
   * `indexes` parsed from JSON: 1.x wrote an array of
   * `{ name, fields, unique }` (`declare.ts` at `3e56c6b7`). It is not
   * validated here.
   */
  readonly indexes: unknown;
  /**
   * `indexes::text`: PostgreSQL's text form of the JSONB, byte for byte as the
   * server prints it. The fingerprint's `typeDigest` hashes this text.
   */
  readonly indexesText: string;
}

/** What `credential` holds, for the fingerprint. */
export interface LegacyCredentialStats {
  /** `count(*)` of `credential`. */
  readonly count: number;
  /** `max(updated_at)`; absent when `count` is 0. */
  readonly updatedAt?: Date;
}

/**
 * An open 1.x database, read inside one
 * `REPEATABLE READ READ ONLY` transaction (Q6). Every method sees the same
 * snapshot, and no method writes.
 *
 * Each iterable reads in keyset pages, so no table is held in memory whole.
 * The iterables may be consumed one after another, but not at the same time:
 * they share one connection. Each yields its rows in the stated order and
 * ends after the last row. Each rejects with `pg`'s error if a query fails.
 * Calling a method after `close` rejects.
 */
export interface LegacySource {
  /**
   * The names of `legacyMigrations` that are not applied, in
   * `legacyMigrations`' order. It is empty when the source is the last 1.x
   * schema.
   *
   * A name counts as applied when some `_prisma_migrations` row has that
   * `migration_name`, `finished_at IS NOT NULL` and `rolled_back_at IS NULL`
   * (Q5). With no `_prisma_migrations` table, all 22 names are returned.
   */
  missingMigrations(): Promise<readonly string[]>;
  /** Every `storage_document` row, ordered by `(type, id)` bytewise (`COLLATE "C"`). */
  documents(): AsyncIterable<LegacyDocument>;
  /** Every `storage_stream` row, ordered by `stream` bytewise. */
  streams(): AsyncIterable<LegacyStream>;
  /** Every `storage_stream_entry` row, ordered by `(stream, sequence)`. */
  entries(): AsyncIterable<LegacyEntry>;
  /** Every `storage_blob` row, ordered by `hash`, in small pages. */
  blobs(): AsyncIterable<LegacyBlob>;
  /** Every `credential` row, ordered by `id`. */
  credentials(): AsyncIterable<LegacyCredential>;
  /**
   * Every `storage_truncation` row, ordered by `(stream, position)`, with
   * `stream` compared bytewise (`COLLATE "C"`). The walk reads them after the
   * blobs (`walkSource`).
   */
  truncations(): AsyncIterable<LegacyTruncation>;
  /**
   * The `storage_meta` row whose `key` is `'identity'`, as 1.x's `identity.ts`
   * wrote it (`{ hostId, storageGeneration }`). Resolves `undefined` when the
   * row is absent. Rejects with
   * `The 1.x storage_meta identity is not a storage identity: <reason>` when
   * the value fails `storageIdentitySchema`.
   */
  identity(): Promise<StorageIdentity | undefined>;
  /** Every `storage_type` row, ordered by `type` bytewise (`COLLATE "C"`). */
  declaredTypes(): AsyncIterable<LegacyDeclaredType>;
  /** `max(storage_commit.position)` as a number; 0 when the table has no row. */
  lastPosition(): Promise<number>;
  /** The number of `credential` rows and their greatest `updated_at`. */
  credentialStats(): Promise<LegacyCredentialStats>;
  /**
   * Every `storage_blob.hash`, ordered bytewise (`COLLATE "C"`), without the
   * bytes. It pages like the row tables, not like `blobs()`.
   */
  blobHashes(): AsyncIterable<string>;
  /**
   * Sends `ROLLBACK` and ends the connection. It is idempotent, and it
   * resolves even when the transaction has already failed. It rejects only
   * with the error from ending the connection.
   */
  close(): Promise<void>;
}

/** Rows per page of the row tables. */
const pageSize = 500;

/** Rows per page of `storage_blob`, whose rows hold whole files. */
const blobPageSize = 16;

/**
 * Every row of a keyset-paged query. `query` reads the page after `after`
 * (the previous page's last row), or the first page when it is `undefined`.
 */
async function* paged<Row>(
  query: (after: Row | undefined) => Promise<readonly Row[]>,
  size: number,
): AsyncGenerator<Row> {
  let after: Row | undefined;

  for (;;) {
    const rows = await query(after);

    yield* rows;

    if (rows.length < size) return;

    after = rows[rows.length - 1];
  }
}

interface DocumentRow {
  readonly type: string;
  readonly id: string;
  readonly revision: number;
  readonly value: unknown;
  readonly updated_at: Date;
}

interface StreamRow {
  readonly stream: string;
  readonly last_sequence: number;
}

interface EntryRow {
  readonly stream: string;
  readonly sequence: number;
  readonly value: unknown;
  readonly created_at: Date;
}

interface BlobRow {
  readonly hash: string;
  readonly bytes: Buffer;
  readonly size: number;
}

interface CredentialRow {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly username: string | null;
  readonly email: string | null;
  readonly secret: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

interface TruncationRow {
  readonly stream: string;
  readonly position: number;
  readonly after_sequence: number;
  readonly at_sequence: number;
}

interface DeclaredTypeRow {
  readonly type: string;
  readonly indexes: unknown;
  readonly indexes_text: string;
}

interface HashRow {
  readonly hash: string;
}

/** The reader over `client`, whose transaction is open. */
const legacySource = (client: pg.Client): LegacySource => {
  let closed = false;

  const select = async <Row extends pg.QueryResultRow>(
    sql: string,
    values: readonly unknown[],
  ): Promise<readonly Row[]> => {
    if (closed) throw new Error('The 1.x source is closed.');

    return (await client.query<Row>(sql, [...values])).rows;
  };

  async function* rows<Row, Out>(
    query: (after: Row | undefined) => Promise<readonly Row[]>,
    size: number,
    map: (row: Row) => Out,
  ): AsyncGenerator<Out> {
    for await (const row of paged(query, size)) yield map(row);
  }

  return {
    async missingMigrations() {
      const [table] = await select<{ readonly present: boolean }>(
        `SELECT to_regclass('_prisma_migrations') IS NOT NULL AS "present"`,
        [],
      );

      if (table?.present !== true) return legacyMigrations;

      const applied = new Set(
        (
          await select<{ readonly name: string }>(
            `SELECT DISTINCT "migration_name" AS "name" FROM "_prisma_migrations"
             WHERE "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL`,
            [],
          )
        ).map(({ name }) => name),
      );

      return legacyMigrations.filter((name) => !applied.has(name));
    },
    documents: () =>
      rows(
        (after: DocumentRow | undefined) =>
          after === undefined
            ? select<DocumentRow>(
                `SELECT "type", "id", "revision", "value", "updated_at"
                 FROM "storage_document"
                 ORDER BY "type" COLLATE "C", "id" COLLATE "C" LIMIT $1`,
                [pageSize],
              )
            : select<DocumentRow>(
                `SELECT "type", "id", "revision", "value", "updated_at"
                 FROM "storage_document"
                 WHERE ("type" COLLATE "C", "id" COLLATE "C") > ($1::text, $2::text)
                 ORDER BY "type" COLLATE "C", "id" COLLATE "C" LIMIT $3`,
                [after.type, after.id, pageSize],
              ),
        pageSize,
        (row): LegacyDocument => ({
          type: row.type,
          id: row.id,
          revision: row.revision,
          value: row.value,
          updatedAt: row.updated_at,
        }),
      ),
    streams: () =>
      rows(
        (after: StreamRow | undefined) =>
          after === undefined
            ? select<StreamRow>(
                `SELECT "stream", "last_sequence" FROM "storage_stream"
                 ORDER BY "stream" COLLATE "C" LIMIT $1`,
                [pageSize],
              )
            : select<StreamRow>(
                `SELECT "stream", "last_sequence" FROM "storage_stream"
                 WHERE "stream" COLLATE "C" > $1::text
                 ORDER BY "stream" COLLATE "C" LIMIT $2`,
                [after.stream, pageSize],
              ),
        pageSize,
        (row): LegacyStream => ({
          stream: row.stream,
          lastSequence: row.last_sequence,
        }),
      ),
    entries: () =>
      rows(
        (after: EntryRow | undefined) =>
          after === undefined
            ? select<EntryRow>(
                `SELECT "stream", "sequence", "value", "created_at"
                 FROM "storage_stream_entry"
                 ORDER BY "stream" COLLATE "C", "sequence" LIMIT $1`,
                [pageSize],
              )
            : select<EntryRow>(
                `SELECT "stream", "sequence", "value", "created_at"
                 FROM "storage_stream_entry"
                 WHERE ("stream" COLLATE "C", "sequence") > ($1::text, $2::integer)
                 ORDER BY "stream" COLLATE "C", "sequence" LIMIT $3`,
                [after.stream, after.sequence, pageSize],
              ),
        pageSize,
        (row): LegacyEntry => ({
          stream: row.stream,
          sequence: row.sequence,
          value: row.value,
          createdAt: row.created_at,
        }),
      ),
    blobs: () =>
      rows(
        (after: BlobRow | undefined) =>
          after === undefined
            ? select<BlobRow>(
                `SELECT "hash", "bytes", "size" FROM "storage_blob"
                 ORDER BY "hash" COLLATE "C" LIMIT $1`,
                [blobPageSize],
              )
            : select<BlobRow>(
                `SELECT "hash", "bytes", "size" FROM "storage_blob"
                 WHERE "hash" COLLATE "C" > $1::text
                 ORDER BY "hash" COLLATE "C" LIMIT $2`,
                [after.hash, blobPageSize],
              ),
        blobPageSize,
        (row): LegacyBlob => ({
          hash: row.hash,
          bytes: new Uint8Array(
            row.bytes.buffer,
            row.bytes.byteOffset,
            row.bytes.byteLength,
          ),
          size: row.size,
        }),
      ),
    credentials: () =>
      rows(
        (after: CredentialRow | undefined) =>
          after === undefined
            ? select<CredentialRow>(
                `SELECT "id"::text AS "id", "kind", "name", "username", "email", "secret",
                        "created_at", "updated_at"
                 FROM "credential" ORDER BY "id" LIMIT $1`,
                [pageSize],
              )
            : select<CredentialRow>(
                `SELECT "id"::text AS "id", "kind", "name", "username", "email", "secret",
                        "created_at", "updated_at"
                 FROM "credential" WHERE "id" > $1::uuid ORDER BY "id" LIMIT $2`,
                [after.id, pageSize],
              ),
        pageSize,
        (row): LegacyCredential => ({
          id: row.id,
          kind: row.kind,
          name: row.name,
          username: row.username,
          email: row.email,
          secret: row.secret,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }),
      ),
    truncations: () =>
      rows(
        (after: TruncationRow | undefined) =>
          after === undefined
            ? select<TruncationRow>(
                `SELECT "stream", "position"::float8 AS "position",
                        "after_sequence", "at_sequence"
                 FROM "storage_truncation"
                 ORDER BY "stream" COLLATE "C", "position" LIMIT $1`,
                [pageSize],
              )
            : select<TruncationRow>(
                `SELECT "stream", "position"::float8 AS "position",
                        "after_sequence", "at_sequence"
                 FROM "storage_truncation"
                 WHERE ("stream" COLLATE "C", "position") > ($1::text, $2::bigint)
                 ORDER BY "stream" COLLATE "C", "position" LIMIT $3`,
                [after.stream, after.position, pageSize],
              ),
        pageSize,
        (row): LegacyTruncation => ({
          stream: row.stream,
          position: row.position,
          afterSequence: row.after_sequence,
          atSequence: row.at_sequence,
        }),
      ),
    async identity() {
      const [row] = await select<{ readonly value: unknown }>(
        `SELECT "value" FROM "storage_meta" WHERE "key" = 'identity'`,
        [],
      );

      if (row === undefined) return undefined;

      const parsed = storageIdentitySchema.safeParse(row.value);

      if (!parsed.success) {
        throw new Error(
          `The 1.x storage_meta identity is not a storage identity: ${parsed.error.issues
            .map(({ message }) => message)
            .join('; ')}`,
        );
      }

      return parsed.data;
    },
    declaredTypes: () =>
      rows(
        (after: DeclaredTypeRow | undefined) =>
          after === undefined
            ? select<DeclaredTypeRow>(
                `SELECT "type", "indexes", "indexes"::text AS "indexes_text"
                 FROM "storage_type"
                 ORDER BY "type" COLLATE "C" LIMIT $1`,
                [pageSize],
              )
            : select<DeclaredTypeRow>(
                `SELECT "type", "indexes", "indexes"::text AS "indexes_text"
                 FROM "storage_type"
                 WHERE "type" COLLATE "C" > $1::text
                 ORDER BY "type" COLLATE "C" LIMIT $2`,
                [after.type, pageSize],
              ),
        pageSize,
        (row): LegacyDeclaredType => ({
          type: row.type,
          indexes: row.indexes,
          indexesText: row.indexes_text,
        }),
      ),
    async lastPosition() {
      const [row] = await select<{ readonly last: number }>(
        `SELECT coalesce(max("position"), 0)::float8 AS "last" FROM "storage_commit"`,
        [],
      );

      return row?.last ?? 0;
    },
    async credentialStats() {
      const [row] = await select<{
        readonly count: number;
        readonly updated_at: Date | null;
      }>(
        `SELECT count(*)::integer AS "count", max("updated_at") AS "updated_at"
         FROM "credential"`,
        [],
      );

      return row === undefined || row.updated_at === null
        ? { count: row?.count ?? 0 }
        : { count: row.count, updatedAt: row.updated_at };
    },
    blobHashes: () =>
      rows(
        (after: HashRow | undefined) =>
          after === undefined
            ? select<HashRow>(
                `SELECT "hash" FROM "storage_blob"
                 ORDER BY "hash" COLLATE "C" LIMIT $1`,
                [pageSize],
              )
            : select<HashRow>(
                `SELECT "hash" FROM "storage_blob"
                 WHERE "hash" COLLATE "C" > $1::text
                 ORDER BY "hash" COLLATE "C" LIMIT $2`,
                [after.hash, pageSize],
              ),
        pageSize,
        (row): string => row.hash,
      ),
    async close() {
      if (closed) return;

      closed = true;

      try {
        await client.query('ROLLBACK');
      } catch {
        // A failed transaction or a lost connection: ending it rolls back.
      }

      await client.end();
    },
  };
};

/**
 * Connects to `url`, timing out after 10 s, and starts
 * `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`.
 *
 * It rejects with `pg`'s error when the connection or the `BEGIN` fails,
 * after ending whatever it opened. The rejection's message never contains
 * `url`, which holds the password. It reads nothing beyond the `BEGIN`.
 */
export const openLegacy = async (url: string): Promise<LegacySource> => {
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: 10_000,
  });

  try {
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  } catch (error) {
    await client.end().catch(() => undefined);

    throw error;
  }

  return legacySource(client);
};
