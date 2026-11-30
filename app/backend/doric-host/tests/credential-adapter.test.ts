import assert from 'node:assert/strict';
import test from 'node:test';

import { SecretsService } from 'bundle/contracts/gen/doric/secrets/v1/secrets_pb.js';
import {
  type CredentialService,
  MissingKeyError,
  publicCredential,
} from 'host-config/testing';

import { freshStore } from './helpers/host.js';
import {
  credentialKey,
  type Kernel,
  kernelOver,
  startKernel,
} from './helpers/platform.js';

// The CredentialService contract the routes, the workspace service, models and
// generation rely on, now answered by `secrets/v1` of the `core` process
// through the kernel-shaped adapter of `helpers/platform.ts`, on `sqlite`
// (S84: `core`'s `core.credential/v1` records).

/** One credential a case seeds, its secret in plaintext. */
interface Row {
  readonly kind: string;
  readonly name: string;
  readonly username?: string;
  readonly email?: string;
  readonly secret?: string;
}

/** A case over a store that holds only its own rows. */
const storeTest = (name: string, run: () => Promise<void>) =>
  void test(name, { timeout: 120_000 }, run);

/**
 * The platform over a fresh store whose credentials are only `rows`, each
 * created first through `secrets/v1` by a platform with the test key, so
 * sealed as `core` seals them (the ids are the store's, not the rows').
 * The platform reads them with the test key, or with none when
 * `keyConfigured` is false. Closing it removes the store.
 */
const kernel = async (
  options: {
    readonly keyConfigured?: boolean;
    readonly rows?: readonly Row[];
  } = {},
): Promise<Kernel> => {
  const store = await freshStore();

  try {
    if ((options.rows ?? []).length > 0) {
      const seeding = await kernelOver(store);
      try {
        for (const { kind, name, username, email, secret } of options.rows ??
          [])
          await seeding.platform.client(SecretsService).create({
            kind,
            name,
            ...(username === undefined ? {} : { username }),
            ...(email === undefined ? {} : { email }),
            ...(secret === undefined ? {} : { secret }),
          });
      } finally {
        await seeding.close();
      }
    }

    const booted = await startKernel({
      storagePath: store.path,
      environment:
        options.keyConfigured === false
          ? {}
          : { DORIC_CREDENTIAL_KEY: credentialKey },
    });

    return {
      ...booted,
      close: async () => {
        try {
          await booted.close();
        } finally {
          await store.close();
        }
      },
    };
  } catch (error) {
    await store.close();
    throw error;
  }
};

/** The id of the credential named `name`. */
const idOf = (service: CredentialService, name: string): string => {
  const found = service.list().find((credential) => credential.name === name);
  assert.ok(found, `a credential named ${name}`);

  return found.id;
};

const withService = async (
  run: (service: CredentialService, kernel: Kernel) => Promise<void>,
  options?: Parameters<typeof kernel>[0],
) => {
  const booted = await kernel(options);
  try {
    await run(booted.credentials, booted);
  } finally {
    await booted.close();
  }
};

/** The credentials `secrets/v1` stores, as `doric` lists them. */
const stored = async (rows: Kernel) =>
  (await rows.platform.client(SecretsService).list({})).credentials;

storeTest(
  'answers a stored secret only to the host, never in the public view',
  () =>
    withService(async (service) => {
      const created = await service.create({
        kind: 'API_TOKEN',
        name: 'openrouter',
        secret: 'sk_secret',
      });

      assert.equal(created.status, 'saved');
      if (created.status !== 'saved') return;
      assert.equal(created.credential.secret, 'sk_secret');
      assert.deepEqual(service.secrets(), ['sk_secret']);
      assert.equal(service.byId(created.credential.id).secret, 'sk_secret');

      const view = publicCredential(service.list()[0]);
      assert.deepEqual(view, {
        id: created.credential.id,
        kind: 'API_TOKEN',
        name: 'openrouter',
        hasSecret: true,
      });
      assert.equal(JSON.stringify(view).includes('sk_secret'), false);
    }),
);

storeTest(
  'refuses to start when a stored secret has no key, but not for an empty one',
  async () => {
    await assert.rejects(
      kernel({
        keyConfigured: false,
        rows: [
          {
            kind: 'API_TOKEN',
            name: 'openrouter',
            secret: 'sk_at_rest',
          },
        ],
      }),
      { code: 'credential_key_required' },
    );

    await withService(
      async (service) => {
        assert.equal(service.list()[0]?.secret, '');
        assert.deepEqual(service.secrets(), []);
      },
      {
        keyConfigured: false,
        rows: [
          {
            kind: 'API_TOKEN',
            name: 'openrouter',
            secret: '',
          },
        ],
      },
    );
  },
);

storeTest('redacts a secret it learned after the store was read', () =>
  withService(async (service) => {
    const learned = 'ghp_learned_in_a_sandbox';

    assert.deepEqual(service.secrets(), []);
    service.register(learned);
    // An empty secret is no secret, exactly as the store's own rule reads it.
    service.register('');
    assert.deepEqual(service.secrets(), [learned]);
  }),
);

storeTest('keeps, clears, and sets a stored field through one rule', () =>
  withService(async (service) => {
    const created = await service.create({
      kind: 'GIT',
      name: 'github',
      username: 'octocat',
      email: 'octocat@example.com',
    });
    if (created.status !== 'saved') throw new Error('expected a saved row');
    const { id } = created.credential;

    // An absent or null field keeps the stored value; a value sets it.
    assert.equal(
      (await service.update(id, { name: 'renamed' })).status,
      'saved',
    );
    assert.deepEqual(service.byId(id), {
      id,
      kind: 'GIT',
      name: 'renamed',
      username: 'octocat',
      email: 'octocat@example.com',
    });
    assert.equal(
      (await service.update(id, { username: null })).status,
      'saved',
    );
    assert.equal(service.byId(id).username, 'octocat');

    const cleared = await service.update(id, { email: '' });
    assert.equal(cleared.status, 'saved');
    assert.equal(service.byId(id).email, '');

    // A field the kind forbids is rejected, and so is a changed kind.
    const forbidden = await service.update(id, { secret: 'x' });
    assert.equal(forbidden.status, 'invalid');
    if (forbidden.status === 'invalid')
      assert.equal(
        forbidden.message,
        'A GIT credential requires username, email and carries no other field.',
      );
    assert.equal(
      (await service.update(id, { kind: 'API_TOKEN' })).status,
      'immutable',
    );
    assert.equal(
      (await service.update('missing', { name: 'x' })).status,
      'missing',
    );
  }),
);

storeTest(
  'a name a kind already uses is a conflict, not a second credential',
  () =>
    withService(async (service, booted) => {
      await service.create({ kind: 'API_TOKEN', name: 'key', secret: 'a' });

      assert.deepEqual(
        await service.create({ kind: 'API_TOKEN', name: 'key', secret: 'b' }),
        { status: 'conflict' },
      );
      // Another kind may use the same name.
      assert.equal(
        (
          await service.create({
            kind: 'GIT',
            name: 'key',
            username: 'octocat',
            email: 'octocat@example.com',
          })
        ).status,
        'saved',
      );
      assert.equal((await stored(booted)).length, 2);
    }),
);

storeTest('keeps a provider key out of an unclaimed-kind fallback', () =>
  withService(async (service) => {
    const providerKey = await service.create({
      kind: 'API_TOKEN',
      name: 'openrouter',
      secret: 'sk_provider',
    });
    if (providerKey.status !== 'saved') throw new Error('expected a saved row');

    // The only API_TOKEN is the provider's key, so an integration that merely
    // asks for that kind by fallback finds nothing.
    assert.equal(service.byKind('API_TOKEN')?.secret, 'sk_provider');
    assert.equal(
      service.byUnclaimedKind(
        'API_TOKEN',
        new Set([providerKey.credential.id]),
      ),
      undefined,
    );

    await service.create({
      kind: 'API_TOKEN',
      name: 'github',
      secret: 'ghp_token',
    });

    assert.equal(
      service.byUnclaimedKind('API_TOKEN', new Set([providerKey.credential.id]))
        ?.secret,
      'ghp_token',
    );
    // Two of one kind is a refusal to guess, not a pick.
    assert.throws(
      () => service.byKind('API_TOKEN'),
      /More than one API_TOKEN credential is stored; name the one to use\./u,
    );
  }),
);

storeTest('stops resolving a credential once it is deleted', () =>
  withService(async (service) => {
    const created = await service.create({
      kind: 'API_TOKEN',
      name: 'openrouter',
      secret: 'sk_secret',
    });
    if (created.status !== 'saved') throw new Error('expected a saved row');
    const { id } = created.credential;

    assert.equal(await service.remove(id), 'deleted');
    assert.equal(service.find(id), undefined);
    assert.equal(service.byKind('API_TOKEN'), undefined);
    assert.deepEqual(service.secrets(), []);
    assert.equal(await service.remove(id), 'missing');
  }),
);

storeTest('applies the field rule to a create the route did not check', () =>
  withService(async (service, booted) => {
    const rejected = await service.create({
      kind: 'GIT',
      name: 'github',
      username: 'octocat',
      email: 'octocat@example.com',
      secret: 'x',
    });

    assert.deepEqual(rejected, {
      status: 'invalid',
      message:
        'A GIT credential requires username, email and carries no other field.',
    });
    assert.deepEqual(await stored(booted), []);
    assert.equal(
      (
        await service.create({
          kind: 'GIT',
          name: 'github',
          username: 'octocat',
          email: 'octocat@example.com',
        })
      ).status,
      'saved',
    );
  }),
);

storeTest(
  'refuses to write a secret without a key, and still stores a kind without one',
  () =>
    withService(
      async (service, booted) => {
        await assert.rejects(
          service.create({ kind: 'API_TOKEN', name: 'key', secret: 'x' }),
          MissingKeyError,
        );
        // Even the empty secret a migration left is a secret write.
        await assert.rejects(
          service.update(idOf(service, 'openrouter'), {
            secret: '',
          }),
          MissingKeyError,
        );
        assert.deepEqual(
          (await stored(booted)).map(({ name }) => name),
          ['openrouter'],
        );

        const identity = await service.create({
          kind: 'GIT',
          name: 'github',
          username: 'octocat',
          email: 'octocat@example.com',
        });
        assert.equal(identity.status, 'saved');
      },
      {
        keyConfigured: false,
        rows: [
          {
            kind: 'API_TOKEN',
            name: 'openrouter',
            secret: '',
          },
        ],
      },
    ),
);

storeTest(
  'lists credentials in store order at start, then by name after each save, keeping the order on delete',
  () =>
    withService(
      async (service) => {
        // `C` order of the store puts the capital first; localeCompare does not.
        assert.deepEqual(
          service.list().map(({ name }) => name),
          ['Zed', 'alpha', 'beta'],
        );

        const deleted = await service.remove(idOf(service, 'alpha'));
        assert.equal(deleted, 'deleted');
        assert.deepEqual(
          service.list().map(({ name }) => name),
          ['Zed', 'beta'],
        );

        await service.create({ kind: 'API_TOKEN', name: 'gamma', secret: 'g' });
        assert.deepEqual(
          service.list().map(({ name }) => name),
          ['beta', 'gamma', 'Zed'],
        );
      },
      {
        rows: [
          {
            kind: 'API_TOKEN',
            name: 'beta',
            secret: 'b',
          },
          {
            kind: 'API_TOKEN',
            name: 'Zed',
            secret: 'z',
          },
          {
            kind: 'API_TOKEN',
            name: 'alpha',
            secret: 'a',
          },
        ],
      },
    ),
);

// The cipher boundary, in `core`'s records since S84, read through the same
// service over a real store (Q6: the behaviour, not the stored bytes).

const keyTest = (
  name: string,
  run: (store: { readonly path: string }) => Promise<void>,
) =>
  void test(name, { timeout: 120_000 }, async () => {
    const store = await freshStore();
    try {
      await run(store);
    } finally {
      await store.close();
    }
  });

keyTest(
  'reads its secrets back with its key, and refuses another key at start',
  async (store) => {
    const booted = await kernelOver(store);
    try {
      const first = await booted.credentials.create({
        kind: 'API_TOKEN',
        name: 'first',
        secret: 'super-secret',
      });
      const second = await booted.credentials.create({
        kind: 'API_TOKEN',
        name: 'second',
        secret: 'super-secret',
      });
      assert.equal(first.status, 'saved');
      assert.equal(second.status, 'saved');
    } finally {
      await booted.close();
    }

    const reopened = await kernelOver(store);
    try {
      assert.deepEqual(
        reopened.credentials
          .list()
          .filter(({ name }) => name === 'first' || name === 'second')
          .map(({ secret }) => secret),
        ['super-secret', 'super-secret'],
      );
    } finally {
      await reopened.close();
    }

    await assert.rejects(
      kernelOver(store, {
        DORIC_CREDENTIAL_KEY: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
      }),
      { code: 'credential_unreadable' },
    );
    await assert.rejects(kernelOver(store, {}), {
      code: 'credential_key_required',
    });
  },
);

keyTest(
  'treats a blank key as no key and refuses an unusable one at start',
  async (store) => {
    const blank = await kernelOver(store, { DORIC_CREDENTIAL_KEY: '  ' });
    try {
      // A fresh store holds no credential, so it starts.
      assert.deepEqual(blank.credentials.secrets(), []);
      await assert.rejects(
        blank.credentials.create({
          kind: 'API_TOKEN',
          name: 'key',
          secret: 'x',
        }),
        MissingKeyError,
      );
    } finally {
      await blank.close();
    }

    for (const key of ['short', '!'.repeat(44)])
      await assert.rejects(
        kernelOver(store, { DORIC_CREDENTIAL_KEY: key }),
        /DORIC_CREDENTIAL_KEY must be 32 base64-encoded bytes\./u,
      );
  },
);
