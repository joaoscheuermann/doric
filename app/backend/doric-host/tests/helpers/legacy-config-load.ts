import { ConfigInputSchema, type DoricConfig } from 'host-config/testing';
import { type ProviderField, providerKind } from 'llms';
import type pg from 'pg';

// A frozen copy of the configuration store as it was before the configuration
// moved into a `settings/v1` space, over raw SQL on 1.x's tables. Tests use
// it as the oracle the new store must match byte for byte. Do not change it
// with the store.

interface ConfigurationRow {
  readonly revision: number;
  readonly max_turns: number;
  readonly max_tool_result_chars: number | null;
  readonly tool_config: unknown;
  readonly git_credential_id: string | null;
  readonly github_credential_id: string | null;
  readonly updated_at: Date;
}

interface ProviderRow {
  readonly id: string;
  readonly kind: string;
  readonly field_values: unknown;
  readonly credential_id: string | null;
  readonly models: unknown;
}

interface ModelRow {
  readonly role: string;
  readonly provider_id: string;
  readonly model: string;
  readonly effort: string | null;
}

interface ProviderModelInput {
  readonly name: string;
  readonly reasonings?: readonly string[];
}

/** What {@link legacyLoad} needs: one query method, so a `pg.Client` or a `pg.PoolClient` works. */
type Queries = Pick<pg.ClientBase, 'query'>;

const secretField = (kindId: string): ProviderField | undefined =>
  providerKind(kindId)?.fields.find((field) => field.kind === 'secret');

const providerFromStored = (stored: ProviderRow) => {
  const kind = providerKind(stored.kind);
  if (kind === undefined)
    throw new Error(`Stored provider kind is unknown: ${stored.kind}`);

  const secret = secretField(stored.kind);
  const models = Array.isArray(stored.models)
    ? (stored.models as unknown as readonly ProviderModelInput[])
    : undefined;

  return {
    id: stored.id,
    kind: kind.id,
    configuration: {
      ...(stored.field_values as Readonly<Record<string, string>>),
      ...(secret === undefined || stored.credential_id === null
        ? {}
        : { [secret.key]: stored.credential_id }),
    },
    ...(models !== undefined &&
    (models.length > 0 || kind.lists.includes('models'))
      ? { models }
      : {}),
  };
};

/**
 * `createConfigStore(database).load()` as 1.x ran it, over the 1.x tables in
 * `database`'s `search_path` (`doric_configuration`, `provider_configuration`,
 * `model_configuration`, …). It answers the stored configuration as a
 * `DoricConfig` that `ConfigInputSchema` accepts. It only reads.
 *
 * @throws Error "Stored provider kind is unknown: <kind>" for a provider row
 *   whose kind `llms` does not know.
 * @throws the error of `ConfigInputSchema` when the rows do not form a valid
 *   configuration, or PostgreSQL's error when a table is missing (for
 *   example, before the chain is applied).
 */
export const legacyLoad = async (database: Queries): Promise<DoricConfig> => {
  const [stored] = (
    await database.query(`
    SELECT revision, max_turns, max_tool_result_chars, tool_config,
           git_credential_id::text AS git_credential_id,
           github_credential_id::text AS github_credential_id, updated_at
    FROM doric_configuration WHERE id = 1`)
  ).rows as ConfigurationRow[];
  if (stored === undefined) throw new Error('No DoricConfiguration found');

  const providers = (
    await database.query(`
    SELECT id, kind, field_values, credential_id::text AS credential_id, models
    FROM provider_configuration WHERE configuration_id = 1`)
  ).rows as ProviderRow[];
  const models = (
    await database.query(`
    SELECT role::text AS role, provider_id, model, effort
    FROM model_configuration WHERE configuration_id = 1`)
  ).rows as ModelRow[];
  const execution = models.find(({ role }) => role === 'EXECUTION');
  if (execution === undefined)
    throw new Error('Stored Doric model role is missing: EXECUTION');

  const configuration = ConfigInputSchema.parse({
    providers: providers
      .map(providerFromStored)
      .sort((left, right) => left.id.localeCompare(right.id)),
    models: {
      execution: {
        providerId: execution.provider_id,
        model: execution.model,
        ...(execution.effort === null ? {} : { effort: execution.effort }),
      },
    },
    execution: {
      maxTurns: stored.max_turns,
      ...(stored.max_tool_result_chars === null
        ? {}
        : { maxToolResultChars: stored.max_tool_result_chars }),
    },
    tools: stored.tool_config as Readonly<
      Record<string, Readonly<Record<string, string>>>
    >,
    ...(stored.git_credential_id === null
      ? {}
      : { gitCredentialId: stored.git_credential_id }),
    ...(stored.github_credential_id === null
      ? {}
      : { githubCredentialId: stored.github_credential_id }),
  });

  return {
    configuration,
    revision: stored.revision,
    updatedAt: stored.updated_at.toISOString(),
  };
};
