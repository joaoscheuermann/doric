// The rules of `host-config.configuration/v1` 1.4.0, which `settings/v1`
// applies to the stored value: a configuration may have no provider and no
// default execution, a default execution names a configured provider, and
// `models` stays required.

import assert from 'node:assert/strict';
import test from 'node:test';

import { fromJson, type JsonValue } from '@bufbuild/protobuf';
import { pathToString } from '@bufbuild/protobuf/reflect';
import { createValidator } from '@bufbuild/protovalidate';

import { ConfigurationValueSchema } from '../src/contracts/gen/doric/host_config/configuration/v1/configuration_pb.js';
import { defaultConfig } from '../src/host/config/schema.js';
import { providerConfig } from '../src/testing.js';

/** protovalidate's verdict on a configuration, read as its JSON. */
const validate = (value: unknown) =>
  createValidator().validate(
    ConfigurationValueSchema,
    fromJson(ConfigurationValueSchema, value as JsonValue),
  );

/** The violations of a verdict, by field path and rule id. */
const violations = (result: ReturnType<typeof validate>) =>
  (result.violations ?? []).map((violation) => ({
    field: pathToString(violation.field),
    ruleId: violation.ruleId,
  }));

void test('accepts the default configuration, which has no provider and no default execution', () => {
  const result = validate(defaultConfig);

  assert.equal(result.kind, 'valid', JSON.stringify(violations(result)));
});

void test('accepts providers with no default execution', () => {
  const result = validate({ ...providerConfig, models: {} });

  assert.equal(result.kind, 'valid', JSON.stringify(violations(result)));
});

void test('refuses a default execution on a provider the configuration does not hold', () => {
  const result = validate({
    ...providerConfig,
    models: { execution: { providerId: 'gone', model: 'm' } },
  });

  assert.equal(result.kind, 'invalid');
  assert.deepEqual(
    violations(result).map(({ ruleId }) => ruleId),
    ['configuration_value.known_provider'],
  );
});

void test('refuses a configuration without models, on that field', () => {
  const withoutModels: Record<string, unknown> = { ...defaultConfig };
  delete withoutModels.models;

  const result = validate(withoutModels);

  assert.equal(result.kind, 'invalid');
  assert.deepEqual(violations(result), [
    { field: 'models', ruleId: 'required' },
  ]);
});
