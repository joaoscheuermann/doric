// What the adapters of `storage/rpc` share: the `call` a served backend gets,
// and a client call that rejects with the `ContractError` it failed with
// (`clientFailure` of `client/call.ts`).

import type { HandlerContext } from '@connectrpc/connect';
import { type CallOptions, callOf, deadlineOf } from 'bundle/contracts';

import { clientFailure } from '../client/call.js';

/** The `call` a served backend gets: the handler call's signal and deadline. */
export const backendCallOf = (context: HandlerContext): CallOptions => {
  const call = callOf(context);
  const deadline = deadlineOf(call);

  return deadline > 0
    ? { signal: call.signal, deadline }
    : { signal: call.signal };
};

/** Runs a client call, rejecting with the `ContractError` it failed with. */
export const calling = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    throw clientFailure(error);
  }
};
