import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import pg from 'pg';

/**
 * 1.x's Prisma migration chain, kept byte-identical as test data after the
 * `postgres` bundle was deleted (S85b, Q3): one `<name>/migration.sql` per
 * directory, applied in name order. It is a path relative to the repository
 * root, which is where the host's tests run.
 */
export const migrationDirectory =
  'app/backend/doric-host/tests/fixtures/postgres-v1/migrations';

/** Runs every release even when a dependent resource fails to close. */
export function cleanupStack() {
  const releases: (() => Promise<unknown>)[] = [];
  return {
    defer: (release: () => Promise<unknown>) => releases.push(release),
    async close() {
      const failures: unknown[] = [];
      for (const release of releases.splice(0).reverse()) {
        try {
          await release();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length)
        throw new AggregateError(failures, 'Fixture cleanup failed');
    },
  };
}

/** What {@link persistenceFixture} accepts besides the connection string. */
export interface PersistenceFixtureOptions {
  /**
   * The SQL to apply after the schema is created. It is run as one
   * multi-statement query. The default is every `<name>/migration.sql` under
   * {@link migrationDirectory}, joined in name order: 1.x's full chain.
   */
  readonly migration?: () => Promise<string>;
  /**
   * The migration names recorded as applied in `_prisma_migrations`, which
   * the fixture always creates with Prisma's DDL after `migration` runs. Each
   * name gets one row: a random UUID `id`, the sha256 hex of its
   * `migration.sql` as `checksum`, `finished_at = now()`,
   * `rolled_back_at = NULL` and `applied_steps_count = 1`, in the given
   * order.
   *
   * The default is {@link migrationNames}() when `migration` is omitted, and
   * `[]` when `migration` is given.
   *
   * A name with no directory under {@link migrationDirectory} makes setup
   * reject with the read error, after cleanup (as every setup failure does).
   * A `_prisma_migrations` table the `migration` SQL already created makes
   * setup reject with PostgreSQL's error.
   */
  readonly applied?: readonly string[];
}

/**
 * The directory names under {@link migrationDirectory}, sorted: the 22 names
 * of 1.x's chain, the same list as `legacyMigrations`. It reads the directory
 * and rejects with the read error.
 */
export const migrationNames = async (): Promise<readonly string[]> =>
  (await readdir(migrationDirectory)).sort();

/** Prisma's DDL of its migrations table. */
const prismaMigrationsTable = `CREATE TABLE "_prisma_migrations" (
  "id" VARCHAR(36) PRIMARY KEY NOT NULL,
  "checksum" VARCHAR(64) NOT NULL,
  "finished_at" TIMESTAMPTZ,
  "migration_name" VARCHAR(255) NOT NULL,
  "logs" TEXT,
  "rolled_back_at" TIMESTAMPTZ,
  "started_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "applied_steps_count" INTEGER NOT NULL DEFAULT 0
)`;

/** Creates `_prisma_migrations` on `client` and records `names` as finished. */
const recordApplied = async (
  client: pg.Client,
  names: readonly string[],
): Promise<void> => {
  await client.query(prismaMigrationsTable);

  for (const name of names) {
    const sql = await readFile(`${migrationDirectory}/${name}/migration.sql`);

    await client.query(
      `INSERT INTO "_prisma_migrations"
         ("id", "checksum", "finished_at", "migration_name", "rolled_back_at", "applied_steps_count")
       VALUES ($1, $2, now(), $3, NULL, 1)`,
      [randomUUID(), createHash('sha256').update(sql).digest('hex'), name],
    );
  }
};

/** A fresh 1.x schema, from {@link persistenceFixture}. */
export interface PersistenceFixture {
  /**
   * A connected `pg.Client` whose `search_path` is {@link schema}, for the
   * test's own reads and seeds. It is a connection of its own, separate from
   * the one {@link migrate} uses, so a migration left in an aborted
   * transaction does not affect it.
   */
  readonly client: pg.Client;
  /** The fixture's schema, `persistence_<32 hex>`, created fresh for this fixture. */
  readonly schema: string;
  /** `connectionString` with `options=-c search_path=<schema>`, which selects the schema. */
  readonly url: string;
  /**
   * Runs `sql` on the fixture's migration connection (the one that applied
   * `migration`). It resolves with `pg`'s result and rejects with
   * PostgreSQL's error. A failed transaction stays open until the caller sends
   * `ROLLBACK`.
   */
  migrate(sql: string): Promise<unknown>;
  /**
   * Ends both connections and drops the schema `CASCADE`. Every release runs
   * even if an earlier one fails; if any fail, it rejects with an
   * `AggregateError` ("Fixture cleanup failed").
   */
  close(): Promise<void>;
}

const connect = (connectionString: string): pg.Client =>
  new pg.Client({ connectionString, connectionTimeoutMillis: 5000 });

/** 1.x's full chain: every `<name>/migration.sql`, joined in name order. */
const allMigrations = async (): Promise<string> => {
  const migrations = await migrationNames();
  return (
    await Promise.all(
      migrations.map((entry) =>
        readFile(`${migrationDirectory}/${entry}/migration.sql`, 'utf8'),
      ),
    )
  ).join('\n');
};

/**
 * Creates a fresh schema in the database of `connectionString` (the test's
 * `DORIC_TEST_DATABASE_URL`) and applies `options.migration` to it. After
 * `migration`, it creates `_prisma_migrations` and records `options.applied`
 * as finished rows. It owns only that schema and its two connections.
 *
 * If setup fails, whatever was created is released first. The promise then
 * rejects with the setup error, or with an `AggregateError` ("Fixture setup
 * and cleanup failed") of the setup error and the cleanup error when cleanup
 * fails too. Connecting times out after 5 s.
 */
export async function persistenceFixture(
  connectionString: string,
  options: PersistenceFixtureOptions = {},
): Promise<PersistenceFixture> {
  const migration = options.migration ?? allMigrations;
  const applied =
    options.applied ??
    (options.migration === undefined ? await migrationNames() : []);
  const cleanup = cleanupStack();
  try {
    const schema = `persistence_${randomUUID().replaceAll('-', '')}`;
    const admin = connect(connectionString);
    cleanup.defer(() => admin.end());
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    cleanup.defer(() => admin.query(`DROP SCHEMA "${schema}" CASCADE`));
    const url = new URL(connectionString);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const sql = connect(url.toString());
    cleanup.defer(() => sql.end());
    await sql.connect();
    await sql.query(await migration());
    await recordApplied(sql, applied);
    const client = connect(url.toString());
    cleanup.defer(() => client.end());
    await client.connect();
    return {
      client,
      schema,
      url: url.toString(),
      migrate: (statements: string) => sql.query(statements),
      close: () => cleanup.close(),
    };
  } catch (error) {
    try {
      await cleanup.close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Fixture setup and cleanup failed',
        { cause: cleanupError },
      );
    }
    throw error;
  }
}
