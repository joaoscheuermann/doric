import type { JsonStorage } from 'storage';

import { type AttachmentStore, createAttachmentStore } from './attachments.js';
import { createDocumentSet } from './documents.js';
import { createProjectStore } from './projects.js';
import { createThreadStore, type ThreadStoreOptions } from './threads.js';
import type { ProjectStore, ThreadStore } from './types.js';

/*
 * The runtime's durable boundary on `storage/v2` (design 57 §3). The host
 * part builds the two stores over one document set, so a write through
 * either store is seen by the other's cache.
 */

export interface RuntimeStores {
  readonly projects: ProjectStore;
  readonly threads: ThreadStore;
  /** The images the Threads attached; deleted with their Thread or Project. */
  readonly attachments: AttachmentStore;
}

export const createRuntimeStores = (
  storage: JsonStorage,
  options: ThreadStoreOptions,
): RuntimeStores => {
  const set = createDocumentSet(storage);
  const attachments = createAttachmentStore(storage);
  return {
    projects: createProjectStore(set, attachments),
    threads: createThreadStore(set, options, attachments),
    attachments,
  };
};

export { foldAll, foldProgress, type ProgressEntry } from './progress.js';
export {
  queuedPrompt,
  queuedPrompts,
  queueSnapshot,
  resumablePrompt,
  storageQueueError,
} from './queue.js';
export { storable } from './records.js';
export type { RewindParticipation, ThreadStoreOptions } from './threads.js';
export type * from './types.js';
export {
  addTotals,
  emptyTotals,
  emptyUsage,
  projectUsage,
  type UsageState,
  usageTotals,
} from './usage.js';
