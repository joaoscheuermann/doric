// `storage/v1` over a `storage/v2` `Storage` (`../json.ts`), each value
// converted by its type's or stream prefix's codec.

import { ContractError } from 'bundle/contracts';

import type { JsonCodec, JsonCodecs, JsonStorage } from '../json.js';
import type { Storage } from '../types.js';

/**
 * `storage/v1` over `storage`: get/query/read convert each value; commit
 * converts each `put.value` and appended event, expect/delete/truncate/
 * dropStreams pass; query `nextCursor` → `cursor`, left out when `null`;
 * `putBlob` base64 → bytes; `getBlob` chunks → base64 or `undefined`;
 * `health` and `deleteBlob` pass; a type or stream prefix with no codec is
 * `invalid_input` before any call.
 */
export const jsonStorage = (
  storage: Storage,
  codecs: JsonCodecs,
): JsonStorage => {
  const typeCodec = (type: string): JsonCodec => {
    const codec = Object.hasOwn(codecs.types, type)
      ? codecs.types[type]
      : undefined;

    if (codec === undefined) {
      throw new ContractError(
        'invalid_input',
        `No JSON codec maps the storage type ${type}.`,
        { type },
      );
    }

    return codec;
  };
  const streamCodec = (stream: string): JsonCodec => {
    const prefix = stream.slice(0, stream.indexOf('/') + 1);
    const codec =
      prefix !== '' && Object.hasOwn(codecs.streams, prefix)
        ? codecs.streams[prefix]
        : undefined;

    if (codec === undefined) {
      throw new ContractError(
        'invalid_input',
        `No JSON codec maps the stream ${stream}.`,
        { stream },
      );
    }

    return codec;
  };

  return {
    async get(key, call) {
      const codec = typeCodec(key.type);
      const document = await storage.get(key, call);

      return document === undefined
        ? undefined
        : {
            type: document.type,
            id: document.id,
            revision: document.revision,
            value: codec.fromMessage(document.value),
          };
    },
    async query(query, call) {
      const codec = typeCodec(query.type);
      const page = await storage.query(query, call);
      const items = page.items.map((document) => ({
        type: document.type,
        id: document.id,
        revision: document.revision,
        value: codec.fromMessage(document.value),
      }));

      return page.nextCursor === null
        ? { items }
        : { items, cursor: page.nextCursor };
    },
    async read(request, call) {
      const codec = streamCodec(request.stream);
      const page = await storage.read(request, call);

      return {
        entries: page.entries.map((entry) => ({
          sequence: entry.sequence,
          value: codec.fromMessage(entry.value),
          createdAt: entry.createdAt,
        })),
        lastSequence: page.lastSequence,
        truncations: page.truncations.map((mark) => ({ ...mark })),
      };
    },
    async commit(batch, call) {
      const put = batch.put?.map((item) => ({
        type: item.type,
        id: item.id,
        value: typeCodec(item.type).toMessage(item.value),
      }));
      const append = batch.append?.map((item) => {
        const codec = streamCodec(item.stream);

        return {
          ...item,
          events: item.events.map((event) => codec.toMessage(event)),
        };
      });
      const { position } = await storage.commit(
        { ...batch, put, append },
        call,
      );

      return { position };
    },
    health: (call) => storage.health(call),
    async putBlob(bytes, call) {
      const { hash } = await storage.putBlob(
        Buffer.from(bytes, 'base64'),
        call,
      );

      return { hash };
    },
    async getBlob(hash, call) {
      const chunks = await storage.getBlob(hash, call);

      if (chunks === undefined) {
        return undefined;
      }

      const parts: Uint8Array[] = [];

      for await (const chunk of chunks) {
        parts.push(chunk);
      }

      return Buffer.concat(parts).toString('base64');
    },
    async deleteBlob(hash, call) {
      await storage.deleteBlob(hash, call);
    },
  };
};
