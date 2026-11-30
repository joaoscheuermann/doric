/**
 * The entry `storage`: the `storage/v2` client a bundle opens in its
 * activation (`openStorage`, `Storage` and its types); its JSON edge, the
 * `JsonStorage` stores use (`jsonStorage`, `jsonCodec` and the JSON types);
 * `storage.kv/v1`'s `Kv`; and stream IDs (`parseStreamId`, `StreamId`,
 * `streamIdPattern`).
 */
export { openStorage } from './client/index.js';
export {
  type JsonCodec,
  type JsonCodecs,
  type JsonCommitBatch,
  type JsonStorage,
  type JsonStoragePage,
  type JsonStoredDocument,
  type JsonStreamEntry,
  type JsonStreamPage,
  jsonCodec,
  jsonStorage,
} from './client/json.js';
export type {
  CommitBatch,
  CommitResult,
  DocumentKey,
  DocumentPut,
  ExpectedRevision,
  Storage,
  StorageChange,
  StorageHealth,
  StoragePage,
  StorageQuery,
  StorageWatch,
  StoredDocument,
  StreamAppend,
  StreamEntry,
  StreamPage,
  StreamRead,
  TruncationMark,
} from './client/types.js';
export { type Kv, kvClient, kvLimits } from './kv.js';
export { parseStreamId, type StreamId, streamIdPattern } from './streams.js';
