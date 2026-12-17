import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MidiIoError,
  importMidiToMusicIr,
  parseMidi,
  validateMidiFileMetadata,
  type MidiErrorCode,
} from '../src/index.js';
import {
  TEST_CONTEXT,
  ascii,
  buildChunk,
  buildHeader,
  buildSmf,
  eot,
  metaEvent,
  noteOffVel0,
  noteOn,
  u32be,
} from './fixtures.js';

function expectMidiError(fn: () => unknown, expectedCode: MidiErrorCode, label?: string): void {
  assert.throws(
    fn,
    (err: unknown) => {
      if (!(err instanceof MidiIoError)) return false;
      return err.code === expectedCode;
    },
    `Expected MidiIoError(${expectedCode})${label ? ` for ${label}` : ''}`,
  );
}

describe('@mis/midi-io — Security & Malformed Input Tests', () => {
  it('rejects empty files and bad magic signatures', () => {
    expectMidiError(() => parseMidi(new Uint8Array(0)), 'EMPTY_FILE');
    expectMidiError(() => parseMidi(Uint8Array.from(ascii('RIFF0000WAVEfmt '))), 'INVALID_MIDI_SIGNATURE');
    expectMidiError(() => parseMidi(Uint8Array.from([0x00, 0x01, 0x02, 0x03, 0x04])), 'INVALID_MIDI_SIGNATURE');
  });

  it('rejects truncated headers and invalid header lengths', () => {
    expectMidiError(() => parseMidi(Uint8Array.from(ascii('MThd'))), 'TRUNCATED_HEADER');
    expectMidiError(() => parseMidi(Uint8Array.from([...ascii('MThd'), 0, 0, 0, 6, 0, 1])), 'TRUNCATED_HEADER');
    // Declared header length 100, only 6 bytes present
    expectMidiError(
      () => parseMidi(Uint8Array.from([...ascii('MThd'), ...u32be(100), 0, 1, 0, 1, 1, 0xe0])),
      'TRUNCATED_HEADER',
    );
    // Header length < 6
    expectMidiError(
      () => parseMidi(Uint8Array.from([...ascii('MThd'), ...u32be(4), 0, 1, 0, 1, 1, 0xe0])),
      'INVALID_MIDI_HEADER',
    );
    // Header length > maxHeaderLength
    expectMidiError(
      () => parseMidi(Uint8Array.from([...ascii('MThd'), ...u32be(0xffffffff), 0, 1, 0, 1, 1, 0xe0])),
      'INVALID_MIDI_HEADER',
    );
  });

  it('rejects unsupported Format 2, unknown formats, 0-track headers, and Format 0 with >1 track', () => {
    expectMidiError(() => parseMidi(buildSmf(2, 480, [[...eot(0)]])), 'UNSUPPORTED_MIDI_FORMAT');
    expectMidiError(() => parseMidi(buildSmf(3, 480, [[...eot(0)]])), 'INVALID_MIDI_HEADER');
    expectMidiError(() => parseMidi(Uint8Array.from(buildHeader(1, 0, 480))), 'INVALID_MIDI_HEADER');
    expectMidiError(() => parseMidi(Uint8Array.from(buildHeader(0, 2, 480))), 'INVALID_MIDI_HEADER');
  });

  it('rejects SMPTE time division and zero PPQ', () => {
    expectMidiError(() => parseMidi(buildSmf(1, 0xe728, [[...eot(0)]])), 'UNSUPPORTED_SMPTE_TIMING');
    expectMidiError(() => parseMidi(buildSmf(1, 0x8001, [[...eot(0)]])), 'UNSUPPORTED_SMPTE_TIMING');
    expectMidiError(() => parseMidi(buildSmf(1, 0, [[...eot(0)]])), 'INVALID_PPQ');
  });

  it('rejects invalid / overflow VLQ (>4 bytes and truncated)', () => {
    // 5-byte VLQ
    expectMidiError(
      () => parseMidi(buildSmf(0, 480, [[0x81, 0x81, 0x81, 0x81, 0x00, 0xff, 0x2f, 0x00]])),
      'VLQ_OVERFLOW',
    );
    // Truncated VLQ at end of track
    expectMidiError(() => parseMidi(buildSmf(0, 480, [[0x81, 0x82]])), 'INVALID_VLQ');
  });

  it('rejects crafted oversized chunk sizes (including 0xFFFFFFFF) without allocating memory', () => {
    const crafted = Uint8Array.from([...buildHeader(0, 1, 480), ...ascii('MTrk'), ...u32be(0xffffffff), 0, 0]);
    expectMidiError(() => parseMidi(crafted), 'INVALID_CHUNK_SIZE');

    const truncatedChunk = Uint8Array.from([...buildHeader(0, 1, 480), ...ascii('MTrk'), 0, 0]);
    expectMidiError(() => parseMidi(truncatedChunk), 'TRUNCATED_CHUNK');

    const missingTrack = Uint8Array.from([...buildHeader(1, 2, 480), ...buildChunk('MTrk', eot(0))]);
    expectMidiError(() => parseMidi(missingTrack), 'TRACK_COUNT_MISMATCH');
  });

  it('safely skips unknown chunks without allocating and blocks junk-chunk flood', () => {
    const withUnknown = Uint8Array.from([
      ...buildHeader(0, 1, 480),
      ...buildChunk('JUNK', [1, 2, 3, 4]),
      ...buildChunk('MTrk', eot(0)),
    ]);
    const res = importMidiToMusicIr(withUnknown, TEST_CONTEXT);
    assert.ok(res.fidelity.entries.some((e) => e.category === 'unsupported' && e.eventType === 'unknown_chunks'));

    const flood: number[] = [...buildHeader(0, 1, 480)];
    for (let i = 0; i < 300; i += 1) flood.push(...buildChunk('JUNK', []));
    flood.push(...buildChunk('MTrk', eot(0)));
    expectMidiError(() => parseMidi(Uint8Array.from(flood)), 'TOO_MANY_CHUNKS');
  });

  it('rejects oversized track count and excessive event count', () => {
    const manyTracks = Uint8Array.from(buildHeader(1, 500, 480));
    expectMidiError(() => parseMidi(manyTracks), 'TOO_MANY_TRACKS');

    // Exceeds custom maxEventsPerTrack=5
    const body: number[] = [];
    for (let i = 0; i < 6; i += 1) body.push(...noteOn(0, 0, 60, 80));
    body.push(...eot(0));
    expectMidiError(() => parseMidi(buildSmf(0, 480, [body]), { maxEventsPerTrack: 5 }), 'TOO_MANY_EVENTS');
  });

  it('rejects invalid running status (initial, after Meta, after SysEx) and invalid status/data bytes', () => {
    // Data byte with no prior channel status
    expectMidiError(() => parseMidi(buildSmf(0, 480, [[0x00, 0x3c, 0x40, ...eot(0)]])), 'INVALID_RUNNING_STATUS');
    // Running status cleared by Meta event (SMF 1.0 rule)
    expectMidiError(
      () => parseMidi(buildSmf(0, 480, [[0x00, 0x90, 60, 80, ...metaEvent(0, 0x01, ascii('hi')), 0x00, 60, 0, ...eot(0)]])),
      'INVALID_RUNNING_STATUS',
    );
    // Running status cleared by SysEx event
    expectMidiError(
      () => parseMidi(buildSmf(0, 480, [[0x00, 0x90, 60, 80, 0x00, 0xf0, 0x01, 0xf7, 0x00, 60, 0, ...eot(0)]])),
      'INVALID_RUNNING_STATUS',
    );
    // Non-7-bit data byte
    expectMidiError(() => parseMidi(buildSmf(0, 480, [[0x00, 0x90, 0xff, 0x40]])), 'INVALID_STATUS_BYTE');
    // Unsupported System Common 0xF2 in SMF
    expectMidiError(() => parseMidi(buildSmf(0, 480, [[0x00, 0xf2, 0x00, 0x00]])), 'INVALID_STATUS_BYTE');
  });

  it('rejects corrupt/oversized meta events and oversized SysEx', () => {
    // EOT with non-zero length
    expectMidiError(() => parseMidi(buildSmf(0, 480, [[0x00, 0xff, 0x2f, 0x01, 0x00]])), 'MALFORMED_META_EVENT');
    // Tempo length != 3
    expectMidiError(() => parseMidi(buildSmf(0, 480, [[...metaEvent(0, 0x51, [0x07, 0xa1]), ...eot(0)]])), 'MALFORMED_META_EVENT');
    // Tempo == 0 mpqn
    expectMidiError(() => parseMidi(buildSmf(0, 480, [[...metaEvent(0, 0x51, [0, 0, 0]), ...eot(0)]])), 'MALFORMED_META_EVENT');
    // Time sig length != 4 / numerator 0 / dd > 15
    expectMidiError(() => parseMidi(buildSmf(0, 480, [[...metaEvent(0, 0x58, [4, 2, 24]), ...eot(0)]])), 'MALFORMED_META_EVENT');
    expectMidiError(() => parseMidi(buildSmf(0, 480, [[...metaEvent(0, 0x58, [0, 2, 24, 8]), ...eot(0)]])), 'MALFORMED_META_EVENT');
    expectMidiError(() => parseMidi(buildSmf(0, 480, [[...metaEvent(0, 0x58, [4, 20, 24, 8]), ...eot(0)]])), 'MALFORMED_META_EVENT');
    // Key sig invalid fifths/mode
    expectMidiError(() => parseMidi(buildSmf(0, 480, [[...metaEvent(0, 0x59, [9, 0]), ...eot(0)]])), 'MALFORMED_META_EVENT');
    expectMidiError(() => parseMidi(buildSmf(0, 480, [[...metaEvent(0, 0x59, [0, 2]), ...eot(0)]])), 'MALFORMED_META_EVENT');
    // Truncated meta payload
    expectMidiError(() => parseMidi(buildSmf(0, 480, [[0x00, 0xff, 0x03, 0x10, 0x41, 0x42]])), 'MALFORMED_META_EVENT');
    // Oversized meta length vs limit
    expectMidiError(
      () => parseMidi(buildSmf(0, 480, [[...metaEvent(0, 0x01, new Array<number>(64).fill(0x41)), ...eot(0)]]), { maxMetaEventBytes: 16 }),
      'META_EVENT_TOO_LARGE',
    );
    // Oversized SysEx vs limit
    expectMidiError(
      () => parseMidi(buildSmf(0, 480, [[0x00, 0xf0, 0x20, ...new Array<number>(32).fill(0x00), ...eot(0)]]), { maxSysexBytes: 16 }),
      'SYSEX_TOO_LARGE',
    );
  });

  it('rejects cumulative tick integer overflow and oversized files / Music IR JSON', () => {
    // 0x0FFFFFFF = 268,435,455 > default maxTick 100,000,000
    expectMidiError(
      () => parseMidi(buildSmf(0, 480, [[0xff, 0xff, 0xff, 0x7f, 0xff, 0x2f, 0x00]])),
      'TICK_OVERFLOW',
    );
    // Oversized raw file
    expectMidiError(() => parseMidi(new Uint8Array(32), { maxFileBytes: 16 }), 'FILE_TOO_LARGE');

    // Invalid extension check & spoofed .mid with non-MIDI content
    const badExt = validateMidiFileMetadata({ name: 'evil.exe', size: 100, type: 'audio/midi' });
    assert.equal(badExt.valid, false);
    assert.equal(badExt.errorCode, 'INVALID_FILE_EXTENSION');

    const badMime = validateMidiFileMetadata({ name: 'ok.mid', size: 100, type: 'text/plain' });
    assert.equal(badMime.valid, true);
    assert.ok(badMime.warnings.length > 0);

    // Oversized resulting Music IR JSON (custom small ceiling)
    const body: number[] = [...noteOn(0, 0, 60, 80), ...noteOffVel0(480, 0, 60), ...eot(0)];
    expectMidiError(
      () => importMidiToMusicIr(buildSmf(0, 480, [body]), TEST_CONTEXT, { limits: { maxMusicIrDocumentBytes: 128 } }),
      'MUSIC_IR_TOO_LARGE',
    );
  });

  it('sanitizes control characters (CR/LF/NUL/ESC) from track names and filenames to prevent log injection', () => {
    const evilName = 'Piano\r\n[CRITICAL] forged=true\x1b[31m\x00';
    const bytes = buildSmf(0, 480, [
      [
        ...metaEvent(0, 0x03, [...new TextEncoder().encode(evilName)]),
        ...metaEvent(0, 0x02, [...new TextEncoder().encode('Copy\nInjected\r\t2026')]),
        ...eot(0),
      ],
    ]);
    const res = importMidiToMusicIr(bytes, {
      ...TEST_CONTEXT,
      fileName: 'song\r\nfake.mid',
    });
    const trkName = res.document.tracks[0]!.name;
    assert.ok(!trkName.includes('\r') && !trkName.includes('\n') && !trkName.includes('\x00') && !trkName.includes('\x1b'));
    assert.ok(!res.document.metadata.copyright!.includes('\n') && !res.document.metadata.copyright!.includes('\r'));
    assert.ok(!res.preview.fileName.includes('\r') && !res.preview.fileName.includes('\n'));
  });
});
