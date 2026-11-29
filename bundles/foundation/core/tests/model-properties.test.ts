// The catalog fill over a provider-less configuration (spec
// providerless-config T-6): `models.execution` is optional (host-config/v1
// 1.4.0), so the fill reads no catalog for a configuration with no provider,
// fills a listed provider's models without inventing an execution, and
// resolves an execution's effort as before.

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CatalogResult } from 'bundle/contracts';

import {
  type FillProvider,
  readModelProperties,
} from '../src/contracts/index.js';

/** A catalog read that answers `result` and records the provider of each call. */
const recordingRead = (result: CatalogResult) => {
  const calls: string[] = [];
  const read = (provider: FillProvider): Promise<CatalogResult> => {
    calls.push(provider.id);
    return Promise.resolve(result);
  };
  return { calls, read };
};

const catalogModel = (
  id: string,
  reasonings: readonly string[],
  defaultEffort?: string,
) => ({
  id,
  reasonings: [...reasonings],
  parameters: [],
  mandatory: false,
  ...(defaultEffort === undefined ? {} : { defaultEffort }),
});

void test('readModelProperties of a configuration with no provider reads no catalog and keeps models empty', async () => {
  const { calls, read } = recordingRead({ status: 'read', models: [] });

  const filled = await readModelProperties(
    { providers: [], models: {} },
    read,
    () => true,
  );

  assert.deepEqual(filled, { providers: [], models: {} });
  assert.deepEqual(calls, []);
});

void test('readModelProperties fills a catalog-listed provider and invents no execution', async () => {
  const { calls, read } = recordingRead({
    status: 'read',
    models: [catalogModel('a', ['low', 'high'], 'high'), catalogModel('b', [])],
  });

  const filled = await readModelProperties(
    {
      providers: [{ id: 'p', kind: 'router', configuration: {} }],
      models: {},
    },
    read,
    () => true,
  );

  assert.deepEqual(calls, ['p']);
  assert.deepEqual(filled.models, {});
  assert.deepEqual(filled.providers, [
    {
      id: 'p',
      kind: 'router',
      configuration: {},
      models: [
        { name: 'a', reasonings: ['low', 'high'], defaultEffort: 'high' },
        { name: 'b', reasonings: [] },
      ],
    },
  ]);
});

void test('readModelProperties with an execution resolves its effort to the first catalog effort other than none', async () => {
  const { read } = recordingRead({
    status: 'read',
    models: [catalogModel('m', ['none', 'low', 'medium'])],
  });

  const filled = await readModelProperties(
    {
      providers: [
        { id: 'p', kind: 'router', configuration: {}, models: [{ name: 'm' }] },
      ],
      models: { execution: { providerId: 'p', model: 'm' } },
    },
    read,
  );

  assert.deepEqual(filled.models, {
    execution: { providerId: 'p', model: 'm', effort: 'low' },
  });
});
