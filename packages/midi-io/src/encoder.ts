/**
 * Deterministic Standard MIDI File (SMF 1.0, Format 0 & Format 1) binary encoder.
 *
 * Same-tick deterministic ordering contract (ADR-016):
 *  0. Track Name (0x03) / Copyright (0x02)
 *  1. Time Signature (0x58)
 *  2. Key Signature (0x59)
 *  3. Set Tempo (0x51)
 *  4. Program Change (0xC0)
 *  5. Sustain Pedal OFF (CC64, value < 64)   — piano re-pedaling safety
 *  6. Sustain Pedal ON  (CC64, value >= 64)
 *  7. Other Control Change (0xB0)
 *  8. Pitch Bend (0xE0)
 *  9. Note Off (0x80 or 0x90 vel=0)          — strictly before Note On for same-pitch retrigger
 * 10. Note On (0x90 vel > 0)
 * 11. End of Track (0xFF 0x2F 0x00)          — strictly last
 */

import { encodeMidiText } from './limits.js';
import { MidiIoError, type SmfFormat } from './types.js';
import { MAX_VLQ_VALUE, writeVlqToArray } from './vlq.js';

export type EncodableMidiEvent =
  | { readonly kind: 'track_name'; readonly tick: number; readonly text: string; readonly seq: number }
  | { readonly kind: 'copyright'; readonly tick: number; readonly text: string; readonly seq: number }
  | {
      readonly kind: 'time_signature';
      readonly tick: number;
      readonly numerator: number;
      readonly denominator: number;
      readonly clocksPerMetronomeClick?: number;
      readonly thirtySecondNotesPerQuarter?: number;
      readonly seq: number;
    }
  | {
      readonly kind: 'key_signature';
      readonly tick: number;
      readonly fifths: number;
      readonly mode: 'major' | 'minor';
      readonly seq: number;
    }
  | {
      readonly kind: 'tempo';
      readonly tick: number;
      readonly microsecondsPerQuarter: number;
      readonly seq: number;
    }
  | {
      readonly kind: 'program_change';
      readonly tick: number;
      readonly channel: number;
      readonly program: number;
      readonly seq: number;
    }
  | {
      readonly kind: 'control_change';
      readonly tick: number;
      readonly channel: number;
      readonly controller: number;
      readonly value: number;
      readonly seq: number;
    }
  | {
      readonly kind: 'pitch_bend';
      readonly tick: number;
      readonly channel: number;
      readonly value: number; // -8192..8191
      readonly seq: number;
    }
  | {
      readonly kind: 'note_off';
      readonly tick: number;
      readonly channel: number;
      readonly pitch: number;
      /** When null, encoded as 0x9n pitch 0 so unset release velocity is never fabricated. */
      readonly releaseVelocity: number | null;
      readonly seq: number;
    }
  | {
      readonly kind: 'note_on';
      readonly tick: number;
      readonly channel: number;
      readonly pitch: number;
      readonly velocity: number; // 1..127
      readonly seq: number;
    }
  | { readonly kind: 'end_of_track'; readonly tick: number; readonly seq: number };

export function getEventOrderRank(ev: EncodableMidiEvent): number {
  switch (ev.kind) {
    case 'track_name':
    case 'copyright':
      return 0;
    case 'time_signature':
      return 1;
    case 'key_signature':
      return 2;
    case 'tempo':
      return 3;
    case 'program_change':
      return 4;
    case 'control_change':
      if (ev.controller === 64) {
        return ev.value < 64 ? 5 : 6;
      }
      return 7;
    case 'pitch_bend':
      return 8;
    case 'note_off':
      return 9;
    case 'note_on':
      return 10;
    case 'end_of_track':
      return 11;
  }
}

function getEventChannel(ev: EncodableMidiEvent): number {
  if ('channel' in ev) return ev.channel;
  return -1;
}

function getEventKeyA(ev: EncodableMidiEvent): number {
  switch (ev.kind) {
    case 'note_on':
    case 'note_off':
      return ev.pitch;
    case 'control_change':
      return ev.controller;
    case 'program_change':
      return ev.program;
    case 'track_name':
      return 0;
    case 'copyright':
      return 1;
    default:
      return 0;
  }
}

export function compareEncodableEvents(a: EncodableMidiEvent, b: EncodableMidiEvent): number {
  if (a.tick !== b.tick) return a.tick - b.tick;
  const rankA = getEventOrderRank(a);
  const rankB = getEventOrderRank(b);
  if (rankA !== rankB) return rankA - rankB;
  const chA = getEventChannel(a);
  const chB = getEventChannel(b);
  if (chA !== chB) return chA - chB;
  const keyA = getEventKeyA(a);
  const keyB = getEventKeyA(b);
  if (keyA !== keyB) return keyA - keyB;
  return a.seq - b.seq;
}

function denominatorToPower(denominator: number): number {
  switch (denominator) {
    case 1:
      return 0;
    case 2:
      return 1;
    case 4:
      return 2;
    case 8:
      return 3;
    case 16:
      return 4;
    case 32:
      return 5;
    case 64:
      return 6;
    default:
      throw new MidiIoError(
        'INVALID_MUSIC_IR',
        `Unsupported time signature denominator (${denominator}) for MIDI export.`,
      );
  }
}

function encodeTrackChunk(rawEvents: readonly EncodableMidiEvent[]): {
  readonly bytes: Uint8Array;
  readonly eventCount: number;
} {
  const sorted = [...rawEvents].sort(compareEncodableEvents);

  // Ensure strictly one End of Track at the end of the track
  const filtered: EncodableMidiEvent[] = [];
  let maxTick = 0;
  let explicitEotTick = 0;
  for (const ev of sorted) {
    if (ev.kind === 'end_of_track') {
      if (ev.tick > explicitEotTick) explicitEotTick = ev.tick;
      continue;
    }
    if (ev.tick > maxTick) maxTick = ev.tick;
    filtered.push(ev);
  }
  const eotTick = Math.max(maxTick, explicitEotTick);
  filtered.push({ kind: 'end_of_track', tick: eotTick, seq: Number.MAX_SAFE_INTEGER });

  const out: number[] = [];
  let prevTick = 0;

  for (const ev of filtered) {
    const delta = ev.tick - prevTick;
    if (delta < 0 || delta > MAX_VLQ_VALUE) {
      throw new MidiIoError(
        'TICK_OVERFLOW',
        `Delta time (${delta}) is outside valid SMF VLQ range (0..${MAX_VLQ_VALUE}).`,
      );
    }
    writeVlqToArray(delta, out);
    prevTick = ev.tick;

    switch (ev.kind) {
      case 'track_name': {
        const payload = encodeMidiText(ev.text, 255);
        out.push(0xff, 0x03);
        writeVlqToArray(payload.byteLength, out);
        for (let i = 0; i < payload.byteLength; i += 1) out.push(payload[i] ?? 0);
        break;
      }
      case 'copyright': {
        const payload = encodeMidiText(ev.text, 255);
        out.push(0xff, 0x02);
        writeVlqToArray(payload.byteLength, out);
        for (let i = 0; i < payload.byteLength; i += 1) out.push(payload[i] ?? 0);
        break;
      }
      case 'tempo': {
        const mpqn = Math.min(0xffffff, Math.max(1, Math.round(ev.microsecondsPerQuarter)));
        out.push(0xff, 0x51, 0x03, (mpqn >>> 16) & 0xff, (mpqn >>> 8) & 0xff, mpqn & 0xff);
        break;
      }
      case 'time_signature': {
        const dd = denominatorToPower(ev.denominator);
        const cc = ev.clocksPerMetronomeClick ?? 24;
        const bb = ev.thirtySecondNotesPerQuarter ?? 8;
        out.push(0xff, 0x58, 0x04, ev.numerator & 0xff, dd & 0xff, cc & 0xff, bb & 0xff);
        break;
      }
      case 'key_signature': {
        const sf = ev.fifths < 0 ? (256 + ev.fifths) & 0xff : ev.fifths & 0xff;
        const mi = ev.mode === 'minor' ? 1 : 0;
        out.push(0xff, 0x59, 0x02, sf, mi);
        break;
      }
      case 'program_change': {
        out.push(0xc0 | (ev.channel & 0x0f), ev.program & 0x7f);
        break;
      }
      case 'control_change': {
        out.push(0xb0 | (ev.channel & 0x0f), ev.controller & 0x7f, ev.value & 0x7f);
        break;
      }
      case 'pitch_bend': {
        const raw14 = Math.min(16383, Math.max(0, Math.round(ev.value + 8192)));
        out.push(0xe0 | (ev.channel & 0x0f), raw14 & 0x7f, (raw14 >>> 7) & 0x7f);
        break;
      }
      case 'note_off': {
        if (ev.releaseVelocity === null) {
          // Encode unset release velocity as Note On velocity 0 per MIDI 1.0 spec (no fabricated value).
          out.push(0x90 | (ev.channel & 0x0f), ev.pitch & 0x7f, 0x00);
        } else {
          out.push(0x80 | (ev.channel & 0x0f), ev.pitch & 0x7f, ev.releaseVelocity & 0x7f);
        }
        break;
      }
      case 'note_on': {
        const vel = Math.min(127, Math.max(1, Math.round(ev.velocity)));
        out.push(0x90 | (ev.channel & 0x0f), ev.pitch & 0x7f, vel & 0x7f);
        break;
      }
      case 'end_of_track': {
        out.push(0xff, 0x2f, 0x00);
        break;
      }
    }
  }

  return { bytes: Uint8Array.from(out), eventCount: filtered.length };
}

export function encodeMidi(params: {
  readonly format: SmfFormat;
  readonly ppq: number;
  readonly tracks: readonly (readonly EncodableMidiEvent[])[];
}): { readonly bytes: Uint8Array; readonly eventCount: number } {
  const { format, ppq, tracks } = params;
  if (format !== 0 && format !== 1) {
    throw new MidiIoError('INVALID_EXPORT_OPTIONS', `Unsupported export format (${String(format)}).`);
  }
  if (!Number.isInteger(ppq) || ppq < 1 || ppq > 0x7fff) {
    throw new MidiIoError('INVALID_PPQ', `Export PPQ (${String(ppq)}) must be an integer in 1..32767.`);
  }
  if (tracks.length === 0 || tracks.length > 0xffff) {
    throw new MidiIoError(
      'INVALID_EXPORT_OPTIONS',
      `Export track chunk count (${tracks.length}) must be between 1 and 65535.`,
    );
  }
  if (format === 0 && tracks.length !== 1) {
    throw new MidiIoError(
      'INVALID_EXPORT_OPTIONS',
      `SMF Format 0 requires exactly 1 track chunk, received ${tracks.length}.`,
    );
  }

  const encodedTracks = tracks.map((t) => encodeTrackChunk(t));
  let totalBytes = 14;
  let totalEvents = 0;
  for (const t of encodedTracks) {
    totalBytes += 8 + t.bytes.byteLength;
    totalEvents += t.eventCount;
  }

  const result = new Uint8Array(totalBytes);
  const view = new DataView(result.buffer);

  // MThd header
  result[0] = 0x4d;
  result[1] = 0x54;
  result[2] = 0x68;
  result[3] = 0x64;
  view.setUint32(4, 6, false);
  view.setUint16(8, format, false);
  view.setUint16(10, encodedTracks.length, false);
  view.setUint16(12, ppq, false);

  let offset = 14;
  for (const t of encodedTracks) {
    result[offset] = 0x4d;
    result[offset + 1] = 0x54;
    result[offset + 2] = 0x72;
    result[offset + 3] = 0x6b;
    view.setUint32(offset + 4, t.bytes.byteLength, false);
    result.set(t.bytes, offset + 8);
    offset += 8 + t.bytes.byteLength;
  }

  return { bytes: result, eventCount: totalEvents };
}
