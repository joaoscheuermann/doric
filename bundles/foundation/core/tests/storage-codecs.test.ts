// S82b: core's settings codecs (spec `docs/designs/grpc-processes.md`,
// T4.29, C2). `coreStorageFiles` registers as `core` on the `sqlite` engine
// (`openTestStorage('core', coreStorageFiles)`); `coreCodecs` maps exactly
// `core.settings/v1` and `core.settings-generation/v1`, and no stream; a
// settings document and the generation counter read back through
// `jsonStorage` as written, a `null` space value included.

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';

import { type JsonStorage, jsonStorage } from 'storage';
import { openTestStorage, type TestStorage } from 'storage/testing';

import { SettingsDocumentSchema } from '../src/contracts/gen/doric/core/settings/v1/settings_pb.js';
import { SettingsGenerationDocumentSchema } from '../src/contracts/gen/doric/core/settings_generation/v1/settings_generation_pb.js';
import { coreCodecs, coreStorageFiles } from '../src/host/storage-codecs.js';

const caseTimeoutMs = 120_000;

const SETTINGS = 'core.settings/v1';
const GENERATION = 'core.settings-generation/v1';

describe('coreCodecs', () => {
  test('maps core.settings/v1 and core.settings-generation/v1 only, with no streams', () => {
    assert.deepEqual(Object.keys(coreCodecs.types).sort(), [
      GENERATION,
      SETTINGS,
    ]);
    assert.equal(coreCodecs.types[SETTINGS]?.schema, SettingsDocumentSchema);
    assert.equal(
      coreCodecs.types[GENERATION]?.schema,
      SettingsGenerationDocumentSchema,
    );
    assert.deepEqual(Object.keys(coreCodecs.streams), []);
  });
});

describe('coreCodecs over the sqlite engine', {
  timeout: caseTimeoutMs,
}, () => {
  let opened: TestStorage | undefined;
  let json: JsonStorage;

  before(async () => {
    // Registration of the three files as `core` succeeds.
    opened = await openTestStorage('core', coreStorageFiles);
    json = jsonStorage(opened.storage, coreCodecs);
  });

  after(async () => {
    await opened?.close();
  });

  beforeEach(async () => {
    await opened?.reset();
  });

  test('coreStorageFiles registers as core', () => {
    assert.ok(opened !== undefined);
  });

  test('a settings document reads back as written', async () => {
    const value = {
      value: {
        theme: 'light',
        size: 2,
        tags: ['a', 'b'],
        nested: { on: true },
      },
      version: '1.2.0',
      updatedAt: '2026-10-09T12:00:00.005Z',
      generation: 2,
    };

    await json.commit({
      put: [{ type: SETTINGS, id: 'notes.prefs/v1', value }],
    });

    const stored = await json.get({ type: SETTINGS, id: 'notes.prefs/v1' });

    assert.deepEqual(stored?.value, value);
  });

  test('the generation counter reads back as written', async () => {
    const value = { generation: 3 };

    await json.commit({ put: [{ type: GENERATION, id: 'global', value }] });

    const stored = await json.get({ type: GENERATION, id: 'global' });

    assert.deepEqual(stored?.value, value);
  });

  test('a null space value is kept', async () => {
    const value = {
      value: null,
      version: '1.0.0',
      updatedAt: '2026-10-09T12:00:00.005Z',
      generation: 1,
    };

    await json.commit({
      put: [{ type: SETTINGS, id: 'notes.empty/v1', value }],
    });

    const stored = await json.get({ type: SETTINGS, id: 'notes.empty/v1' });

    assert.deepEqual(stored?.value, value);
  });
});
