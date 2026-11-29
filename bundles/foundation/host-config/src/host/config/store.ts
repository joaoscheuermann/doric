import { isContractError, type Settings } from 'bundle/contracts';
import { providerKind } from 'llms';

import type { ConfigurationSettings } from '../configuration.js';
import { jsonbKeyOrder } from './order.js';
import {
  type ConfigInput,
  ConfigInputSchema,
  type DoricConfig,
  defaultConfig,
} from './schema.js';

export interface ConfigStore {
  load(): Promise<DoricConfig>;
  replace(config: ConfigInput): Promise<DoricConfig>;
}

interface Options {
  /** The `settings/v1` provider that holds the configuration space. */
  readonly settings: Settings;
  readonly definition: ConfigurationSettings;
  /** Told the configuration the host loaded, so its references are known. */
  readonly track: (configuration: ConfigInput) => void;
}

type ProviderInput = ConfigInput['providers'][number];

/** One stored entry of the configuration space. */
interface SpaceEntry {
  readonly value: ConfigInput;
  readonly revision: number;
  readonly updatedAt: string;
}

const byId = (left: { id: string }, right: { id: string }): number =>
  left.id.localeCompare(right.id);

/** The key of the one `secret` field a provider kind declares, if any. */
const secretKey = (kindId: string): string | undefined =>
  providerKind(kindId)?.fields.find((field) => field.kind === 'secret')?.key;

/**
 * One provider as the old provider row read back: its non-secret values in
 * jsonb order, then the credential its `secret` field names.
 */
const provider = (stored: ProviderInput): ProviderInput => {
  const secret = secretKey(stored.kind);
  const values = Object.fromEntries(
    Object.entries(stored.configuration).filter(([key]) => key !== secret),
  );
  const credentialId =
    secret === undefined ? undefined : stored.configuration[secret];

  return {
    id: stored.id,
    kind: stored.kind,
    configuration: {
      ...jsonbKeyOrder(values),
      ...(secret === undefined || credentialId === undefined
        ? {}
        : { [secret]: credentialId }),
    },
    ...(stored.models === undefined ? {} : { models: stored.models }),
  };
};

/**
 * The configuration space as `GET /config` has always answered it. The old
 * store read rows back from PostgreSQL, so providers come in `localeCompare`
 * order of their IDs, record keys in jsonb order with each provider's
 * credential last, and `tools` is always present; the schema then emits every
 * object in its own shape order. Reading and writing both pass through here,
 * so the two bodies stay identical byte for byte. A stored profile passes
 * through as kept, and a configuration without one answers none.
 */
const fromSettings = (entry: SpaceEntry): DoricConfig => {
  const value = entry.value;

  return {
    configuration: ConfigInputSchema.parse({
      providers: value.providers.map(provider).sort(byId),
      models: value.models,
      execution: value.execution,
      tools: jsonbKeyOrder(
        Object.fromEntries(
          Object.entries(value.tools ?? {}).map(([tool, fields]) => [
            tool,
            jsonbKeyOrder(fields),
          ]),
        ),
      ),
      ...(value.gitCredentialId === undefined
        ? {}
        : { gitCredentialId: value.gitCredentialId }),
      ...(value.githubCredentialId === undefined
        ? {}
        : { githubCredentialId: value.githubCredentialId }),
      ...(value.profile === undefined ? {} : { profile: value.profile }),
      ...(value.threads === undefined ? {} : { threads: value.threads }),
    }),
    revision: entry.revision,
    updatedAt: entry.updatedAt,
  };
};

/** What a write stores: providers in ID order and the tool values always set. */
const toSettings = (config: ConfigInput): ConfigInput => ({
  ...config,
  providers: [...config.providers].sort(byId),
  tools: config.tools ?? {},
});

/** The configuration space as a store reads and writes it. */
export interface ConfigSpace {
  /**
   * The stored entry; rejects as the provider does (`settings_missing`, …);
   * the store answers `settings_missing` with `defaultConfig`.
   */
  entry(): Promise<SpaceEntry>;
  /** Writes `value` and answers the entry the write produced. */
  set(value: ConfigInput): Promise<SpaceEntry>;
}

/**
 * `createConfigStore`'s rules over any space:
 * - `load` answers `fromSettings(await space.entry())`, or `defaultConfig` at
 *   revision 0 and `updatedAt` `1970-01-01T00:00:00.000Z` when the space was
 *   never written (`settings_missing`); it writes nothing;
 * - `replace` writes `toSettings(config)` and answers `fromSettings` of the
 *   written entry.
 *
 * Neither tracks references; the routed source reads them itself.
 * `createConfigStore` is this function over the kernel `settings/v1`, plus
 * `track` on load.
 */
export const createSpaceConfigStore = (space: ConfigSpace): ConfigStore => ({
  async load() {
    try {
      return fromSettings(await space.entry());
    } catch (error) {
      if (isContractError(error) && error.code === 'settings_missing') {
        return {
          configuration: defaultConfig,
          revision: 0,
          updatedAt: '1970-01-01T00:00:00.000Z',
        };
      }

      throw error;
    }
  },

  async replace(config) {
    return fromSettings(await space.set(toSettings(config)));
  },
});

/**
 * The singleton configuration as one `settings/v1` space. A replacement is one
 * settings write, serialized with credential writes by the provider, and its
 * revision is the next one.
 */
export const createConfigStore = ({
  settings,
  definition,
  track,
}: Options): ConfigStore => {
  const store = createSpaceConfigStore({
    entry: () => settings.entry(definition),
    set: (value) => settings.set(definition, value),
  });

  return {
    async load() {
      const config = await store.load();

      track(config.configuration);
      return config;
    },

    replace: store.replace,
  };
};
