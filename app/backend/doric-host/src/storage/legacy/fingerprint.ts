// The 1.x database's fingerprint (spec "Persisted data", "The copy" steps 4 and 6):
// what the layout marker's `source` records, so that a later `copy` can tell
// whether 1.x wrote after the migration. A blob's put or delete and a type's
// declaration write no `storage_commit` row, hence the two digests.

import { createHash } from 'node:crypto';

import { create } from '@bufbuild/protobuf';
import {
  type SourceFingerprint,
  SourceFingerprintSchema,
} from 'bundle/platform';

import type { LegacySource } from './read.js';

/** What the fingerprint is computed from, as the reader answers it. */
export interface FingerprintInputs {
  /** `LegacySource.lastPosition()`. */
  readonly lastPosition: number;
  /** `LegacySource.credentialStats().count`. */
  readonly credentialCount: number;
  /** `LegacySource.credentialStats().updatedAt`; absent with no credential. */
  readonly credentialUpdatedAt?: Date;
  /** Every blob hash, in `blobHashes()` order. */
  readonly blobHashes: readonly string[];
  /** One `<type> <indexesText>` per `declaredTypes()` row, in its order. */
  readonly typeLines: readonly string[];
}

/** The lowercase hex SHA-256 of the UTF-8 bytes of `lines` joined with `\n`. */
const digest = (lines: readonly string[]): string =>
  createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');

/**
 * The `SourceFingerprint` message of `inputs`:
 * - `lastPosition` and `credentialCount` as given;
 * - `credentialUpdatedAt` is `credentialUpdatedAt.toISOString()`, or `''`
 *   when absent;
 * - `blobDigest` is the lowercase hex SHA-256 of the UTF-8 bytes of
 *   `blobHashes.join('\n')`;
 * - `typeDigest` is the same of `typeLines.join('\n')`.
 *
 * An empty list hashes the empty string. Pure and total: equal inputs give
 * equal fingerprints.
 */
export const fingerprintOf = (inputs: FingerprintInputs): SourceFingerprint =>
  create(SourceFingerprintSchema, {
    lastPosition: inputs.lastPosition,
    credentialCount: inputs.credentialCount,
    credentialUpdatedAt: inputs.credentialUpdatedAt?.toISOString() ?? '',
    blobDigest: digest(inputs.blobHashes),
    typeDigest: digest(inputs.typeLines),
  });

/**
 * Reads the inputs through `source`: `lastPosition()`, `credentialStats()`,
 * every `blobHashes()`, and every `declaredTypes()` row as
 * `` `${type} ${indexesText}` ``. Returns `fingerprintOf` of them. It holds the
 * hashes and lines in memory, which are small next to the rows. Rejects with
 * the reader's error. It neither writes nor closes `source`.
 */
export const readFingerprint = async (
  source: LegacySource,
): Promise<SourceFingerprint> => {
  const lastPosition = await source.lastPosition();
  const stats = await source.credentialStats();
  const blobHashes: string[] = [];

  for await (const hash of source.blobHashes()) blobHashes.push(hash);

  const typeLines: string[] = [];

  for await (const { type, indexesText } of source.declaredTypes()) {
    typeLines.push(`${type} ${indexesText}`);
  }

  return fingerprintOf({
    lastPosition,
    credentialCount: stats.count,
    ...(stats.updatedAt === undefined
      ? {}
      : { credentialUpdatedAt: stats.updatedAt }),
    blobHashes,
    typeLines,
  });
};

/**
 * Whether `stored`, a marker's `source`, records the same database as
 * `current`: all five fields are equal (`===`). An absent `stored` (a marker
 * written by `init`, `migratedFrom: "none"`) is never the same.
 */
export const sameFingerprint = (
  stored: SourceFingerprint | undefined,
  current: SourceFingerprint,
): boolean =>
  stored !== undefined &&
  stored.lastPosition === current.lastPosition &&
  stored.credentialCount === current.credentialCount &&
  stored.credentialUpdatedAt === current.credentialUpdatedAt &&
  stored.blobDigest === current.blobDigest &&
  stored.typeDigest === current.typeDigest;
