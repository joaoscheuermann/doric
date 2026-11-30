// The walk over a 1.x database (spec "Persisted data": `check-source` runs
// steps 3, 4 and the conversion of step 6). It reads every row once and
// converts it. It writes nothing and starts no bundle. `check-source` (S86)
// prints its report. `copy` (S87) reuses the walk.

import { createHash } from 'node:crypto';

import type { LegacySource } from '../legacy/read.js';
import {
  ConversionError,
  type Converted,
  convertCredential,
  convertDocument,
  convertEntry,
  credentialType,
  type StoredMessages,
  streamPrefix,
} from '../persisted-json.js';

/** One key a conversion dropped. */
export interface DroppedKey {
  /** The document's type, or the entry's stream (the full stream name, not the prefix). */
  readonly at: string;
  /** The document's id, or the entry's sequence in decimal. */
  readonly key: string;
  /** One path of `Converted.dropped`. */
  readonly path: string;
}

/** One row that does not convert. */
export interface FailedRow {
  /**
   * The document's type (`core.credential/v1` for a credential), the entry's
   * full stream name, or `'blob'`.
   */
  readonly what: string;
  /** The document's or credential's id, the entry's sequence in decimal, or the blob's hash. */
  readonly key: string;
  /**
   * One line: `ConversionError.message`, followed by ` at <path>` when the
   * error has a `path`; for a blob, `bytes hash to sha256:<hex>`.
   */
  readonly error: string;
}

/** What the walk found. Counts cover only rows that converted. */
export interface SourceReport {
  /** Converted documents per type; converted credentials count under `core.credential/v1`. */
  readonly types: ReadonlyMap<string, number>;
  /**
   * Per stream prefix: the `storage_stream` rows whose stream has that
   * prefix, and the entries that converted. A stream with no prefix is not
   * counted, and each of its entries is a `FailedRow`.
   */
  readonly streams: ReadonlyMap<
    string,
    { readonly streams: number; readonly entries: number }
  >;
  /** Blobs whose bytes hash to their key. */
  readonly blobs: number;
  /** Every dropped key, in walk order: documents, credentials, entries. */
  readonly dropped: readonly DroppedKey[];
  /**
   * Every row that does not convert, in walk order: documents, credentials,
   * entries, blobs. It is empty when every row converts. The walk never stops
   * at a failure (Q4).
   */
  readonly failures: readonly FailedRow[];
}

/**
 * The key of the failure of a `storage_stream` row whose stream has no
 * prefix: no entry has sequence 0, so it never shares an entry's key.
 */
const streamRowKey = '0';

/** The failure text of `error`, on one line (`FailedRow.error`). */
const errorText = (error: unknown): string => {
  const text =
    error instanceof ConversionError && error.path !== undefined
      ? `${error.message} at ${error.path}`
      : error instanceof Error
        ? error.message
        : String(error);

  return text.replace(/\s*\n\s*/g, '; ');
};

/**
 * Reads, through `source`, every document (by type, id), credential (by id),
 * stream, entry (by stream, sequence) and blob (by hash). It converts each
 * value with `persisted-json.ts`, and checks that each blob's bytes hash to
 * its key (`sha256:` plus the lowercase hex SHA-256).
 *
 * It does not check migrations (the caller runs
 * `source.missingMigrations()` first) and does not close `source`.
 *
 * It resolves with the report whatever rows fail. It rejects only with the
 * reader's error when a read fails. No call writes.
 */
export const checkSource = async (input: {
  readonly source: LegacySource;
  readonly messages: StoredMessages;
}): Promise<SourceReport> => {
  const { source, messages } = input;
  const types = new Map<string, number>();
  const streams = new Map<string, { streams: number; entries: number }>();
  const dropped: DroppedKey[] = [];
  const failures: FailedRow[] = [];
  let blobs = 0;

  /** Runs `convert`; records its dropped keys, or its failure. */
  const attempt = <T extends Converted>(
    at: string,
    key: string,
    convert: () => T,
  ): T | undefined => {
    try {
      const converted = convert();

      for (const path of converted.dropped) dropped.push({ at, key, path });

      return converted;
    } catch (error) {
      failures.push({ what: at, key, error: errorText(error) });

      return undefined;
    }
  };

  const count = (type: string): void => {
    types.set(type, (types.get(type) ?? 0) + 1);
  };

  const streamCount = (prefix: string) => {
    const counts = streams.get(prefix) ?? { streams: 0, entries: 0 };

    streams.set(prefix, counts);

    return counts;
  };

  for await (const { type, id, value } of source.documents()) {
    if (attempt(type, id, () => convertDocument(messages, type, id, value))) {
      count(type);
    }
  }

  for await (const row of source.credentials()) {
    if (
      attempt(credentialType, row.id, () => convertCredential(messages, row))
    ) {
      count(credentialType);
    }
  }

  for await (const { stream } of source.streams()) {
    const prefix = streamPrefix(messages, stream);

    if (prefix === undefined) {
      failures.push({
        what: stream,
        key: streamRowKey,
        error: `No stream_entry message declares a prefix of ${stream}.`,
      });
    } else {
      streamCount(prefix).streams += 1;
    }
  }

  for await (const { stream, sequence, value } of source.entries()) {
    const converted = attempt(stream, String(sequence), () =>
      convertEntry(messages, stream, value),
    );

    if (converted !== undefined) streamCount(converted.prefix).entries += 1;
  }

  for await (const { hash, bytes } of source.blobs()) {
    const actual = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

    if (actual === hash) {
      blobs += 1;
    } else {
      failures.push({
        what: 'blob',
        key: hash,
        error: `bytes hash to ${actual}`,
      });
    }
  }

  return { types, streams, blobs, dropped, failures };
};

/** Bytewise order of two strings (their UTF-8 bytes). */
const bytewise = (left: string, right: string): number =>
  Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));

/**
 * The report's lines (Q8), without newlines, in this order:
 * 1. `<type>: <n> documents`, one per key of `types`, in bytewise order.
 * 2. `<prefix>: <s> streams, <n> entries`, one per key of `streams`, in
 *    bytewise order.
 * 3. `blobs: <n>`.
 * 4. `dropped <at> <key> <path>`, one per `dropped` item, in its order.
 * 5. `failed <what> <key>: <error>`, one per `failures` item, in its order
 *    (`failed blob <hash>: <error>` for a blob).
 * 6. The last line: `Every 1.x row converts; nothing was written.` when
 *    `failures` is empty, or else
 *    `<failures.length> rows do not convert; nothing was written.`.
 *
 * It is pure and total. S87 adds the cut lines between steps 4 and 5.
 */
export const formatReport = (report: SourceReport): readonly string[] => [
  ...[...report.types.keys()]
    .sort(bytewise)
    .map((type) => `${type}: ${report.types.get(type) ?? 0} documents`),
  ...[...report.streams.entries()]
    .sort(([left], [right]) => bytewise(left, right))
    .map(
      ([prefix, { streams, entries }]) =>
        `${prefix}: ${streams} streams, ${entries} entries`,
    ),
  `blobs: ${report.blobs}`,
  ...report.dropped.map(({ at, key, path }) => `dropped ${at} ${key} ${path}`),
  ...report.failures.map(
    ({ what, key, error }) => `failed ${what} ${key}: ${error}`,
  ),
  report.failures.length === 0
    ? 'Every 1.x row converts; nothing was written.'
    : `${report.failures.length} rows do not convert; nothing was written.`,
];
