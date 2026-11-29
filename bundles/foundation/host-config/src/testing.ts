import type { ConfigInput } from './host/config/schema.js';

/*
 * The seams the kernel's integration harness and this bundle's tests drive: the
 * configuration schema and its defaults, the configuration store and service,
 * and the credential service over `secrets/v1`. None of them is a host entry.
 */
export {
  type ConfigInput,
  ConfigInputSchema,
  type DoricConfig,
  defaultConfig,
  providerCredentials,
} from './host/config/schema.js';
export {
  type ConfigService,
  createConfigService,
} from './host/config/service.js';
export { type ConfigStore, createConfigStore } from './host/config/store.js';
export { type Credential, publicCredential } from './host/credentials/kind.js';
export {
  credentialById,
  credentialByKind,
} from './host/credentials/resolve.js';
export {
  type CredentialService,
  createCredentialService,
  MissingKeyError,
} from './host/credentials/service.js';
export { packConfiguration, unpackConfiguration } from './host/routed.js';

/**
 * A configuration with one `openrouter` provider, whose token is a credential
 * id, and a default execution on it: the provider fixture of this bundle's and
 * the host's tests. Typed with a required execution, so a test reads and
 * writes it, and that of a `structuredClone` of it, without narrowing.
 */
export const providerConfig: ConfigInput & {
  models: { execution: NonNullable<ConfigInput['models']['execution']> };
} = {
  providers: [
    {
      id: 'openrouter',
      kind: 'openrouter',
      configuration: {
        endpoint: 'https://openrouter.ai/api/v1',
        token: '00000000-0000-4000-8000-000000000002',
      },
      models: [],
    },
  ],
  models: {
    execution: {
      providerId: 'openrouter',
      model: 'deepseek/deepseek-v4-flash-0731',
      effort: 'low',
    },
  },
  execution: { maxTurns: 32 },
  tools: {},
};
