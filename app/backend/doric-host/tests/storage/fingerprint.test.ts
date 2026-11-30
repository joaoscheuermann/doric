// The copy's pure parts (spec `docs/designs/grpc-processes.md`, "Persisted
// data": "The copy" step 1 and "Beside a running host"; plan S87c, F1 and
// H1–H3): the 1.x database's fingerprint (`legacy/fingerprint.ts`) and the
// judgement of a host's heartbeat (`migrate/host.ts`). No database, no engine.

import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

import { create } from '@bufbuild/protobuf';
import { HostHeartbeatSchema } from 'bundle/platform';

import { fingerprintOf } from '../../src/storage/legacy/fingerprint.js';
import { hostInUse } from '../../src/storage/migrate/host.js';

/** The lowercase hex SHA-256 of the empty string. */
const emptyDigest =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

describe('legacy/fingerprint: fingerprintOf', () => {
  test('F1: the counts as given, the newest credential time in ISO form, and the SHA-256 hex of the lines joined with a newline', () => {
    const fingerprint = fingerprintOf({
      lastPosition: 7,
      credentialCount: 2,
      credentialUpdatedAt: new Date('2026-10-01T11:30:00.250Z'),
      blobHashes: ['sha256:aa', 'sha256:bb'],
      typeLines: ['a.x/v1 []'],
    });

    assert.deepEqual(
      {
        lastPosition: fingerprint.lastPosition,
        credentialCount: fingerprint.credentialCount,
        credentialUpdatedAt: fingerprint.credentialUpdatedAt,
        blobDigest: fingerprint.blobDigest,
        typeDigest: fingerprint.typeDigest,
      },
      {
        lastPosition: 7,
        credentialCount: 2,
        credentialUpdatedAt: '2026-10-01T11:30:00.250Z',
        // SHA-256 of "sha256:aa\nsha256:bb".
        blobDigest:
          '66df0b139770d007b40c18773ab1ec2d3a0f06cc51bdde753f0c33079e0eda44',
        // SHA-256 of "a.x/v1 []".
        typeDigest:
          'd6f922aed2caa273d7d3fa6a1e003ff5c61da119af67e7cbbecff1125f41c9da',
      },
    );
  });

  test('F1: no credential gives an empty credentialUpdatedAt, and an empty list hashes the empty string', () => {
    const fingerprint = fingerprintOf({
      lastPosition: 0,
      credentialCount: 0,
      blobHashes: [],
      typeLines: [],
    });

    assert.equal(fingerprint.credentialCount, 0);
    assert.equal(fingerprint.credentialUpdatedAt, '');
    assert.equal(fingerprint.blobDigest, emptyDigest);
    assert.equal(fingerprint.typeDigest, emptyDigest);
  });
});

describe('migrate/host: hostInUse', () => {
  const now = 1_800_000_000_000;
  const heartbeat = (age: number) =>
    create(HostHeartbeatSchema, {
      startedAt: now - 3_600_000,
      heartbeatAt: now - age,
      hostname: 'h',
    });

  test('H1: a heartbeat 59,999 ms old refuses with the spec message, in whole seconds rounded down', () => {
    assert.deepEqual(hostInUse(heartbeat(59_999), now), {
      refuse: true,
      line: 'A Doric host is using this store (last seen 59 s ago on h); stop it first.',
    });
  });

  test('H2: a heartbeat 60,000 ms old is stale: not refused, with the ignored line', () => {
    assert.deepEqual(hostInUse(heartbeat(60_000), now), {
      refuse: false,
      line: 'ignored a stale host heartbeat: last seen 60 s ago on h',
    });
  });

  test('H3: no heartbeat gives undefined', () => {
    assert.equal(hostInUse(undefined, now), undefined);
  });
});
