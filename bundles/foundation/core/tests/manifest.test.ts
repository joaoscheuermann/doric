// The core manifest once the kind descriptor carries the optional `site`
// (bundle isolation 6(b)): the minor 1.16.0, still asking for platform ^1.0.0
// (AC6.3: no range rises). Since grpc-processes S62c it provides models/v1 at
// its .proto header version, 1.5.0, and lists models.provider/v1, which its
// host process calls, as optional. S62d3 (SK-1): `skills/v1` 1.3.0 stores a
// skill's `allowedTools` as given, a contract minor, so core ships as 1.17.0.
// The provider-less configuration makes the catalog fill accept a
// configuration without a default execution, a patch: core ships as 1.17.1.
// S84 (AC4.21): `core` stores through `storage/v2`, provides `events/v1` 1.2.0
// with `EventSinkService`, and no longer provides `storage/v1` or
// `core.event-hooks/v1`, so core ships as 1.18.0.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

interface Manifest {
  readonly version: string;
  readonly engines: { readonly doric: string };
  readonly provides: readonly string[];
  readonly requires?: readonly string[];
  readonly optional?: readonly string[];
}

const manifest = async (): Promise<Manifest> =>
  JSON.parse(
    await readFile(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../manifest.json'),
      'utf8',
    ),
  ) as Manifest;

void test('core ships as 1.18.0, provides models/v1@1.5.0 and asks for platform ^1.0.0', async () => {
  const { version, provides, engines } = await manifest();

  assert.equal(version, '1.18.0');
  assert.deepEqual(
    provides.filter((entry) => entry.startsWith('models/v1@')),
    ['models/v1@1.5.0'],
  );
  assert.equal(engines.doric, '^1.0.0');
});

void test('core provides skills/v1@1.3.0', async () => {
  const { provides } = await manifest();

  assert.deepEqual(
    provides.filter((entry) => entry.startsWith('skills/v1@')),
    ['skills/v1@1.3.0'],
  );
});

void test('core lists models.provider/v1 as optional', async () => {
  const { optional = [] } = await manifest();

  assert.ok(optional.includes('models.provider/v1'));
});

void test('core requires only storage/v2 and provides events/v1@1.2.0', async () => {
  const { provides, requires = [] } = await manifest();

  assert.deepEqual(requires, ['storage/v2@^2.0.0']);
  assert.deepEqual(
    provides.filter((entry) => entry.startsWith('events/v1@')),
    ['events/v1@1.2.0'],
  );
});

void test('core provides neither storage/v1 nor core.event-hooks/v1', async () => {
  const { provides } = await manifest();

  assert.deepEqual(
    provides.filter(
      (entry) =>
        entry.startsWith('storage/v1@') ||
        entry.startsWith('core.event-hooks/v1@'),
    ),
    [],
  );
});
