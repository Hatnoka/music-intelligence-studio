/**
 * Strict, bounds-checked Standard MIDI File (SMF 1.0, Format 0 & Format 1) binary parser.
 *
 * Security invariants:
 * - Zero external dependencies; operates strictly on `Uint8Array` + `DataView`.
 * - NEVER allocates buffers based on untrusted declared lengths or track counts.
 * - Rejects Format 2, SMPTE time division, invalid signatures, oversized files/headers/chunks,
 *   VLQ > 4 bytes, invalid running status (including after Meta/SysEx), malformed Meta payloads,
 *   non-7-bit data bytes, integer tick overflows, and excessive event counts.
 * - Unknown non-`MTrk` chunks are skipped safely without copying or executing bytes.
 */

import { decodeAndSanitizeMidiBytes, resolveMidiLimits, sanitizeMidiString } from './limits.js';
import {
  MidiIoError,
  type MidiLimits,
  type SmfEvent,
  type SmfFormat,
  type SmfHeader,
  type SmfParseResult,
  type SmfTrack,
} from './types.js';
import { readVlq } from './vlq.js';

const MTHD_0 = 0x4d; // 'M'
const MTHD_1 = 0x54; // 'T'
const MTHD_2 = 0x68; // 'h'
const MTHD_3 = 0x64; // 'd'

const MTRK_0 = 0x4d; // 'M'
const MTRK_1 = 0x54; // 'T'
const MTRK_2 = 0x72; // 'r'
const MTRK_3 = 0x6b; // 'k'

function isMThd(bytes: Uint8Array, offset: number): boolean {
  return (
    bytes[offset] === MTHD_0 &&
    bytes[offset + 1] === MTHD_1 &&
    bytes[offset + 2] === MTHD_2 &&
    bytes[offset + 3] === MTHD_3
  );
}

function isMTrk(bytes: Uint8Array, offset: number): boolean {
  return (
    bytes[offset] === MTRK_0 &&
    bytes[offset + 1] === MTRK_1 &&
    bytes[offset + 2] === MTRK_2 &&
    bytes[offset + 3] === MTRK_3
  );
}

function readChunkIdLabel(bytes: Uint8Array, offset: number): string {
  let raw = '';
  for (let i = 0; i < 4; i += 1) {
    const b = bytes[offset + i] ?? 0;
    raw += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '?';
  }
  return sanitizeMidiString(raw, 4) || '????';
}

function assertDataByte(bytes: Uint8Array, offset: number, endOffset: number): number {
  if (offset >= endOffset) {
    throw new MidiIoError('UNEXPECTED_EOF', 'Unexpected end of track while reading MIDI data byte.', {
      offset,
    });
  }
  const b = bytes[offset] ?? 0;
  if ((b & 0x80) !== 0) {
    throw new MidiIoError(
      'INVALID_STATUS_BYTE',
      `Expected 7-bit MIDI data byte (0x00..0x7F) but found 0x${b.toString(16).toUpperCase().padStart(2, '0')}.`,
      { offset },
    );
  }
  return b;
}

export function parseMidiHeader(
  bytes: Uint8Array,
  limitsOverrides?: Partial<MidiLimits>,
): SmfHeader {
  if (!(bytes instanceof Uint8Array)) {
    throw new MidiIoError('INVALID_MIDI_HEADER', 'MIDI input must be a Uint8Array.');
  }
  const limits = resolveMidiLimits(limitsOverrides);
  const len = bytes.byteLength;

  if (len === 0) {
    throw new MidiIoError('EMPTY_FILE', 'MIDI file is empty.', { offset: 0 });
  }
  if (len > limits.maxFileBytes) {
    throw new MidiIoError(
      'FILE_TOO_LARGE',
      `MIDI file size (${len} bytes) exceeds maximum allowed limit (${limits.maxFileBytes} bytes).`,
      { offset: 0 },
    );
  }
  if (len >= 4 && !isMThd(bytes, 0)) {
    throw new MidiIoError(
      'INVALID_MIDI_SIGNATURE',
      'Invalid MIDI file signature: expected SMF header chunk "MThd".',
      { offset: 0 },
    );
  }
  if (len < 14) {
    throw new MidiIoError(
      'TRUNCATED_HEADER',
      `Truncated MIDI header: expected at least 14 bytes, received ${len} bytes.`,
      { offset: len },
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLength = view.getUint32(4, false);
  if (headerLength < 6) {
    throw new MidiIoError(
      'INVALID_MIDI_HEADER',
      `Invalid MThd header length (${headerLength}): must be at least 6 bytes.`,
      { offset: 4 },
    );
  }
  if (headerLength > limits.maxHeaderLength) {
    throw new MidiIoError(
      'INVALID_MIDI_HEADER',
      `MThd header length (${headerLength}) exceeds maximum allowed (${limits.maxHeaderLength} bytes).`,
      { offset: 4 },
    );
  }
  if (headerLength > len - 8) {
    throw new MidiIoError(
      'TRUNCATED_HEADER',
      `Truncated MThd header: declared ${headerLength} bytes, only ${len - 8} bytes remain.`,
      { offset: 4 },
    );
  }

  const rawFormat = view.getUint16(8, false);
  if (rawFormat === 2) {
    throw new MidiIoError(
      'UNSUPPORTED_MIDI_FORMAT',
      'Standard MIDI File Format 2 (independent multi-pattern sequences) is not supported. Convert to SMF Format 0 or Format 1.',
      { offset: 8 },
    );
  }
  if (rawFormat !== 0 && rawFormat !== 1) {
    throw new MidiIoError(
      'INVALID_MIDI_HEADER',
      `Unknown MIDI file format (${rawFormat}): only SMF Format 0 and Format 1 are supported.`,
      { offset: 8 },
    );
  }
  const format: SmfFormat = rawFormat;

  const declaredTrackCount = view.getUint16(10, false);
  if (declaredTrackCount === 0) {
    throw new MidiIoError(
      'INVALID_MIDI_HEADER',
      'Invalid MIDI header: declared track count must be at least 1.',
      { offset: 10 },
    );
  }
  if (format === 0 && declaredTrackCount !== 1) {
    throw new MidiIoError(
      'INVALID_MIDI_HEADER',
      `Invalid SMF Format 0 header: expected exactly 1 track, found ${declaredTrackCount}.`,
      { offset: 10 },
    );
  }
  if (declaredTrackCount > limits.maxTracks) {
    throw new MidiIoError(
      'TOO_MANY_TRACKS',
      `MIDI track count (${declaredTrackCount}) exceeds maximum allowed limit (${limits.maxTracks}).`,
      { offset: 10 },
    );
  }

  const division = view.getUint16(12, false);
  if ((division & 0x8000) !== 0) {
    throw new MidiIoError(
      'UNSUPPORTED_SMPTE_TIMING',
      'SMPTE timecode division is not supported. Please export the MIDI file using metrical PPQ (ticks per quarter note) timing.',
      { offset: 12 },
    );
  }
  if (division === 0) {
    throw new MidiIoError(
      'INVALID_PPQ',
      'Invalid MIDI header: ticks per quarter note (PPQ) must be greater than 0.',
      { offset: 12 },
    );
  }

  return {
    format,
    declaredTrackCount,
    ticksPerQuarterNote: division,
    headerLength,
  };
}

export function parseMidi(
  bytes: Uint8Array,
  limitsOverrides?: Partial<MidiLimits>,
): SmfParseResult {
  const limits = resolveMidiLimits(limitsOverrides);
  const header = parseMidiHeader(bytes, limits);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const totalLen = bytes.byteLength;

  let offset = 8 + header.headerLength;
  const extraHeaderBytes = header.headerLength - 6;
  const tracks: SmfTrack[] = [];
  const unknownChunkIds: string[] = [];
  let unknownChunkCount = 0;
  let chunkCount = 0;
  let totalEvents = 0;

  while (offset < totalLen && tracks.length < header.declaredTrackCount) {
    chunkCount += 1;
    if (chunkCount > limits.maxChunks) {
      throw new MidiIoError(
        'TOO_MANY_CHUNKS',
        `MIDI file contains more than ${limits.maxChunks} chunks.`,
        { offset },
      );
    }
    if (totalLen - offset < 8) {
      throw new MidiIoError(
        'TRUNCATED_CHUNK',
        `Truncated chunk header at byte ${offset}: expected 8 bytes, only ${totalLen - offset} remain.`,
        { offset },
      );
    }

    const isTrackChunk = isMTrk(bytes, offset);
    const chunkId = isTrackChunk ? 'MTrk' : readChunkIdLabel(bytes, offset);
    const chunkLength = view.getUint32(offset + 4, false);
    const bodyStart = offset + 8;

    // Subtraction avoids uint32/int32 overflow on crafted 0xFFFFFFFF chunk lengths
    if (chunkLength > totalLen - bodyStart) {
      throw new MidiIoError(
        'INVALID_CHUNK_SIZE',
        `Chunk "${chunkId}" at byte ${offset} declares length ${chunkLength}, exceeding remaining ${totalLen - bodyStart} bytes.`,
        { offset: offset + 4 },
      );
    }

    const bodyEnd = bodyStart + chunkLength;

    if (!isTrackChunk) {
      unknownChunkCount += 1;
      if (unknownChunkIds.length < 32 && !unknownChunkIds.includes(chunkId)) {
        unknownChunkIds.push(chunkId);
      }
      offset = bodyEnd;
      continue;
    }

    const events: SmfEvent[] = [];
    let pos = bodyStart;
    let absTick = 0;
    let runningStatus = 0;
    let trackEventCount = 0;
    let hasExplicitEndOfTrack = false;

    while (pos < bodyEnd) {
      const delta = readVlq(bytes, pos, bodyEnd, limits.maxVlqBytes);
      pos = delta.nextOffset;

      if (delta.value > limits.maxTick - absTick) {
        throw new MidiIoError(
          'TICK_OVERFLOW',
          `Cumulative MIDI tick exceeds configured maximum (${limits.maxTick}) at byte ${pos}.`,
          { offset: pos },
        );
      }
      absTick += delta.value;

      trackEventCount += 1;
      totalEvents += 1;
      if (trackEventCount > limits.maxEventsPerTrack) {
        throw new MidiIoError(
          'TOO_MANY_EVENTS',
          `Track ${tracks.length} exceeds maximum allowed event count (${limits.maxEventsPerTrack}).`,
          { offset: pos },
        );
      }
      if (totalEvents > limits.maxEventsTotal) {
        throw new MidiIoError(
          'TOO_MANY_EVENTS',
          `MIDI file exceeds maximum allowed total event count (${limits.maxEventsTotal}).`,
          { offset: pos },
        );
      }

      if (pos >= bodyEnd) {
        throw new MidiIoError(
          'UNEXPECTED_EOF',
          `Unexpected end of track ${tracks.length} after delta time.`,
          { offset: pos },
        );
      }

      const rawByte = bytes[pos] ?? 0;
      let status: number;
      if (rawByte < 0x80) {
        if (runningStatus < 0x80 || runningStatus >= 0xf0) {
          throw new MidiIoError(
            'INVALID_RUNNING_STATUS',
            `Invalid running status in track ${tracks.length} at byte ${pos}: data byte 0x${rawByte.toString(16).toUpperCase().padStart(2, '0')} without an active channel status.`,
            { offset: pos },
          );
        }
        status = runningStatus;
      } else {
        status = rawByte;
        pos += 1;
        if (status >= 0x80 && status < 0xf0) {
          runningStatus = status;
        } else {
          // Per SMF 1.0 specification, Meta (0xFF) and SysEx (0xF0/0xF7) cancel running status.
          runningStatus = 0;
        }
      }

      const msgType = status & 0xf0;
      const channel = status & 0x0f;

      if (msgType === 0x80) {
        const pitch = assertDataByte(bytes, pos, bodyEnd);
        const releaseVelocity = assertDataByte(bytes, pos + 1, bodyEnd);
        pos += 2;
        events.push({
          kind: 'note_off',
          tick: absTick,
          channel,
          pitch,
          releaseVelocity,
          viaZeroVelocityNoteOn: false,
        });
      } else if (msgType === 0x90) {
        const pitch = assertDataByte(bytes, pos, bodyEnd);
        const velocity = assertDataByte(bytes, pos + 1, bodyEnd);
        pos += 2;
        if (velocity === 0) {
          // Per MIDI 1.0 specification, Note On with velocity 0 is equivalent to Note Off.
          events.push({
            kind: 'note_off',
            tick: absTick,
            channel,
            pitch,
            releaseVelocity: null,
            viaZeroVelocityNoteOn: true,
          });
        } else {
          events.push({
            kind: 'note_on',
            tick: absTick,
            channel,
            pitch,
            velocity,
          });
        }
      } else if (msgType === 0xa0) {
        const pitch = assertDataByte(bytes, pos, bodyEnd);
        const pressure = assertDataByte(bytes, pos + 1, bodyEnd);
        pos += 2;
        events.push({ kind: 'poly_aftertouch', tick: absTick, channel, pitch, pressure });
      } else if (msgType === 0xb0) {
        const controller = assertDataByte(bytes, pos, bodyEnd);
        const value = assertDataByte(bytes, pos + 1, bodyEnd);
        pos += 2;
        events.push({ kind: 'control_change', tick: absTick, channel, controller, value });
      } else if (msgType === 0xc0) {
        const program = assertDataByte(bytes, pos, bodyEnd);
        pos += 1;
        events.push({ kind: 'program_change', tick: absTick, channel, program });
      } else if (msgType === 0xd0) {
        const pressure = assertDataByte(bytes, pos, bodyEnd);
        pos += 1;
        events.push({ kind: 'channel_pressure', tick: absTick, channel, pressure });
      } else if (msgType === 0xe0) {
        const lsb = assertDataByte(bytes, pos, bodyEnd);
        const msb = assertDataByte(bytes, pos + 1, bodyEnd);
        pos += 2;
        const signed = (lsb | (msb << 7)) - 8192;
        events.push({ kind: 'pitch_bend', tick: absTick, channel, value: signed });
      } else if (status === 0xf0 || status === 0xf7) {
        const sysexLen = readVlq(bytes, pos, bodyEnd, limits.maxVlqBytes);
        pos = sysexLen.nextOffset;
        if (sysexLen.value > limits.maxSysexBytes) {
          throw new MidiIoError(
            'SYSEX_TOO_LARGE',
            `SysEx event payload (${sysexLen.value} bytes) exceeds maximum allowed (${limits.maxSysexBytes} bytes).`,
            { offset: pos },
          );
        }
        if (sysexLen.value > bodyEnd - pos) {
          throw new MidiIoError(
            'UNEXPECTED_EOF',
            `Truncated SysEx payload: declared ${sysexLen.value} bytes, only ${bodyEnd - pos} remain.`,
            { offset: pos },
          );
        }
        pos += sysexLen.value;
        events.push({ kind: 'sysex', tick: absTick, status, byteLength: sysexLen.value });
      } else if (status === 0xff) {
        if (pos >= bodyEnd) {
          throw new MidiIoError(
            'MALFORMED_META_EVENT',
            `Unexpected end of track ${tracks.length} reading meta event type.`,
            { offset: pos },
          );
        }
        const metaType = bytes[pos] ?? 0;
        pos += 1;
        const metaLen = readVlq(bytes, pos, bodyEnd, limits.maxVlqBytes);
        pos = metaLen.nextOffset;
        if (metaLen.value > limits.maxMetaEventBytes) {
          throw new MidiIoError(
            'META_EVENT_TOO_LARGE',
            `Meta event 0x${metaType.toString(16).toUpperCase().padStart(2, '0')} length (${metaLen.value} bytes) exceeds maximum (${limits.maxMetaEventBytes} bytes).`,
            { offset: pos },
          );
        }
        if (metaLen.value > bodyEnd - pos) {
          throw new MidiIoError(
            'MALFORMED_META_EVENT',
            `Truncated meta event 0x${metaType.toString(16).toUpperCase().padStart(2, '0')}: declared ${metaLen.value} bytes, only ${bodyEnd - pos} remain.`,
            { offset: pos },
          );
        }
        const payloadStart = pos;
        const payload = bytes.subarray(payloadStart, payloadStart + metaLen.value);
        pos += metaLen.value;

        if (metaType === 0x2f) {
          if (metaLen.value !== 0) {
            throw new MidiIoError(
              'MALFORMED_META_EVENT',
              `End of Track meta event (0x2F) must have length 0, found ${metaLen.value}.`,
              { offset: payloadStart },
            );
          }
          events.push({ kind: 'meta_end_of_track', tick: absTick });
          hasExplicitEndOfTrack = true;
          break;
        } else if (metaType === 0x51) {
          if (metaLen.value !== 3) {
            throw new MidiIoError(
              'MALFORMED_META_EVENT',
              `Set Tempo meta event (0x51) must have length 3, found ${metaLen.value}.`,
              { offset: payloadStart },
            );
          }
          const mpqn = ((payload[0] ?? 0) << 16) | ((payload[1] ?? 0) << 8) | (payload[2] ?? 0);
          if (mpqn === 0) {
            throw new MidiIoError(
              'MALFORMED_META_EVENT',
              'Set Tempo meta event (0x51) has invalid value 0 microseconds/quarter.',
              { offset: payloadStart },
            );
          }
          events.push({ kind: 'meta_tempo', tick: absTick, microsecondsPerQuarter: mpqn });
        } else if (metaType === 0x58) {
          if (metaLen.value !== 4) {
            throw new MidiIoError(
              'MALFORMED_META_EVENT',
              `Time Signature meta event (0x58) must have length 4, found ${metaLen.value}.`,
              { offset: payloadStart },
            );
          }
          const numerator = payload[0] ?? 0;
          const denominatorPower = payload[1] ?? 0;
          const clocksPerMetronomeClick = payload[2] ?? 0;
          const thirtySecondNotesPerQuarter = payload[3] ?? 0;
          if (numerator === 0 || denominatorPower > 15) {
            throw new MidiIoError(
              'MALFORMED_META_EVENT',
              `Invalid Time Signature meta event (0x58): numerator=${numerator}, dd=${denominatorPower}.`,
              { offset: payloadStart },
            );
          }
          events.push({
            kind: 'meta_time_signature',
            tick: absTick,
            numerator,
            denominator: 1 << denominatorPower,
            denominatorPower,
            clocksPerMetronomeClick,
            thirtySecondNotesPerQuarter,
          });
        } else if (metaType === 0x59) {
          if (metaLen.value !== 2) {
            throw new MidiIoError(
              'MALFORMED_META_EVENT',
              `Key Signature meta event (0x59) must have length 2, found ${metaLen.value}.`,
              { offset: payloadStart },
            );
          }
          const rawSf = payload[0] ?? 0;
          const fifths = rawSf > 127 ? rawSf - 256 : rawSf;
          const mi = payload[1] ?? 0;
          if (fifths < -7 || fifths > 7 || (mi !== 0 && mi !== 1)) {
            throw new MidiIoError(
              'MALFORMED_META_EVENT',
              `Invalid Key Signature meta event (0x59): fifths=${fifths}, mode=${mi}.`,
              { offset: payloadStart },
            );
          }
          events.push({
            kind: 'meta_key_signature',
            tick: absTick,
            fifths,
            mode: mi === 0 ? 'major' : 'minor',
          });
        } else if (metaType === 0x03) {
          events.push({
            kind: 'meta_track_name',
            tick: absTick,
            text: decodeAndSanitizeMidiBytes(payload, limits.maxTextLength),
          });
        } else if (metaType === 0x02) {
          events.push({
            kind: 'meta_copyright',
            tick: absTick,
            text: decodeAndSanitizeMidiBytes(payload, limits.maxTextLength),
          });
        } else {
          events.push({
            kind: 'meta_unsupported',
            tick: absTick,
            metaType,
            byteLength: metaLen.value,
          });
        }
      } else {
        throw new MidiIoError(
          'INVALID_STATUS_BYTE',
          `Unsupported or invalid MIDI status byte 0x${status.toString(16).toUpperCase().padStart(2, '0')} in SMF track ${tracks.length}.`,
          { offset: pos - 1 },
        );
      }
    }

    tracks.push({
      index: tracks.length,
      byteLength: chunkLength,
      endTick: absTick,
      hasExplicitEndOfTrack,
      events,
    });

    offset = bodyEnd;
  }

  if (tracks.length < header.declaredTrackCount) {
    throw new MidiIoError(
      'TRACK_COUNT_MISMATCH',
      `Header declared ${header.declaredTrackCount} track(s), but only ${tracks.length} valid MTrk chunk(s) were found.`,
      { offset },
    );
  }

  return {
    header,
    tracks,
    totalEvents,
    unknownChunkCount,
    unknownChunkIds,
    trailingBytes: totalLen - offset,
    extraHeaderBytes,
    byteLength: totalLen,
  };
}
