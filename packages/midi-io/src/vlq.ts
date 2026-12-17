/**
 * Strict Standard MIDI File (SMF 1.0) Variable Length Quantity (VLQ) codec.
 *
 * SMF 1.0 enforces 1..4 bytes per VLQ (unsigned 28-bit range `0 .. 0x0FFFFFFF`).
 * Values exceeding 4 bytes or extending past the chunk boundary are rejected immediately.
 */

import { MidiIoError } from './types.js';

export const MAX_VLQ_VALUE = 0x0fffffff; // 268,435,455

export interface VlqReadResult {
  readonly value: number;
  readonly nextOffset: number;
  readonly byteLength: number;
}

export function readVlq(
  bytes: Uint8Array,
  offset: number,
  endOffset: number,
  maxBytes = 4,
): VlqReadResult {
  const effectiveMax = Math.min(4, Math.max(1, maxBytes));
  let value = 0;
  let pos = offset;
  let count = 0;

  while (count < effectiveMax) {
    if (pos >= endOffset) {
      throw new MidiIoError('INVALID_VLQ', 'Unexpected end of track while reading VLQ.', {
        offset: pos,
      });
    }
    const byte = bytes[pos] ?? 0;
    pos += 1;
    count += 1;
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      return { value, nextOffset: pos, byteLength: count };
    }
  }

  throw new MidiIoError(
    'VLQ_OVERFLOW',
    `Variable Length Quantity exceeds maximum ${effectiveMax} bytes (SMF 1.0 limit is 0x0FFFFFFF).`,
    { offset },
  );
}

export function writeVlqToArray(value: number, target: number[]): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_VLQ_VALUE) {
    throw new MidiIoError(
      'VLQ_OVERFLOW',
      `Cannot encode VLQ value ${String(value)}: must be an integer in 0..${MAX_VLQ_VALUE}.`,
    );
  }
  if (value <= 0x7f) {
    target.push(value);
    return;
  }
  const buf = [value & 0x7f];
  let rem = value >>> 7;
  while (rem > 0) {
    buf.push((rem & 0x7f) | 0x80);
    rem >>>= 7;
  }
  for (let i = buf.length - 1; i >= 0; i -= 1) {
    target.push(buf[i] ?? 0);
  }
}

export function vlqByteLength(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > MAX_VLQ_VALUE) {
    throw new MidiIoError(
      'VLQ_OVERFLOW',
      `Cannot encode VLQ value ${String(value)}: must be an integer in 0..${MAX_VLQ_VALUE}.`,
    );
  }
  if (value <= 0x7f) return 1;
  if (value <= 0x3fff) return 2;
  if (value <= 0x1fffff) return 3;
  return 4;
}
