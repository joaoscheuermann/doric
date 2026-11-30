// What other bundles append to a Thread's log. `events/v1.Append` checks and
// redacts the event, then hands its row to runtime's
// `EventSinkService.Append` (`events/v1` 1.2.0); this handler writes the row
// to `runtime.thread.events/<threadId>` with one commit and folds it into the
// Thread before it answers, so the Thread shows the event when the appender's
// call returns.

import type { JsonValue } from '@bufbuild/protobuf';
import { type CallArg, ContractError } from 'bundle/contracts';
import type { EventSinkServiceAppendRequest } from 'bundle/contracts/gen/doric/events/v1/events_pb.js';
import type { JsonStorage } from 'storage';

import { threadIdOfStream } from '../contracts/storage.js';
import type { ThreadStore } from './store/types.js';

const isObject = (value: JsonValue | undefined): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The `EventSinkService.Append` handler over the runtime's storage and
 * Thread store:
 * - `invalid_input`, and nothing appended, for a stream `threadIdOfStream`
 *   does not accept, or a row whose `event` is not a JSON object;
 * - otherwise one `commit({ append: [{ stream, events: [row] }] }, call)`,
 *   then `threads.catchUp(threadId)`; resolves after the fold. A failure of
 *   either rejects with its error.
 */
export const appendThreadEvent =
  (
    storage: Pick<JsonStorage, 'commit'>,
    threads: Pick<ThreadStore, 'catchUp'>,
  ) =>
  async (
    { stream, row }: EventSinkServiceAppendRequest,
    call?: CallArg,
  ): Promise<void> => {
    const threadId = threadIdOfStream(stream);

    if (threadId === undefined) {
      throw new ContractError(
        'invalid_input',
        `runtime's event sink writes only runtime.thread.events/<threadId>, not ${stream}.`,
        { stream },
      );
    }

    if (row === undefined || !isObject(row.event)) {
      throw new ContractError(
        'invalid_input',
        `The row of ${stream} carries no event object.`,
        { stream },
      );
    }

    await storage.commit({ append: [{ stream, events: [row] }] }, call);
    await threads.catchUp(threadId);
  };
