// The 1.x schema that `storage-migrate.mjs` reads (spec "Persisted data",
// step 3). These are the names of the directories of
// `bundles/foundation/postgres/prisma/migrations/` at commit `4677b54c`, the
// last 1.x schema. That bundle is deleted (S85b), and its chain is kept
// byte-identical under
// `app/backend/doric-host/tests/fixtures/postgres-v1/migrations/`.

/**
 * The 22 Prisma migration names of the last 1.x schema, in the order Prisma
 * applies them (name order). The last name is
 * `20261117000000_drop_legacy_runtime_tables`.
 *
 * A 1.x database is "the last 1.x schema" when every one of these names is
 * applied in its `_prisma_migrations` (see `LegacySource.missingMigrations`).
 * Names beyond these 22 are not listed and do not matter.
 *
 * The list is frozen. 1.x has no later schema, so it never changes.
 */
export const legacyMigrations: readonly string[] = [
  '20260825000000_initial',
  '20260826000000_add_project_thread_names',
  '20260827000000_add_thread_checkpoints',
  '20260923000000_add_project_color',
  '20260924000000_add_github_credentials',
  '20260925000000_add_credential_store',
  '20260926000000_add_provider_kinds',
  '20260927000000_provider_models_and_identity',
  '20260930000000_drop_upstream_model',
  '20260930010000_optional_execution_effort',
  '20260930020000_add_tool_config',
  '20260930030000_thread_result',
  '20260930040000_tool_output_limit',
  '20260930050000_thread_cwd',
  '20261005000000_thread_usage',
  '20261006000000_thread_queue_pause',
  '20261008000000_consolidate_providers',
  '20261009000000_generic_storage',
  '20261010000000_runtime_documents',
  '20261012000000_registered_credential_kinds',
  '20261021000000_coalesce_thread_deltas',
  '20261117000000_drop_legacy_runtime_tables',
];
