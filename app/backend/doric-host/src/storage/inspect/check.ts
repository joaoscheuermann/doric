// `storage-inspect.mjs check` (spec "The storage scripts"; plan Q9). The
// engine checks the layout's records (`storage/v2.Check`). This module checks
// only what the platform knows: its marker and the staged bundles.

import { basename } from 'node:path';

import { fromBinary } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';
import { discoverBundles } from 'bundle';
import type {
  CheckCount,
  StorageService,
} from 'bundle/contracts/gen/doric/storage/v2/storage_pb.js';
import {
  LayoutMarkerSchema,
  layoutMarkerKey,
  layoutVersion,
} from 'bundle/platform';

import { hex, readItems } from './render.js';

/** What `check` prints, and whether it exits 1. */
export interface CheckRun {
  /** The stdout lines, each one JSON object, in print order. */
  readonly lines: readonly string[];
  /** True when any line is a violation, the tool's own included. */
  readonly violated: boolean;
}

/** Why the marker is missing, or `undefined` when it is present and of version 1. */
const markerProblem = async (
  storage: Client<typeof StorageService>,
): Promise<string | undefined> => {
  let value: Uint8Array | undefined;

  for await (const read of readItems(storage, {
    scope: {
      case: 'raw',
      value: {
        start: layoutMarkerKey,
        end: Uint8Array.from([...layoutMarkerKey, 0]),
        limit: 1,
      },
    },
  })) {
    value = read.value;
  }

  if (value === undefined) {
    return 'The layout marker doric/("meta", "layout") is absent.';
  }

  let version: number;

  try {
    version = fromBinary(LayoutMarkerSchema, value).version;
  } catch {
    return 'The layout marker does not decode.';
  }

  return version === layoutVersion
    ? undefined
    : `The layout marker has version ${version}; this platform reads version ${layoutVersion}.`;
};

/**
 * Runs `storage.check({})` to its end, then builds the lines in this order:
 * 1. one `{"problem","prefix","key","message"}` per `CheckViolation`, in the
 *    order answered, with `key` in hex;
 * 2. `{"problem":"marker_missing","prefix":"doric","message"}` when
 *    `layoutMarkerKey` is absent (`Inspect` `raw`
 *    `[layoutMarkerKey, layoutMarkerKey ‖ 0x00)`, limit 1), does not decode
 *    as `LayoutMarker`, or has a `version` other than `layoutVersion` (1);
 * 3. `{"problem":"unknown_prefix","prefix","message"}` for each prefix of the
 *    counts, in count order, that is neither `doric` nor the id of a bundle
 *    of `discoverBundles(bundlesPath)` (`read?.manifest.id`, or else the
 *    directory's name);
 * 4. one `{"prefix","keys","documents","entries","blobs"}` per `CheckCount`,
 *    in the order answered.
 * `violated` is true when any line of 1–3 exists.
 *
 * Messages are informative and not matched by tests:
 * - marker_missing: `The layout marker doric/("meta", "layout") is absent.`,
 *   `The layout marker does not decode.`, or `The layout marker has version
 *   <v>; this platform reads version 1.`;
 * - unknown_prefix: `The prefix <prefix>/ belongs to no staged bundle.`
 *
 * It rejects with `check`'s or `inspect`'s error unchanged, and with
 * `discoverBundles`' error. It writes nothing.
 */
export const runCheck = async (
  storage: Client<typeof StorageService>,
  bundlesPath: string,
): Promise<CheckRun> => {
  const problems: string[] = [];
  const counts: CheckCount[] = [];

  for await (const { part } of storage.check({})) {
    if (part.case === 'violation') {
      const { problem, prefix, key, message } = part.value;

      problems.push(
        JSON.stringify({ problem, prefix, key: hex(key), message }),
      );
    } else if (part.case === 'count') {
      counts.push(part.value);
    }
  }

  const marker = await markerProblem(storage);

  if (marker !== undefined) {
    problems.push(
      JSON.stringify({
        problem: 'marker_missing',
        prefix: 'doric',
        message: marker,
      }),
    );
  }

  const staged = new Set(
    (await discoverBundles(bundlesPath)).map(
      (bundle) => bundle.read?.manifest.id ?? basename(bundle.dir),
    ),
  );

  for (const { prefix } of counts) {
    if (prefix !== 'doric' && !staged.has(prefix)) {
      problems.push(
        JSON.stringify({
          problem: 'unknown_prefix',
          prefix,
          message: `The prefix ${prefix}/ belongs to no staged bundle.`,
        }),
      );
    }
  }

  return {
    lines: [
      ...problems,
      ...counts.map(({ prefix, keys, documents, entries, blobs }) =>
        JSON.stringify({ prefix, keys, documents, entries, blobs }),
      ),
    ],
    violated: problems.length > 0,
  };
};
