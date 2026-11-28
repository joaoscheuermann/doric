import type { DescFile, DescMessage } from '@bufbuild/protobuf';
import { type JsonCodec, type JsonCodecs, jsonCodec } from 'storage';

import {
  AttachmentDocumentSchema,
  file_doric_runtime_attachment_v1_attachment,
} from '../../contracts/gen/doric/runtime/attachment/v1/attachment_pb.js';
import {
  file_doric_runtime_history_v1_history,
  HistoryDocumentSchema,
} from '../../contracts/gen/doric/runtime/history/v1/history_pb.js';
import {
  file_doric_runtime_migration_v1_migration,
  MigrationDocumentSchema,
} from '../../contracts/gen/doric/runtime/migration/v1/migration_pb.js';
import {
  file_doric_runtime_project_v1_project,
  ProjectDocumentSchema,
} from '../../contracts/gen/doric/runtime/project/v1/project_pb.js';
import {
  file_doric_runtime_thread_v1_thread,
  ThreadDocumentSchema,
  ThreadEventEnvelopeSchema,
} from '../../contracts/gen/doric/runtime/thread/v1/thread_pb.js';

/*
 * The runtime's stored types and stream over `storage/v2`, as the JSON its
 * stores read and write (spec T4.29). Nothing in `src` imports this module
 * until S84 wires it.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * `codec` with the store's `pending` array in place of the message's
 * `PendingPrompts { prompts }` (Q1): an array is written as `{ prompts }` and
 * read back as the array, `[]` included; `null` and absent pass through.
 */
const withPendingArray = <Desc extends DescMessage>(
  codec: JsonCodec<Desc>,
): JsonCodec<Desc> => ({
  schema: codec.schema,
  toMessage(value, dropped) {
    const wire =
      isRecord(value) && Array.isArray(value.pending)
        ? { ...value, pending: { prompts: value.pending } }
        : value;
    const inner: string[] | undefined = dropped === undefined ? undefined : [];
    const message = codec.toMessage(wire, inner);

    for (const path of inner ?? []) {
      dropped?.push(
        path.startsWith('pending.prompts')
          ? `pending${path.slice('pending.prompts'.length)}`
          : path,
      );
    }

    return message;
  },
  fromMessage(message) {
    const json = codec.fromMessage(message);

    if (isRecord(json) && isRecord(json.pending)) {
      json.pending = json.pending.prompts ?? [];
    }

    return json;
  },
});

/** The files declaring the runtime's storage types and its event stream. */
export const runtimeStorageFiles: readonly DescFile[] = [
  file_doric_runtime_project_v1_project,
  file_doric_runtime_thread_v1_thread,
  file_doric_runtime_history_v1_history,
  file_doric_runtime_migration_v1_migration,
  file_doric_runtime_attachment_v1_attachment,
];

/**
 * The codec of each runtime storage type, by type id, and of the
 * `runtime.thread.events/` stream: `runtime.project/v1` and
 * `runtime.thread/v1` with their nullable fields, the thread's `pending`
 * array adapted to `PendingPrompts`; the others without nullable fields.
 */
export const runtimeCodecs: JsonCodecs = {
  types: {
    'runtime.project/v1': jsonCodec(ProjectDocumentSchema, {
      nullFields: ['color', 'errorCode', 'startedAt', 'finishedAt', 'owner'],
    }),
    'runtime.thread/v1': withPendingArray(
      jsonCodec(ThreadDocumentSchema, {
        nullFields: [
          'parentThreadId',
          'cwdRepo',
          'activePromptId',
          'errorCode',
          'result',
          'lastStarted',
          'usage',
          'pending',
          'startedAt',
          'finishedAt',
        ],
      }),
    ),
    'runtime.history/v1': jsonCodec(HistoryDocumentSchema),
    'runtime.migration/v1': jsonCodec(MigrationDocumentSchema),
    'runtime.attachment/v1': jsonCodec(AttachmentDocumentSchema),
  },
  streams: {
    'runtime.thread.events/': jsonCodec(ThreadEventEnvelopeSchema),
  },
};
