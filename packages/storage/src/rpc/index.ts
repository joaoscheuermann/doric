/**
 * `storage/rpc`: the data-only storage contracts of phases 0 to 3 over the
 * router (spec `docs/designs/grpc-processes.md`, section 17, "Storage until
 * phase 4"): the chunked JSON codec, and a server and a client adapter for
 * `storage.backend/v1` and `secrets.backend/v1`, which `postgres` serves.
 * Its adapters go with those contracts; the chunked codec stays as
 * `storage/rpc/chunks`.
 */

export { serveStorageBackend, storageBackendClient } from './backend.js';
export {
  type ChunkFailure,
  chunkBytes,
  decodeJson,
  encodeJson,
  joinChunks,
  maxChunkBytes,
} from './chunks.js';
export { secretsBackendClient, serveSecretsBackend } from './secrets.js';
