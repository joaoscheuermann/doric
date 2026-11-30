/**
 * The index-key tuple encoding of `storage/v2`, as the kit needs it to read
 * and build the engine's keys (`support.ts`'s index-entry reads, `keyed.ts`'s
 * expected keys). It is a copy of the encode and decode half of the deleted
 * `src/keys.ts` (S85b, Q1). The reference is the engine's
 * `sqlite/storage/src/keys.rs` and its golden file; this file must agree with
 * them byte for byte. It is not part of any package entry.
 */
import { ContractError } from 'bundle/contracts';

import type { IndexScalar } from '../../client/types.js';

// Tag bytes. Their order is the cross-type order of every backend:
// null < false < true < numbers < strings.
const nullTag = 0x01;
const falseTag = 0x02;
const trueTag = 0x03;
const numberTag = 0x04;
const stringTag = 0x05;

/** Greater than every tag byte and every byte an encoded value starts with. */
const top = 0xff;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** Under the `u` flag, `\p{Cs}` matches only surrogates without a partner. */
const loneSurrogate = /\p{Cs}/u;

const invalidValue = (message: string): ContractError =>
  new ContractError('invalid_index_value', message);

const encodeNumber = (value: number, out: number[]): void => {
  if (!Number.isFinite(value)) {
    throw invalidValue(`An indexed number must be finite, not ${value}.`);
  }

  const bytes = new Uint8Array(8);

  // -0 and 0 are the same JSON number, so they get the same key.
  new DataView(bytes.buffer).setFloat64(0, value === 0 ? 0 : value);

  if (((bytes[0] as number) & 0x80) !== 0) {
    // Negative: flip every bit, so a larger magnitude sorts first.
    for (let index = 0; index < 8; index += 1) {
      bytes[index] = ~(bytes[index] as number) & 0xff;
    }
  } else {
    // Positive: flip the sign bit, so every positive sorts after every negative.
    bytes[0] = (bytes[0] as number) | 0x80;
  }

  out.push(numberTag, ...bytes);
};

const encodeString = (value: string, out: number[]): void => {
  if (loneSurrogate.test(value)) {
    throw invalidValue(
      'An indexed string must be well-formed Unicode (it holds a lone surrogate).',
    );
  }

  out.push(stringTag);

  for (const byte of encoder.encode(value)) {
    // 0x00 is escaped so the terminator stays unambiguous and order holds.
    if (byte === 0x00) {
      out.push(0x00, top);
    } else {
      out.push(byte);
    }
  }

  out.push(0x00, 0x01);
};

const encodeScalar = (value: IndexScalar, out: number[]): void => {
  if (value === null) {
    out.push(nullTag);
  } else if (value === false) {
    out.push(falseTag);
  } else if (value === true) {
    out.push(trueTag);
  } else if (typeof value === 'number') {
    encodeNumber(value, out);
  } else if (typeof value === 'string') {
    encodeString(value, out);
  } else {
    throw invalidValue(
      `An indexed value must be a string, number, boolean or null, not ${typeof value}.`,
    );
  }
};

/**
 * Encodes `values` as one tuple key, so that comparing two keys bytewise
 * compares their tuples element by element.
 *
 * - Cross-type order: `null < false < true < numbers < strings`. Numbers
 *   compare numerically; `-0` and `0` encode the same. Strings compare
 *   bytewise in UTF-8.
 * - Bytes: null 0x01; false 0x02; true 0x03; number 0x04 followed by 8
 *   order-preserving IEEE-754 bytes; string 0x05 followed by UTF-8 with 0x00
 *   escaped as 0x00 0xFF and terminated by 0x00 0x01.
 * - A tuple's key is a prefix of the key of every longer tuple that starts
 *   with it. The empty tuple encodes as zero bytes.
 *
 * Returns a new array. `values` is not modified.
 *
 * @throws ContractError `invalid_index_value` when a number is not finite
 *   (NaN, ±Infinity) or a string holds a lone surrogate. Nothing is returned
 *   in that case.
 */
export const encodeTuple = (values: readonly IndexScalar[]): Uint8Array => {
  const out: number[] = [];

  for (const value of values) {
    encodeScalar(value, out);
  }

  return Uint8Array.from(out);
};

const malformedKey = (): ContractError =>
  new ContractError('invalid_input', 'Malformed index key.');

/**
 * The inverse of {@link encodeTuple}: for every `values` it accepts,
 * `decodeTuple(encodeTuple(values))` deep-equals `values`, except that `-0`
 * decodes as `0`. It reads the whole of `key`. Zero bytes decode as `[]`.
 *
 * @throws ContractError `invalid_input` ("Malformed index key.") for any byte
 *   string `encodeTuple` never produces: an unknown tag, a truncated number or
 *   string, a bad 0x00 escape, or string bytes that are not UTF-8. `key` is not
 *   modified.
 */
export const decodeTuple = (key: Uint8Array): IndexScalar[] => {
  const values: IndexScalar[] = [];
  let index = 0;

  while (index < key.length) {
    const tag = key[index] as number;

    index += 1;

    if (tag === nullTag) {
      values.push(null);
    } else if (tag === falseTag) {
      values.push(false);
    } else if (tag === trueTag) {
      values.push(true);
    } else if (tag === numberTag) {
      if (index + 8 > key.length) {
        throw malformedKey();
      }

      const bytes = key.slice(index, index + 8);

      if (((bytes[0] as number) & 0x80) !== 0) {
        bytes[0] = (bytes[0] as number) & 0x7f;
      } else {
        for (let position = 0; position < 8; position += 1) {
          bytes[position] = ~(bytes[position] as number) & 0xff;
        }
      }

      values.push(new DataView(bytes.buffer).getFloat64(0));
      index += 8;
    } else if (tag === stringTag) {
      const text: number[] = [];

      for (;;) {
        if (index >= key.length) {
          throw malformedKey();
        }

        const byte = key[index] as number;

        if (byte !== 0x00) {
          text.push(byte);
          index += 1;
          continue;
        }

        const next = key[index + 1];

        index += 2;

        if (next === 0x01) {
          break;
        }

        if (next !== top) {
          throw malformedKey();
        }

        text.push(0x00);
      }

      try {
        values.push(decoder.decode(Uint8Array.from(text)));
      } catch {
        throw malformedKey();
      }
    } else {
      throw malformedKey();
    }
  }

  return values;
};
