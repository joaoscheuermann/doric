// The migration's limits on a converted value (spec
// `docs/designs/grpc-processes.md`, "Persisted data", step 6 and the stops;
// A34, A36; plan S87b, Q9): the output cut, the event cut, the event stop, the
// 3 MiB entry stop and the 16 MiB document stop, through `migrate/cut.ts` and
// the walk of `migrate/source.ts`. No database: values are converted through
// the messages of the staged descriptors in `app/backend/doric-host/dist/bundles`,
// which `doric-host:build` stages, and the walk reads an in-memory source.

import assert from 'node:assert/strict';
import { basename, dirname, join, resolve } from 'node:path';
import test, { before, describe } from 'node:test';
import { fileURLToPath } from 'node:url';

import { fromBinary, toJson } from '@bufbuild/protobuf';
import { discoverBundles } from 'bundle';
import { readStagedCatalogIndex } from 'bundle/platform';

import type {
  LegacyDocument,
  LegacyEntry,
  LegacySource,
  LegacyStream,
} from '../../src/storage/legacy/read.js';
import {
  type Cut,
  cutFloor,
  cutMarker,
  documentLimit,
  eventLimit,
  fitEntry,
  outputLimit,
} from '../../src/storage/migrate/cut.js';
import {
  formatReport,
  RowFailure,
  type WalkedRow,
  walkSource,
} from '../../src/storage/migrate/source.js';
import {
  ConversionError,
  type Converted,
  convertDocument,
  convertEntry,
  type StoredMessages,
  storedMessages,
} from '../../src/storage/persisted-json.js';
import {
  largeEventEntry,
  longOutputEntry,
  plainDocuments,
  projectId,
  promptId,
  threadId,
  threadStream,
} from './persisted-v1.js';

/** The repository's root, from `dist-tests/tests/storage`. */
const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
  '..',
);

const bundlesPath = join(repositoryRoot, 'app/backend/doric-host/dist/bundles');

const mib = 1_048_576;

let messages: StoredMessages;

before(async () => {
  const ids = (await discoverBundles(bundlesPath)).map(
    (bundle) => bundle.read?.manifest.id ?? basename(bundle.dir),
  );

  messages = storedMessages(
    (await readStagedCatalogIndex(bundlesPath, ids)).registry,
  );
});

type Json = Record<string, unknown>;

/** A thread event envelope as 1.x stored it. */
const envelope = (type: string, event: Json): Json => ({
  projectId,
  threadId,
  promptId,
  type,
  event,
});

/** `value` converted as an entry of the thread's stream. */
const entryOf = (value: unknown): Converted & { readonly prefix: string } =>
  convertEntry(messages, threadStream, value);

/** The `event` of `converted`, read back from its bytes. */
const eventOf = (converted: Converted): Json => {
  const { schema, bytes } = converted;
  const json = toJson(schema, fromBinary(schema, bytes), {
    registry: messages.registry,
  }) as { readonly event: Json };

  return json.event;
};

/** The marker `capOutput` writes after the kept units. */
const marker = (omitted: number, length: number): string =>
  `\n… [truncated ${omitted} of ${length} characters]`;

/** Whether `value` holds a lone surrogate. */
const hasLoneSurrogate = (value: string): boolean =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
    value,
  );

/** Whether `error` is a `ConversionError` whose message matches `pattern`. */
const conversionError =
  (pattern: RegExp) =>
  (error: unknown): boolean =>
    error instanceof ConversionError && pattern.test(error.message);

/** The `runtime.attachment/v1` fixture, whose `name` is a free string. */
const attachment = (): (typeof plainDocuments)[number] => {
  const fixture = plainDocuments.find(
    ({ type }) => type === 'runtime.attachment/v1',
  );

  assert.ok(fixture);

  return fixture;
};

/**
 * The attachment's 1.x value with a `name` long enough that `convert` gives a
 * binary of exactly `size` bytes (asserted).
 */
const attachmentOfSize = (
  size: number,
  convert: (value: Json) => Converted,
): Json => {
  const base = attachment().value;
  const probe = convert({ ...base, name: 'n'.repeat(size) });
  const overhead = probe.bytes.length - size;
  const value = { ...base, name: 'n'.repeat(size - overhead) };

  assert.equal(convert(value).bytes.length, size, 'the fixture has its size');

  return value;
};

const convertAttachment = (value: Json): Converted =>
  convertDocument(messages, attachment().type, attachment().id, value);

async function* rowsOf<T>(rows: readonly T[]): AsyncIterable<T> {
  yield* rows;
}

/** A 1.x source that holds only `rows`, every migration applied. */
const sourceOf = (rows: {
  readonly documents?: readonly LegacyDocument[];
  readonly streams?: readonly LegacyStream[];
  readonly entries?: readonly LegacyEntry[];
}): LegacySource => ({
  missingMigrations: () => Promise.resolve([]),
  documents: () => rowsOf(rows.documents ?? []),
  streams: () => rowsOf(rows.streams ?? []),
  entries: () => rowsOf(rows.entries ?? []),
  blobs: () => rowsOf([]),
  credentials: () => rowsOf([]),
  truncations: () => rowsOf([]),
  identity: () => Promise.resolve(undefined),
  declaredTypes: () => rowsOf([]),
  lastPosition: () => Promise.resolve(0),
  credentialStats: () => Promise.resolve({ count: 0 }),
  blobHashes: () => rowsOf([]),
  close: () => Promise.resolve(),
});

const at = new Date('2026-10-20T09:30:00.000Z');

const documentRow = (id: string, value: Json): LegacyDocument => ({
  type: attachment().type,
  id,
  revision: 1,
  value,
  updatedAt: at,
});

describe('migrate/cut: the limits', () => {
  test("the limits are the spec's numbers", () => {
    assert.equal(outputLimit, 524_288);
    assert.equal(eventLimit, 3_145_728);
    assert.equal(documentLimit, 16_777_216);
    assert.equal(cutFloor, 1_024);
  });

  test('K1: cutMarker keeps the first units and appends capOutput’s marker, and keeps a value within keep whole', () => {
    assert.equal(
      cutMarker('x'.repeat(600_000), 524_288),
      `${'x'.repeat(524_288)}${marker(75_712, 600_000)}`,
    );
    assert.equal(cutMarker('short', 5), 'short');
  });

  test('K1: a tool.finished output of 600,000 characters keeps 524,288 units and the marker, with one output cut', () => {
    const input = entryOf(longOutputEntry.value);

    const { converted, cuts } = fitEntry(messages, input);

    const record = eventOf(converted).record as Json;

    assert.equal(
      record.output,
      `${'o'.repeat(524_288)}${marker(75_712, 600_000)}`,
    );
    assert.deepEqual(cuts, [{ kind: 'output', from: 600_000, to: 524_288 }]);
    assert.ok(converted.bytes.length < 3_145_728);
  });

  test('K2: an output of exactly 524,288 characters is not cut', () => {
    const input = entryOf(
      envelope('tool.finished', {
        type: 'tool.finished',
        record: { id: 'call-1', output: 'o'.repeat(524_288) },
      }),
    );

    const result = fitEntry(messages, input);

    assert.deepEqual(result.cuts, []);
    assert.equal(result.converted, input, 'the input itself is returned');
  });

  test('K2: an output of 524,289 characters is cut', () => {
    const input = entryOf(
      envelope('tool.finished', {
        type: 'tool.finished',
        record: { id: 'call-1', output: 'o'.repeat(524_289) },
      }),
    );

    const { converted, cuts } = fitEntry(messages, input);

    assert.equal(
      (eventOf(converted).record as Json).output,
      `${'o'.repeat(524_288)}${marker(1, 524_289)}`,
    );
    assert.deepEqual(cuts, [{ kind: 'output', from: 524_289, to: 524_288 }]);
  });

  test('K2: the same output under another envelope type is not cut', () => {
    const input = entryOf(
      envelope('tool.started', {
        type: 'tool.started',
        record: { id: 'call-1', output: 'o'.repeat(600_000) },
      }),
    );

    const result = fitEntry(messages, input);

    assert.deepEqual(result.cuts, []);
    assert.equal(
      (eventOf(result.converted).record as Json).output,
      'o'.repeat(600_000),
    );
  });

  test('K3: an executor event of 4 MiB ends within 3,145,728 bytes, its 2 MiB string cut to half, with one event cut', () => {
    const input = entryOf(largeEventEntry.value);

    assert.ok(input.bytes.length > 3_145_728, 'the fixture is over the limit');

    const { converted, cuts } = fitEntry(messages, input);
    const event = eventOf(converted);

    assert.ok(converted.bytes.length <= 3_145_728);
    assert.equal(
      event.stdout,
      `${'a'.repeat(1_048_576)}${marker(1_048_576, 2_097_152)}`,
    );
    // 1 MiB + 1.5 MiB + 0.5 MiB of content alone fills the limit, so the
    // 1.5 MiB string, the longest after the first cut, is cut next.
    assert.equal(
      event.stderr,
      `${'b'.repeat(786_432)}${marker(786_432, 1_572_864)}`,
    );
    assert.equal(event.log, 'c'.repeat(0.5 * mib));
    assert.equal(cuts.length, 1);

    const [cut] = cuts as [Cut];

    assert.equal(cut.kind, 'event');
    assert.equal(cut.from, input.bytes.length);
    assert.equal(cut.to, converted.bytes.length);
    assert.ok(cut.from > eventLimit && eventLimit >= cut.to);
  });

  test('K3: the longest string is the one cut, wherever it stands', () => {
    const input = entryOf(
      envelope('tool.output', {
        stderr: 'b'.repeat(1.5 * mib),
        stdout: 'a'.repeat(2 * mib),
        log: 'c'.repeat(0.5 * mib - 8_192),
      }),
    );

    assert.ok(input.bytes.length > 3_145_728, 'the fixture is over the limit');

    const { converted, cuts } = fitEntry(messages, input);
    const event = eventOf(converted);

    assert.equal(
      event.stdout,
      `${'a'.repeat(1_048_576)}${marker(1_048_576, 2_097_152)}`,
    );
    assert.equal(event.stderr, 'b'.repeat(1.5 * mib));
    assert.equal(event.log, 'c'.repeat(0.5 * mib - 8_192));
    assert.deepEqual(
      cuts.map(({ kind }) => kind),
      ['event'],
    );
  });

  test("K4: of two strings of equal length, the first in the event's stored key order is cut", () => {
    const input = entryOf(
      envelope('tool.output', {
        zeta: 'z'.repeat(1_600_000),
        alpha: 'a'.repeat(1_600_000),
      }),
    );

    assert.ok(input.bytes.length > 3_145_728, 'the fixture is over the limit');

    const { converted } = fitEntry(messages, input);
    const event = eventOf(converted);

    assert.equal(
      event.zeta,
      `${'z'.repeat(800_000)}${marker(800_000, 1_600_000)}`,
    );
    assert.equal(event.alpha, 'a'.repeat(1_600_000));
  });

  test('K5: a string of astral characters cut at an odd point keeps no lone surrogate', () => {
    // 800,001 astral characters: 1,600,002 units and 3,200,004 UTF-8 bytes.
    // Half is 800,001 units, which would end on a high surrogate, so 800,000
    // units (400,000 characters) are kept.
    const original = '😀'.repeat(800_001);
    const input = entryOf(envelope('tool.output', { text: original }));

    assert.ok(input.bytes.length > 3_145_728, 'the fixture is over the limit');

    const { converted } = fitEntry(messages, input);
    const json = toJson(converted.schema, converted.message, {
      registry: messages.registry,
    }) as { readonly event: Json };
    const text = json.event.text as string;

    assert.equal(hasLoneSurrogate(text), false);
    assert.equal(text, `${'😀'.repeat(400_000)}${marker(800_002, 1_600_002)}`);
  });

  test('K6: an event of 4,000 strings of 1,000 units fails with ConversionError naming 3145728', () => {
    const input = entryOf(
      envelope('tool.output', {
        parts: Array.from({ length: 4_000 }, () => 'p'.repeat(1_000)),
      }),
    );

    assert.throws(
      () => fitEntry(messages, input),
      conversionError(
        /^The event is \d+ bytes, over 3145728, and its longest string holds 1024 code units or fewer\.$/,
      ),
    );
  });

  for (const length of [1_025, 1_050, 1_070]) {
    test(`K6: a longest string of ${length} units, which its marker cannot shorten, ends in the stop instead of cutting forever`, {
      timeout: 120_000,
    }, () => {
      const input = entryOf(
        envelope('tool.output', {
          first: 'f'.repeat(length),
          parts: Array.from({ length: 4_000 }, () => 'p'.repeat(1_000)),
        }),
      );

      assert.throws(
        () => fitEntry(messages, input),
        conversionError(
          /^The event is \d+ bytes, over 3145728, and its longest string holds 1024 code units or fewer\.$/,
        ),
      );
    });
  }

  test('K7: an entry that is not an envelope of 3,145,729 bytes fails, and one of 3,145,728 passes whole', () => {
    const over = convertAttachment(
      attachmentOfSize(3_145_729, convertAttachment),
    );
    const atLimit = convertAttachment(
      attachmentOfSize(3_145_728, convertAttachment),
    );

    assert.throws(
      () => fitEntry(messages, over),
      conversionError(/^The entry is 3145729 bytes, over 3145728\.$/),
    );

    const result = fitEntry(messages, atLimit);

    assert.deepEqual(result.cuts, []);
    assert.equal(result.converted, atLimit, 'the input itself is returned');
  });
});

describe('migrate/source: the limits in the walk', () => {
  test('K7: a document of 16,777,217 bytes fails in walkSource, and one of 16,777,216 passes', async () => {
    const over = documentRow(
      'over',
      attachmentOfSize(16_777_217, convertAttachment),
    );
    const within = documentRow(
      'within',
      attachmentOfSize(16_777_216, convertAttachment),
    );
    const visited: WalkedRow[] = [];

    const report = await walkSource({
      source: sourceOf({ documents: [over, within] }),
      messages,
      visit: (row) => {
        visited.push(row);
        return Promise.resolve();
      },
    });

    assert.deepEqual(report.failures, [
      {
        what: 'runtime.attachment/v1',
        key: 'over',
        error: 'The document is 16777217 bytes, over 16777216.',
      },
    ]);
    assert.equal(report.types.get('runtime.attachment/v1'), 1);
    assert.deepEqual(
      visited.map((row) =>
        row.kind === 'document' ? [row.row.id, row.converted.bytes.length] : [],
      ),
      [['within', 16_777_216]],
    );
  });

  test('K7: an entry that is not an envelope of 3,145,729 bytes fails in walkSource', async () => {
    const stream = 'test.raw/1';
    const raw: StoredMessages = {
      ...messages,
      streams: new Map([
        ...messages.streams,
        ['test.raw/', convertAttachment(attachment().value).schema],
      ]),
    };
    const value = attachmentOfSize(3_145_729, (candidate) =>
      convertEntry(raw, stream, candidate),
    );

    const report = await walkSource({
      source: sourceOf({
        streams: [{ stream, lastSequence: 1 }],
        entries: [{ stream, sequence: 1, value, createdAt: at }],
      }),
      messages: raw,
    });

    assert.deepEqual(report.failures, [
      {
        what: stream,
        key: '1',
        error: 'The entry is 3145729 bytes, over 3145728.',
      },
    ]);
    assert.deepEqual(report.cuts, []);
  });

  test('K1: the walk records an entry’s output cut with its key, visits the cut entry, and formatReport prints the cut lines', async () => {
    const visited: WalkedRow[] = [];

    const report = await walkSource({
      source: sourceOf({
        streams: [
          { stream: threadStream, lastSequence: longOutputEntry.sequence },
        ],
        entries: [
          {
            stream: threadStream,
            sequence: longOutputEntry.sequence,
            value: longOutputEntry.value,
            createdAt: at,
          },
        ],
      }),
      messages,
      visit: (row) => {
        visited.push(row);
        return Promise.resolve();
      },
    });

    assert.deepEqual(report.cuts, [
      {
        kind: 'output',
        from: 600_000,
        to: 524_288,
        stream: threadStream,
        sequence: longOutputEntry.sequence,
      },
    ]);

    const entry = visited.find((row) => row.kind === 'entry');

    assert.ok(entry?.kind === 'entry');
    assert.equal(
      (eventOf(entry.converted).record as Json).output,
      `${'o'.repeat(524_288)}${marker(75_712, 600_000)}`,
    );

    const lines = formatReport(report, 'the ending');

    assert.ok(
      lines.includes(
        `cut output ${threadStream} ${longOutputEntry.sequence}: 600000 characters`,
      ),
      lines.join('\n'),
    );
    assert.ok(lines.includes('tool outputs cut: 1'), lines.join('\n'));
    assert.ok(lines.includes('events cut: 0'), lines.join('\n'));
    assert.equal(lines.at(-1), 'the ending');
  });

  test('K7: with failFast the oversized document rejects with RowFailure, whose report holds only that failure', async () => {
    const over = documentRow(
      'over',
      attachmentOfSize(16_777_217, convertAttachment),
    );
    const later = documentRow('later', attachment().value);
    const visited: string[] = [];

    await assert.rejects(
      walkSource({
        source: sourceOf({ documents: [over, later] }),
        messages,
        failFast: true,
        visit: (row) => {
          if (row.kind === 'document') visited.push(row.row.id);
          return Promise.resolve();
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof RowFailure);

        const failure = {
          what: 'runtime.attachment/v1',
          key: 'over',
          error: 'The document is 16777217 bytes, over 16777216.',
        };

        assert.deepEqual(error.failure, failure);
        assert.deepEqual(error.report.failures, [failure]);

        return true;
      },
    );
    assert.deepEqual(visited, [], 'no row after the failure is visited');
  });
});
