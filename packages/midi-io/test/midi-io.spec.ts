import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MidiIoError,
  compareEncodableEvents,
  encodeMidi,
  exportMusicIrToMidi,
  importMidiToMusicIr,
  parseMidi,
  parseMidiHeader,
  readVlq,
  scaleNoteSpanExact,
  scaleTickExact,
  writeVlqToArray,
  type EncodableMidiEvent,
} from '../src/index.js';
import {
  TEST_CONTEXT,
  buildSmf,
  cc,
  createGoldenFixtures,
  eot,
  keySig,
  metaEvent,
  noteOff,
  noteOffVel0,
  noteOn,
  pitchBend,
  progChange,
  tempo,
  timeSig,
  trackName,
} from './fixtures.js';

describe('@mis/midi-io — Unit Tests', () => {
  it('VLQ read/write covers 1..4 byte boundaries accurately', () => {
    const samples = [0, 1, 0x7f, 0x80, 0x2000, 0x3fff, 0x4000, 0x1fffff, 0x200000, 0x0fffffff];
    for (const val of samples) {
      const buf: number[] = [];
      writeVlqToArray(val, buf);
      assert.ok(buf.length >= 1 && buf.length <= 4, `VLQ length out of range for ${val}`);
      const res = readVlq(Uint8Array.from(buf), 0, buf.length);
      assert.equal(res.value, val);
      assert.equal(res.nextOffset, buf.length);
    }
    assert.throws(() => writeVlqToArray(-1, []), (e) => e instanceof MidiIoError && e.code === 'VLQ_OVERFLOW');
    assert.throws(() => writeVlqToArray(0x10000000, []), (e) => e instanceof MidiIoError && e.code === 'VLQ_OVERFLOW');
  });

  it('parses SMF Format 0 & Format 1 headers accurately', () => {
    const f0 = buildSmf(0, 240, [[...eot(0)]]);
    const h0 = parseMidiHeader(f0);
    assert.deepEqual(h0, { format: 0, declaredTrackCount: 1, ticksPerQuarterNote: 240, headerLength: 6 });

    const f1 = buildSmf(1, 960, [[...eot(0)], [...eot(0)]]);
    const h1 = parseMidiHeader(f1);
    assert.deepEqual(h1, { format: 1, declaredTrackCount: 2, ticksPerQuarterNote: 960, headerLength: 6 });
  });

  it('parses Format 0 simple melody and preserves notes, velocity, and program', () => {
    const fixture = createGoldenFixtures().find((f) => f.name === 'simple_piano_melody')!;
    const res = importMidiToMusicIr(fixture.bytes, { ...TEST_CONTEXT, fileName: 'melody.mid' });
    assert.equal(res.header.format, 0);
    assert.equal(res.document.ppq, 480);
    assert.equal(res.document.tracks.length, 1);
    const trk = res.document.tracks[0]!;
    assert.equal(trk.instrument_type, 'piano');
    assert.equal(trk.instrument_program, 0);
    assert.equal(trk.channel, 0);
    assert.equal(trk.notes.length, 5);
    assert.deepEqual(
      trk.notes.map((n) => [n.pitch_midi, n.onset_ticks, n.duration_ticks, n.velocity, n.release_velocity]),
      [
        [60, 0, 480, 72, null],
        [62, 480, 480, 80, null],
        [64, 960, 480, 88, null],
        [65, 1440, 240, 84, null],
        [67, 1680, 720, 96, null],
      ],
    );
    assert.equal(res.document.source_provenance?.source_type, 'MIDI_IMPORT');
    assert.equal(res.fidelity.totals.unsupported, 0);
    assert.equal(res.fidelity.totals.dropped, 0);
  });

  it('handles running status and Note On velocity 0 as Note Off', () => {
    const bytes = buildSmf(0, 480, [
      [
        0x00, 0x90, 60, 100, // status 0x90 set
        0x78, 60, 0, // delta 120, vel=0 Note Off via running status
        0x00, 64, 90, // running status Note On
        0x78, 64, 0, // running status Note Off
        ...eot(0),
      ],
    ]);
    const parsed = parseMidi(bytes);
    const evs = parsed.tracks[0]!.events;
    assert.equal(evs[0]?.kind, 'note_on');
    assert.equal(evs[1]?.kind, 'note_off');
    if (evs[1]?.kind === 'note_off') {
      assert.equal(evs[1].viaZeroVelocityNoteOn, true);
      assert.equal(evs[1].releaseVelocity, null);
    }
    const res = importMidiToMusicIr(bytes, TEST_CONTEXT);
    assert.equal(res.document.tracks[0]!.notes.length, 2);
    assert.equal(res.document.tracks[0]!.notes[0]!.duration_ticks, 120);
  });

  it('pairs overlapping same-pitch notes in strict FIFO order without crossing voices', () => {
    const fixture = createGoldenFixtures().find((f) => f.name === 'overlapping_same_pitch')!;
    const res = importMidiToMusicIr(fixture.bytes, TEST_CONTEXT);
    const notes = res.document.tracks[0]!.notes;
    assert.equal(notes.length, 3);
    assert.deepEqual(
      notes.map((n) => [n.onset_ticks, n.duration_ticks, n.velocity]),
      [
        [0, 720, 90],
        [240, 720, 60],
        [960, 240, 100],
      ],
    );
  });

  it('applies unclosed note policy (close_at_end_of_track vs drop) and reports stray Note Off', () => {
    const bytes = buildSmf(0, 480, [
      [
        ...noteOff(0, 0, 72, 64), // stray
        ...noteOn(0, 0, 60, 88), // unclosed
        ...eot(960),
      ],
    ]);
    const closed = importMidiToMusicIr(bytes, TEST_CONTEXT, { unclosedNotePolicy: 'close_at_end_of_track' });
    assert.equal(closed.document.tracks[0]!.notes.length, 1);
    assert.equal(closed.document.tracks[0]!.notes[0]!.duration_ticks, 960);
    assert.ok(closed.fidelity.entries.some((e) => e.category === 'converted' && e.eventType === 'unclosed_note_closed_at_eot'));
    assert.ok(closed.fidelity.entries.some((e) => e.category === 'dropped' && e.eventType === 'stray_note_off'));

    const dropped = importMidiToMusicIr(bytes, TEST_CONTEXT, { unclosedNotePolicy: 'drop' });
    assert.equal(dropped.document.tracks[0]!.notes.length, 0);
    assert.ok(dropped.fidelity.entries.some((e) => e.category === 'dropped' && e.eventType === 'unclosed_note_dropped'));
  });

  it('handles zero-duration notes per zeroDurationPolicy', () => {
    const bytes = buildSmf(0, 480, [[...noteOn(0, 0, 60, 80), ...noteOffVel0(0, 0, 60), ...eot(480)]]);
    const clamped = importMidiToMusicIr(bytes, TEST_CONTEXT);
    assert.equal(clamped.document.tracks[0]!.notes[0]!.duration_ticks, 1);
    assert.ok(clamped.fidelity.entries.some((e) => e.eventType === 'zero_duration_note_clamped'));

    const dropped = importMidiToMusicIr(bytes, TEST_CONTEXT, { zeroDurationPolicy: 'drop' });
    assert.equal(dropped.document.tracks[0]!.notes.length, 0);
  });

  it('preserves tempo map, clamps out-of-range BPM, deduplicates same-tick, and defaults tick 0 to 120 BPM', () => {
    const bytes = buildSmf(1, 480, [
      [
        // No tempo at tick 0 -> must default to 120
        ...metaEvent(480, 0x51, [0x00, 0x00, 0x10]), // 3.75M BPM -> clamp 999
        ...tempo(0, 140), // same tick 480 -> wins over clamped 999
        ...metaEvent(480, 0x51, [0xff, 0xff, 0xff]), // ~3.58 BPM -> clamp 10
        ...eot(0),
      ],
      [...noteOn(0, 0, 60, 80), ...noteOffVel0(480, 0, 60), ...eot(0)],
    ]);
    const res = importMidiToMusicIr(bytes, TEST_CONTEXT);
    assert.equal(res.document.tempo_map[0]?.tick, 0);
    assert.equal(res.document.tempo_map[0]?.bpm, 120);
    assert.equal(res.document.tempo_map[1]?.tick, 480);
    assert.ok(Math.abs((res.document.tempo_map[1]?.bpm ?? 0) - 140) < 0.001);
    assert.equal(res.document.tempo_map[2]?.tick, 960);
    assert.equal(res.document.tempo_map[2]?.bpm, 10);
    assert.ok(res.fidelity.entries.some((e) => e.category === 'defaulted' && e.eventType === 'default_tempo_120_bpm'));
    assert.ok(res.fidelity.entries.some((e) => e.category === 'converted' && e.eventType === 'tempo_bpm_clamped'));
    assert.ok(res.fidelity.entries.some((e) => e.category === 'dropped' && e.eventType === 'duplicate_same_tick_tempo'));
  });

  it('preserves time signatures, key signatures, CC64, CC7, CC11, midi_cc, and pitch bend', () => {
    const bytes = buildSmf(1, 480, [
      [...timeSig(0, 3, 2), ...keySig(0, -2, true), ...timeSig(1440, 6, 3), ...keySig(0, 2, false), ...eot(0)],
      [
        ...progChange(0, 0, 4), // Electric Piano
        ...progChange(480, 0, 0), // mid-track program change -> dropped
        ...cc(0, 0, 64, 127),
        ...cc(0, 0, 7, 100),
        ...cc(0, 0, 11, 90),
        ...cc(0, 0, 10, 64),
        ...pitchBend(0, 0, -4096),
        ...cc(480, 0, 64, 0),
        ...noteOn(0, 0, 60, 80),
        ...noteOff(480, 0, 60, 55),
        ...eot(0),
      ],
    ]);
    const res = importMidiToMusicIr(bytes, TEST_CONTEXT);
    assert.deepEqual(res.document.time_signature_map, [
      { tick: 0, numerator: 3, denominator: 4 },
      { tick: 1440, numerator: 6, denominator: 8 },
    ]);
    assert.deepEqual(res.document.key_signature_map, [
      { tick: 0, fifths: -2, mode: 'minor' },
      { tick: 1440, fifths: 2, mode: 'major' },
    ]);
    const trk = res.document.tracks[0]!;
    assert.equal(trk.instrument_type, 'electric_piano');
    assert.equal(trk.instrument_program, 4);
    assert.equal(trk.notes[0]!.release_velocity, 55);
    assert.ok(trk.control_events.some((c) => c.type === 'sustain_pedal' && c.value === 127));
    assert.ok(trk.control_events.some((c) => c.type === 'volume' && c.value === 100));
    assert.ok(trk.control_events.some((c) => c.type === 'expression' && c.value === 90));
    assert.ok(trk.control_events.some((c) => c.type === 'midi_cc' && c.controller_number === 10 && c.value === 64));
    assert.ok(trk.control_events.some((c) => c.type === 'pitch_bend' && c.value === -4096));
    assert.ok(res.fidelity.entries.some((e) => e.category === 'dropped' && e.eventType === 'mid_track_program_change'));
  });

  it('preserves multi-track separation and does not guess instrument when Program Change is absent', () => {
    const bytes = buildSmf(1, 480, [
      [...trackName(0, 'Piece'), ...eot(0)],
      [...trackName(0, 'Untagged A'), ...noteOn(0, 0, 60, 80), ...noteOffVel0(480, 0, 60), ...eot(0)],
      [...trackName(0, 'Untagged B'), ...noteOn(0, 3, 48, 70), ...noteOffVel0(480, 0, 48), ...noteOffVel0(0, 3, 48), ...eot(0)],
    ]);
    const res = importMidiToMusicIr(bytes, TEST_CONTEXT);
    assert.equal(res.document.tracks.length, 2);
    assert.equal(res.document.tracks[0]!.name, 'Untagged A');
    assert.equal(res.document.tracks[0]!.channel, 0);
    assert.equal(res.document.tracks[0]!.instrument_type, 'other');
    assert.equal(res.document.tracks[0]!.notes[0]!.hand, undefined);
    assert.equal(res.document.tracks[1]!.name, 'Untagged B');
    assert.equal(res.document.tracks[1]!.channel, 3);
    assert.equal(res.document.tracks[1]!.instrument_type, 'other');
    assert.ok(res.fidelity.entries.some((e) => e.category === 'defaulted' && e.eventType === 'missing_program_change'));
  });

  it('splits multi-channel single track cleanly into per-channel tracks with fidelity record', () => {
    const bytes = buildSmf(0, 480, [
      [
        ...trackName(0, 'Mixed'),
        ...progChange(0, 0, 0),
        ...progChange(0, 2, 4),
        ...noteOn(0, 0, 60, 80),
        ...noteOn(0, 2, 48, 75),
        ...noteOffVel0(480, 0, 60),
        ...noteOffVel0(0, 2, 48),
        ...eot(0),
      ],
    ]);
    const res = importMidiToMusicIr(bytes, TEST_CONTEXT);
    assert.equal(res.document.tracks.length, 2);
    assert.equal(res.document.tracks[0]!.channel, 0);
    assert.equal(res.document.tracks[0]!.instrument_type, 'piano');
    assert.equal(res.document.tracks[1]!.channel, 2);
    assert.equal(res.document.tracks[1]!.instrument_type, 'electric_piano');
    assert.ok(res.fidelity.entries.some((e) => e.category === 'converted' && e.eventType === 'multi_channel_track_split'));
  });

  it('scales ticks using exact BigInt rational arithmetic with zero floating-point drift', () => {
    // 96 -> 480 (exact x5), 192 -> 480 (x2.5), 384 -> 480 (x1.25), 960 -> 480 (/2)
    assert.equal(scaleTickExact(96, 96, 480, 100_000_000), 480);
    assert.equal(scaleTickExact(100_000, 96, 480, 100_000_000), 500_000);
    assert.equal(scaleTickExact(192, 192, 480, 100_000_000), 480);
    assert.equal(scaleTickExact(384, 384, 480, 100_000_000), 480);
    assert.equal(scaleTickExact(960, 960, 480, 100_000_000), 480);
    // Clamps sub-tick note to duration >= 1
    const tiny = scaleNoteSpanExact(0, 1, 9600, 96, 100_000_000);
    assert.equal(tiny.durationTicks, 1);
    assert.equal(tiny.clampedToMinDuration, true);
  });

  it('enforces deterministic same-tick event ordering (CC64 OFF before ON, Note Off before Note On, EOT last)', () => {
    const unsorted: EncodableMidiEvent[] = [
      { kind: 'end_of_track', tick: 0, seq: 1 },
      { kind: 'note_on', tick: 0, channel: 0, pitch: 60, velocity: 90, seq: 2 },
      { kind: 'note_off', tick: 0, channel: 0, pitch: 60, releaseVelocity: null, seq: 3 },
      { kind: 'control_change', tick: 0, channel: 0, controller: 64, value: 127, seq: 4 },
      { kind: 'control_change', tick: 0, channel: 0, controller: 64, value: 0, seq: 5 },
      { kind: 'program_change', tick: 0, channel: 0, program: 0, seq: 6 },
      { kind: 'tempo', tick: 0, microsecondsPerQuarter: 500_000, seq: 7 },
      { kind: 'time_signature', tick: 0, numerator: 4, denominator: 4, seq: 8 },
      { kind: 'track_name', tick: 0, text: 'OrderTest', seq: 9 },
    ];
    const sorted = [...unsorted].sort(compareEncodableEvents);
    assert.deepEqual(
      sorted.map((e) => (e.kind === 'control_change' ? `cc${e.controller}:${e.value}` : e.kind)),
      [
        'track_name',
        'time_signature',
        'tempo',
        'program_change',
        'cc64:0',
        'cc64:127',
        'note_off',
        'note_on',
        'end_of_track',
      ],
    );

    const encoded = encodeMidi({ format: 0, ppq: 480, tracks: [unsorted] });
    const reparsed = parseMidi(encoded.bytes);
    const kinds = reparsed.tracks[0]!.events.map((e) =>
      e.kind === 'control_change' ? `cc${e.controller}:${e.value}` : e.kind,
    );
    assert.deepEqual(kinds, [
      'meta_track_name',
      'meta_time_signature',
      'meta_tempo',
      'program_change',
      'cc64:0',
      'cc64:127',
      'note_off',
      'note_on',
      'meta_end_of_track',
    ]);
  });

  it('imports all 10 golden fixtures cleanly with valid Music IR v1.0.0', () => {
    const fixtures = createGoldenFixtures();
    assert.equal(fixtures.length, 10);
    for (const fx of fixtures) {
      const res = importMidiToMusicIr(fx.bytes, { ...TEST_CONTEXT, fileName: `${fx.name}.mid` });
      assert.equal(res.document.schema_version, '1.0.0', fx.name);
      assert.equal(res.document.ppq, 480, fx.name);
      assert.ok(res.document.tracks.length >= 1, fx.name);
      assert.equal(res.fidelity.direction, 'import', fx.name);
    }
    const edge = importMidiToMusicIr(
      fixtures.find((f) => f.name === 'edge_case_event_ordering')!.bytes,
      TEST_CONTEXT,
    );
    assert.equal(edge.fidelity.totals.unsupported, 5); // marker + sysex + poly + channel pressure + lyric
    assert.equal(edge.document.metadata.copyright, 'MIS 2026');
    const exp = exportMusicIrToMidi(edge.document, { format: 1, targetPpq: 480 });
    assert.ok(exp.byteLength > 14);
  });
});
