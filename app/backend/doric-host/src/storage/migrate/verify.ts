// Step 10 (spec "Persisted data"; plans S87 Q4 and S88 Q10): after each
// `Import`, read back what it wrote and compare it with what was sent; after
// the last, `storage/v2.Check` over the whole store, and its counts against
// the copy's.

import type { MessageInitShape } from '@bufbuild/protobuf';
import type { Value } from '@bufbuild/protobuf/wkt';
import type { Client } from '@connectrpc/connect';
import type {
  ImportResponse,
  InspectRequestSchema,
  StorageService,
} from 'bundle/contracts/gen/doric/storage/v2/storage_pb.js';
import type { LayoutCounts } from 'bundle/platform';

import type { FailedRow } from './source.js';

/** One record of a sent call, as `verifyCall` needs it. */
export type SentRecord =
  | {
      readonly kind: 'document';
      readonly type: string;
      readonly id: string;
      /** The value bytes sent (all chunks joined). */
      readonly bytes: Uint8Array;
    }
  | {
      readonly kind: 'entry';
      readonly stream: string;
      readonly sequence: number;
      readonly bytes: Uint8Array;
    }
  | { readonly kind: 'streamHead'; readonly stream: string }
  | { readonly kind: 'truncation'; readonly stream: string }
  | { readonly kind: 'blob'; readonly hash: string };

/** One sent `Import` call. */
export interface SentCall {
  /** `ImportStart.owner`. */
  readonly owner: string;
  /** Its records, in the order sent. */
  readonly records: readonly SentRecord[];
}

/**
 * The read-back or the check found a difference. `message` is
 * `` `${what} ${key}: ${error}` ``. `failure` is one of:
 * - a document: `what` the type, `key` the id, and `error`
 *   `The value read back is absent.` or
 *   `The value read back differs from the value sent.`;
 * - an entry: `what` the stream, `key` the sequence in decimal, with the
 *   same two errors;
 * - `Import`'s counts: `what` is `` `${owner}/` ``, `key` is `Import`, and
 *   `error` is
 *   `Import answered <d> documents, <e> entries, <h> stream heads, <t> truncations and <b> blobs; the call sent <d'>, <e'>, <h'>, <t'> and <b'>.`;
 * - a `Check` violation: `what` is `` `${prefix}/` `` of the violation, `key`
 *   is `Check`, and `error` is `<problem> at <key hex>: <message>`;
 * - `Check`'s counts: `what` is `` `${prefix}/` ``, `key` is `Check`, and
 *   `error` is
 *   `Check counted <d> documents, <e> entries and <b> blobs; the copy wrote <d'>, <e'> and <b'>.`
 */
export class VerifyError extends Error {
  readonly failure: FailedRow;

  constructor(failure: FailedRow) {
    super(`${failure.what} ${failure.key}: ${failure.error}`);
    this.failure = failure;
  }
}

const absent = 'The value read back is absent.';
const differs = 'The value read back differs from the value sent.';

/** The most entries one `Inspect` answers. */
const inspectLimit = 1000;

/**
 * The values `storage.inspect(request)` answers, by item: each item's chunks
 * joined, keyed by `key(item's tuple)`.
 */
const readBack = async <Key>(
  storage: Client<typeof StorageService>,
  request: MessageInitShape<typeof InspectRequestSchema>,
  keyOf: (tuple: readonly Value[]) => Key,
): Promise<Map<Key, Uint8Array>> => {
  const values = new Map<Key, Uint8Array>();
  let current: { key: Key; chunks: Uint8Array[] } | undefined;
  const close = (): void => {
    if (current !== undefined && !values.has(current.key)) {
      values.set(current.key, Buffer.concat(current.chunks));
    }
  };

  for await (const { part } of storage.inspect(request)) {
    if (part.case === 'item') {
      close();
      current = { key: keyOf(part.value.tuple), chunks: [] };
    } else if (part.case === 'chunk' && current !== undefined) {
      current.chunks.push(part.value);
    }
  }

  close();

  return values;
};

/** Whether `left` and `right` hold the same bytes. */
const same = (left: Uint8Array, right: Uint8Array): boolean =>
  Buffer.from(left.buffer, left.byteOffset, left.byteLength).equals(
    Buffer.from(right.buffer, right.byteOffset, right.byteLength),
  );

/**
 * Checks one call that `Import` accepted:
 * 1. Each of `response`'s five counts must equal the number of `sent`
 *    records of that kind. If not, it throws the counts' `VerifyError`.
 * 2. Each document is read back with one
 *    `storage.inspect({ scope: { case: 'document', value: { type, id } } })`.
 *    Its first item's chunks are joined, and the result must equal `bytes`
 *    byte for byte. No item means the value is absent.
 * 3. Each run of consecutive entries of one stream (first sequence `f`, last
 *    `l`) is read back with one
 *    `inspect({ scope: { case: 'entries', value: { stream, afterSequence: f - 1, limit: l - f + 1 } } })`.
 *    An item's sequence is the last element of its `tuple`. Each sent entry
 *    must have an item whose joined chunks equal its `bytes`. Items whose
 *    sequence was not sent are ignored.
 *
 * Records are checked in `sent` order, and the first difference throws. Heads,
 * marks and blobs are counted, not read back. It rejects with `inspect`'s
 * error unchanged. It writes nothing.
 */
export const verifyCall = async (
  storage: Client<typeof StorageService>,
  sent: SentCall,
  response: ImportResponse,
): Promise<void> => {
  const counted = (kind: SentRecord['kind']): number =>
    sent.records.filter((record) => record.kind === kind).length;
  const expected = [
    counted('document'),
    counted('entry'),
    counted('streamHead'),
    counted('truncation'),
    counted('blob'),
  ];
  const answered = [
    response.documents,
    response.entries,
    response.streamHeads,
    response.truncations,
    response.blobs,
  ];

  if (answered.some((count, index) => count !== expected[index])) {
    const [d, e, h, t, b] = answered;
    const [d2, e2, h2, t2, b2] = expected;

    throw new VerifyError({
      what: `${sent.owner}/`,
      key: 'Import',
      error: `Import answered ${d} documents, ${e} entries, ${h} stream heads, ${t} truncations and ${b} blobs; the call sent ${d2}, ${e2}, ${h2}, ${t2} and ${b2}.`,
    });
  }

  const { records } = sent;
  let index = 0;

  while (index < records.length) {
    const record = records[index];

    if (record?.kind === 'document') {
      const values = await readBack(
        storage,
        {
          scope: {
            case: 'document',
            value: { type: record.type, id: record.id },
          },
        },
        () => 0,
      );
      const value = values.get(0);

      if (value === undefined || !same(value, record.bytes)) {
        throw new VerifyError({
          what: record.type,
          key: record.id,
          error: value === undefined ? absent : differs,
        });
      }

      index += 1;
    } else if (record?.kind === 'entry') {
      const run: (SentRecord & { readonly kind: 'entry' })[] = [record];
      let next = records[index + 1];

      while (
        next?.kind === 'entry' &&
        next.stream === record.stream &&
        next.sequence - record.sequence < inspectLimit
      ) {
        run.push(next);
        next = records[index + run.length];
      }

      const first = record.sequence;
      const last = run[run.length - 1]?.sequence ?? first;
      const values = await readBack(
        storage,
        {
          scope: {
            case: 'entries',
            value: {
              stream: record.stream,
              afterSequence: first - 1,
              limit: last - first + 1,
            },
          },
        },
        (tuple) => {
          const kind = tuple.at(-1)?.kind;

          return kind?.case === 'numberValue' ? kind.value : Number.NaN;
        },
      );

      for (const entry of run) {
        const value = values.get(entry.sequence);

        if (value === undefined || !same(value, entry.bytes)) {
          throw new VerifyError({
            what: entry.stream,
            key: String(entry.sequence),
            error: value === undefined ? absent : differs,
          });
        }
      }

      index += run.length;
    } else {
      index += 1;
    }
  }
};

/**
 * Step 10's end (Q10). It runs `storage.check({})`:
 * - At the first `violation`, it stops reading, which cancels the call, and
 *   rejects with the violation's `VerifyError` (4.2).
 * - Otherwise, once the call ends, it compares, for each prefix found in
 *   `check`'s counts or in `counts`, in ascending prefix order, the
 *   `documents`, `entries` and `blobs` of both. An absent side counts 0, so
 *   `doric` (keys only) matches. At the first prefix that differs, it rejects
 *   with the counts' `VerifyError` (4.2), `Check`'s numbers first.
 * `keys` is not compared. It resolves when nothing differs. It rejects with
 * `check`'s error unchanged. It writes nothing.
 */
export const checkCopy = async (
  storage: Client<typeof StorageService>,
  counts: ReadonlyMap<string, LayoutCounts>,
): Promise<void> => {
  const counted = new Map<string, readonly [number, number, number]>();

  for await (const { part } of storage.check({})) {
    if (part.case === 'violation') {
      const { prefix, key, problem, message } = part.value;

      throw new VerifyError({
        what: `${prefix}/`,
        key: 'Check',
        error: `${problem} at ${Buffer.from(key).toString('hex')}: ${message}`,
      });
    }

    if (part.case === 'count') {
      const { prefix, documents, entries, blobs } = part.value;

      counted.set(prefix, [documents, entries, blobs]);
    }
  }

  const prefixes = [...new Set([...counted.keys(), ...counts.keys()])].sort();

  for (const prefix of prefixes) {
    const [d, e, b] = counted.get(prefix) ?? [0, 0, 0];
    const wrote = counts.get(prefix);
    const [d2, e2, b2] = [
      wrote?.documents ?? 0,
      wrote?.entries ?? 0,
      wrote?.blobs ?? 0,
    ];

    if (d !== d2 || e !== e2 || b !== b2) {
      throw new VerifyError({
        what: `${prefix}/`,
        key: 'Check',
        error: `Check counted ${d} documents, ${e} entries and ${b} blobs; the copy wrote ${d2}, ${e2} and ${b2}.`,
      });
    }
  }
};
