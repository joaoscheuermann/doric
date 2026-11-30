// The chunk codec's own specifier (phase 3, slice S62b, A72, test 8; phase 4,
// S85b): `storage/rpc/chunks` exports `src/rpc/chunks.ts` alone, so
// `runtime/contracts` can use the codec without anything else of `storage`.
// It is the only part of `storage/rpc` left.

import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

import * as chunks from 'storage/rpc/chunks';

describe('S62b: storage/rpc/chunks', () => {
  test('exports the chunk codec alone, without the storage adapters', () => {
    assert.deepEqual(Object.keys(chunks).sort(), [
      'chunkBytes',
      'decodeJson',
      'encodeJson',
      'joinChunks',
      'maxChunkBytes',
    ]);
  });
});
