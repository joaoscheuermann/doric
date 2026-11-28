import type { DescFile, DescMessage } from '@bufbuild/protobuf';
import { type JsonCodec, type JsonCodecs, jsonCodec } from 'storage';

import {
  file_doric_mcp_server_v1_server,
  ServerDocumentSchema,
} from '../contracts/gen/doric/mcp/server/v1/server_pb.js';

/*
 * `mcp`'s stored type over `storage/v2`, as the JSON its store reads and
 * writes (spec T4.29). Nothing in `src` imports this module until S84 wires
 * it.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * `codec` with an http transport's empty `scopes` read back as absent: the
 * store never writes `[]` (its schema asks for at least one scope), so the
 * `[]` a repeated field reads back means none was written. Writing passes
 * through.
 */
const withoutEmptyScopes = <Desc extends DescMessage>(
  codec: JsonCodec<Desc>,
): JsonCodec<Desc> => ({
  schema: codec.schema,
  toMessage: (value, dropped) => codec.toMessage(value, dropped),
  fromMessage(message) {
    const json = codec.fromMessage(message);
    const transport = isRecord(json) ? json.transport : undefined;

    if (
      isRecord(transport) &&
      transport.kind === 'http' &&
      Array.isArray(transport.scopes) &&
      transport.scopes.length === 0
    ) {
      delete transport.scopes;
    }

    return json;
  },
});

/** The file declaring `mcp`'s storage type, `mcp.server/v1`. */
export const mcpStorageFiles: readonly DescFile[] = [
  file_doric_mcp_server_v1_server,
];

/**
 * The codec of `mcp.server/v1`, by type id: `ServerDocument` with an http
 * transport's empty `scopes` read back as absent. `mcp` stores no stream.
 */
export const mcpCodecs: JsonCodecs = {
  types: {
    'mcp.server/v1': withoutEmptyScopes(jsonCodec(ServerDocumentSchema)),
  },
  streams: {},
};
