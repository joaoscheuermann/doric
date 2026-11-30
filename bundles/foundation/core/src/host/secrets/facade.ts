import {
  ContractError,
  type CredentialKindDefinition,
  credentialFieldsMessage,
  type Secret,
} from 'bundle/contracts';

import type { CredentialRecord } from './records.js';

export const missing = (id: string): ContractError =>
  new ContractError('credential_missing', `Credential ${id} is not stored.`, {
    id,
  });

export const invalid = (kind: CredentialKindDefinition): ContractError =>
  new ContractError('credential_invalid', credentialFieldsMessage(kind), {
    kind: kind.id,
  });

/** A registered kind, held with the generation whose registration it is (0: the platform's). */
export interface KindEntry {
  readonly generation: number;
  readonly definition: CredentialKindDefinition;
}

/** The fields a row holds: an absent value is not stored at all. */
export const row = (credential: Secret): CredentialRecord => ({
  id: credential.id,
  kind: credential.kind,
  name: credential.name,
  ...(credential.username === undefined
    ? {}
    : { username: credential.username }),
  ...(credential.email === undefined ? {} : { email: credential.email }),
  ...(credential.secret === undefined ? {} : { secret: credential.secret }),
});
