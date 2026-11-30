// S82a: `secrets.backend/v1`'s credential records over `storage/v2`
// (spec `docs/designs/grpc-processes.md`, T4.4), which `core`'s binding
// serves `secrets/v1` from since S84.
import { create } from '@bufbuild/protobuf';
import { type CallArg, ContractError, isContractError } from 'bundle/contracts';
import type { Storage } from 'storage';

import {
  type Credential,
  CredentialSchema,
} from '../../contracts/gen/doric/core/credential/v1/credential_pb.js';
import { createSecretCipher, type SecretCipher } from './envelope.js';

/**
 * One credential as `core` reads and writes it, its secret in plaintext:
 * `secret` absent is no secret, `''` the empty secret. `kind` matches
 * `^[A-Z][A-Z0-9_]{1,31}$`. The shape of `secrets.backend/v1`'s
 * `StoredSecret`, mutable as it was.
 */
export interface CredentialRecord {
  id: string;
  kind: string;
  name: string;
  username?: string;
  email?: string;
  secret?: string;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * The credential records `core`'s `secrets/v1` is served from. Every
 * refusal is a `ContractError`: `credential_key_required`,
 * `credential_unreadable`, `credential_storage_unavailable`,
 * `credential_name_taken`; storage's own codes (`revision_conflict`, …)
 * pass through.
 */
export interface CredentialRecords {
  /** The record with `id`, or `undefined` when it is absent. */
  get(id: string, call?: CallArg): Promise<CredentialRecord | undefined>;
  /** Every record, by name (bytewise UTF-8), then id. */
  list(call?: CallArg): Promise<readonly CredentialRecord[]>;
  /**
   * Upserts by id. An update keeps the stored `kind` and `createdAt`;
   * `updatedAt` is the clock's; the record's own timestamps are ignored.
   */
  put(record: CredentialRecord, call?: CallArg): Promise<void>;
  /** `'missing'` when no record has `id`. Never reads the key. */
  delete(id: string, call?: CallArg): Promise<'deleted' | 'missing'>;
}

/** The storage type of one credential (`core.credential/v1`). */
export const CREDENTIAL_TYPE = 'core.credential/v1';

export interface CredentialRecordsOptions {
  /** A `storage/v2` client opened with the credential file. */
  readonly storage: Storage;
  /**
   * The environment; `DORIC_CREDENTIAL_KEY` is read on first use, and the
   * cipher it builds is kept for every later call.
   */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** The clock, epoch milliseconds; `Date.now` by default. */
  readonly now?: () => number;
}

/** The most documents one `byName` page reads. */
const pageLimit = 1000;

const holdsSecret = ({ sealedSecret }: Credential): boolean =>
  sealedSecret !== undefined && sealedSecret !== '';

const keyRequired = (): ContractError =>
  new ContractError(
    'credential_key_required',
    'DORIC_CREDENTIAL_KEY is required while a stored credential holds a secret.',
  );

const storageUnavailable = (): ContractError =>
  new ContractError(
    'credential_storage_unavailable',
    'DORIC_CREDENTIAL_KEY is required to store a credential secret.',
  );

/** A document the host cannot decrypt is an error, never an empty secret. */
const decrypt = (
  cipher: SecretCipher | undefined,
  envelope: string,
): string => {
  if (envelope === '') {
    return '';
  }

  if (cipher === undefined) {
    throw keyRequired();
  }

  try {
    return cipher.decrypt(envelope);
  } catch (error) {
    throw new ContractError(
      'credential_unreadable',
      error instanceof Error
        ? error.message
        : 'A stored credential secret cannot be read.',
    );
  }
};

/** `undefined` is no secret; any defined value, even `''`, needs the key. */
const encrypt = (
  cipher: SecretCipher | undefined,
  secret: string | undefined,
): string | undefined => {
  if (secret === undefined) {
    return undefined;
  }

  if (cipher === undefined) {
    throw storageUnavailable();
  }

  return cipher.encrypt(secret);
};

/** The document with its secret decrypted: absent stays absent, `''` stays `''`. */
const reveal = (
  value: Credential,
  cipher: SecretCipher | undefined,
): CredentialRecord => ({
  id: value.id,
  kind: value.kind,
  name: value.name,
  ...(value.username === undefined ? {} : { username: value.username }),
  ...(value.email === undefined ? {} : { email: value.email }),
  ...(value.sealedSecret === undefined
    ? {}
    : { secret: decrypt(cipher, value.sealedSecret) }),
  createdAt: value.createdAt,
  updatedAt: value.updatedAt,
});

const isNameConflict = (error: unknown): boolean =>
  isContractError(error) &&
  error.code === 'unique_conflict' &&
  typeof error.details === 'object' &&
  error.details !== null &&
  (error.details as { index?: unknown }).index === 'name';

/**
 * `secrets.backend/v1` over `core.credential/v1` documents, one per
 * credential, its id the document id. Secrets cross in plaintext and are
 * stored in `sealedSecret` as the AES-256-GCM `v1:` envelope under
 * `DORIC_CREDENTIAL_KEY`; `undefined` is no secret, `''` the empty secret,
 * kept as `''`.
 *
 * - The cipher is built on first use and cached; a malformed key fails every
 *   call that builds it.
 * - `get(id)`: one `Get`; absent is `undefined`. A stored secret without the
 *   key is `credential_key_required`, an envelope that does not open
 *   `credential_unreadable`.
 * - `list()`: every page of the `byName` index, so by name (bytewise UTF-8),
 *   then id; `credential_key_required` without the key once any credential
 *   holds a secret (neither absent nor `''`).
 * - `put(record)`: reads the current document, then one `Commit` expecting
 *   its revision (0 when absent). Any defined secret, `''` included, needs
 *   the key, else `credential_storage_unavailable`. The stored `kind` and
 *   `createdAt` are kept on an update, `updatedAt` is `now()`, and the
 *   record's own timestamps are ignored. A name taken in the same kind is
 *   `credential_name_taken`; `revision_conflict` passes through.
 * - `delete(id)`: one `Get`, then a `Commit` expecting its revision;
 *   `'missing'` when absent. It never reads the key.
 */
export const createCredentialRecords = (
  options: CredentialRecordsOptions,
): CredentialRecords => {
  const { storage, environment } = options;
  const now = options.now ?? Date.now;
  let cipher: { readonly value: SecretCipher | undefined } | undefined;
  const cipherOf = (): SecretCipher | undefined => {
    cipher ??= {
      value: createSecretCipher(environment.DORIC_CREDENTIAL_KEY),
    };

    return cipher.value;
  };
  const read = (id: string, call?: Parameters<Storage['get']>[1]) =>
    storage.get<Credential>({ type: CREDENTIAL_TYPE, id }, call);

  return {
    get: async (id, call) => {
      const key = cipherOf();
      const stored = await read(id, call);

      if (stored === undefined) {
        return undefined;
      }

      if (key === undefined && holdsSecret(stored.value)) {
        throw keyRequired();
      }

      return reveal(stored.value, key);
    },

    list: async (call) => {
      const key = cipherOf();
      const values: Credential[] = [];
      let cursor: string | undefined;

      for (;;) {
        const page = await storage.query<Credential>(
          {
            type: CREDENTIAL_TYPE,
            index: 'byName',
            equals: [],
            limit: pageLimit,
            ...(cursor === undefined ? {} : { cursor }),
          },
          call,
        );

        for (const item of page.items) values.push(item.value);

        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }

      if (key === undefined && values.some(holdsSecret)) {
        throw keyRequired();
      }

      return values.map((value) => reveal(value, key));
    },

    put: async (record, call) => {
      const sealedSecret = encrypt(cipherOf(), record.secret);
      const stored = await read(record.id, call);
      const stamp = new Date(now()).toISOString();
      const value = create(CredentialSchema, {
        id: record.id,
        kind: stored?.value.kind ?? record.kind,
        name: record.name,
        ...(record.username === undefined ? {} : { username: record.username }),
        ...(record.email === undefined ? {} : { email: record.email }),
        ...(sealedSecret === undefined ? {} : { sealedSecret }),
        createdAt: stored?.value.createdAt ?? stamp,
        updatedAt: stamp,
      });

      try {
        await storage.commit(
          {
            expect: [
              {
                type: CREDENTIAL_TYPE,
                id: record.id,
                revision: stored?.revision ?? 0,
              },
            ],
            put: [{ type: CREDENTIAL_TYPE, id: record.id, value }],
          },
          call,
        );
      } catch (error) {
        if (isNameConflict(error)) {
          throw new ContractError(
            'credential_name_taken',
            `A ${record.kind} credential named "${record.name}" is already stored.`,
          );
        }

        throw error;
      }
    },

    delete: async (id, call) => {
      const stored = await read(id, call);

      if (stored === undefined) {
        return 'missing';
      }

      await storage.commit(
        {
          expect: [{ type: CREDENTIAL_TYPE, id, revision: stored.revision }],
          delete: [{ type: CREDENTIAL_TYPE, id }],
        },
        call,
      );

      return 'deleted';
    },
  };
};
