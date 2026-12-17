import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createEmptyPianoScore, type MusicIrScoreDocument } from '@mis/music-ir';
import {
  DEFAULT_EXPORT_NULL_VELOCITY,
  MidiIoError,
  exportMusicIrToMidi,
  importMidiToMusicIr,
} from '../src/index.js';
import { TEST_CONTEXT, createGoldenFixtures } from './fixtures.js';

function assertMusicalEquivalence(
  expected: MusicIrScoreDocument,
  actual: MusicIrScoreDocument,
  label: string,
  opts?: { tickTolerance?: number; expectExactTracks?: boolean; checkProgram?: boolean },
): void {
  const tol = opts?.tickTolerance ?? 0;
  assert.equal(actual.tempo_map.length, expected.tempo_map.length, `${label}: tempo_map length`);
  for (let i = 0; i < expected.tempo_map.length; i += 1) {
    assert.ok(
      Math.abs(actual.tempo_map[i]!.tick - expected.tempo_map[i]!.tick) <= tol,
      `${label}: tempo[${i}].tick`,
    );
    assert.ok(
      Math.abs(actual.tempo_map[i]!.bpm - expected.tempo_map[i]!.bpm) <= 0.001,
      `${label}: tempo[${i}].bpm (${expected.tempo_map[i]!.bpm} vs ${actual.tempo_map[i]!.bpm})`,
    );
  }
  assert.equal(actual.time_signature_map.length, expected.time_signature_map.length, `${label}: time_sig length`);
  for (let i = 0; i < expected.time_signature_map.length; i += 1) {
    assert.ok(
      Math.abs(actual.time_signature_map[i]!.tick - expected.time_signature_map[i]!.tick) <= tol,
      `${label}: time_sig[${i}].tick`,
    );
    assert.equal(actual.time_signature_map[i]!.numerator, expected.time_signature_map[i]!.numerator, `${label}: num`);
    assert.equal(actual.time_signature_map[i]!.denominator, expected.time_signature_map[i]!.denominator, `${label}: den`);
  }
  assert.equal(actual.key_signature_map.length, expected.key_signature_map.length, `${label}: key_sig length`);

  if (opts?.expectExactTracks !== false) {
    assert.equal(actual.tracks.length, expected.tracks.length, `${label}: tracks.length`);
    for (let t = 0; t < expected.tracks.length; t += 1) {
      const et = expected.tracks[t]!;
      const at = actual.tracks[t]!;
      assert.equal(at.channel, et.channel, `${label}: track[${t}].channel`);
      if (opts?.checkProgram !== false) {
        assert.equal(at.instrument_program, et.instrument_program, `${label}: track[${t}].program`);
      }
      assert.equal(at.notes.length, et.notes.length, `${label}: track[${t}].notes.length`);
      for (let n = 0; n < et.notes.length; n += 1) {
        const en = et.notes[n]!;
        const an = at.notes[n]!;
        // Deterministic ID policy: t{trackIdx}_n{noteIdx}
        assert.equal(an.note_id, `t${t}_n${n}`, `${label}: deterministic note_id`);
        assert.equal(an.pitch_midi, en.pitch_midi, `${label}: pitch`);
        assert.ok(Math.abs(an.onset_ticks - en.onset_ticks) <= tol, `${label}: onset`);
        assert.ok(Math.abs(an.duration_ticks - en.duration_ticks) <= Math.max(tol, tol * 2), `${label}: duration`);
        assert.equal(an.velocity, en.velocity, `${label}: velocity`);
        assert.equal(an.release_velocity, en.release_velocity, `${label}: release_velocity`);
      }
      assert.equal(at.control_events.length, et.control_events.length, `${label}: controls length`);
      for (let c = 0; c < et.control_events.length; c += 1) {
        const ec = et.control_events[c]!;
        const ac = at.control_events[c]!;
        assert.equal(ac.type, ec.type, `${label}: ctrl.type`);
        assert.ok(Math.abs(ac.tick - ec.tick) <= tol, `${label}: ctrl.tick`);
        assert.equal(ac.value, ec.value, `${label}: ctrl.value`);
        assert.equal(ac.controller_number ?? null, ec.controller_number ?? null, `${label}: ctrl.num`);
      }
    }
  }
}

describe('@mis/midi-io — Round-Trip Tests (Music IR -> MIDI -> Music IR)', () => {
  it('round-trips all 10 golden fixtures with zero timing drift at 480 PPQ (SMF Format 1)', () => {
    for (const fx of createGoldenFixtures()) {
      const imported1 = importMidiToMusicIr(fx.bytes, { ...TEST_CONTEXT, fileName: `${fx.name}.mid` });
      const snapshotBefore = JSON.stringify(imported1.document);

      const exported = exportMusicIrToMidi(imported1.document, { format: 1, targetPpq: 480 });
      assert.equal(JSON.stringify(imported1.document), snapshotBefore, `${fx.name}: export must never mutate Music IR`);
      assert.equal(exported.format, 1);
      assert.equal(exported.targetPpq, 480);

      const imported2 = importMidiToMusicIr(exported.bytes, { ...TEST_CONTEXT, fileName: exported.fileName });
      assertMusicalEquivalence(imported1.document, imported2.document, fx.name, { tickTolerance: 0 });
    }
  });

  it('round-trips 480 -> 960 -> 480 with exact 0-tick error and 480 -> 192 -> 480 within documented tolerance', () => {
    const base = createEmptyPianoScore({
      scoreId: TEST_CONTEXT.scoreId,
      workspaceId: TEST_CONTEXT.workspaceId,
      projectId: TEST_CONTEXT.projectId,
      title: 'PPQ Roundtrip',
    });
    const doc: MusicIrScoreDocument = {
      ...base,
      duration_ticks: 1920,
      tracks: [
        {
          ...base.tracks[0]!,
          notes: [
            {
              note_id: 'custom_a',
              pitch_midi: 60,
              onset_ticks: 0,
              duration_ticks: 160, // triplet 8th (480/3)
              onset_seconds: null,
              duration_seconds: null,
              velocity: 91,
              release_velocity: 42,
              confidence: null,
              source_note_id: null,
              source_segment_id: null,
            },
            {
              note_id: 'custom_b',
              pitch_midi: 64,
              onset_ticks: 320,
              duration_ticks: 160,
              onset_seconds: null,
              duration_seconds: null,
              velocity: 77,
              release_velocity: null,
              confidence: null,
              source_note_id: null,
              source_segment_id: null,
            },
            {
              note_id: 'custom_c',
              pitch_midi: 67,
              onset_ticks: 481, // non-divisible by 2.5
              duration_ticks: 479,
              onset_seconds: null,
              duration_seconds: null,
              velocity: 105,
              release_velocity: 0,
              confidence: null,
              source_note_id: null,
              source_segment_id: null,
            },
          ],
        },
      ],
    };

    const exp960 = exportMusicIrToMidi(doc, { format: 1, targetPpq: 960 });
    const imp960 = importMidiToMusicIr(exp960.bytes, TEST_CONTEXT);
    assertMusicalEquivalence(doc, imp960.document, '480->960->480', { tickTolerance: 0 });
    // Verify release_velocity exact preservation: 42, null, 0
    assert.deepEqual(
      imp960.document.tracks[0]!.notes.map((n) => n.release_velocity),
      [42, null, 0],
    );

    const exp192 = exportMusicIrToMidi(doc, { format: 1, targetPpq: 192 });
    const imp192 = importMidiToMusicIr(exp192.bytes, TEST_CONTEXT);
    // Max theoretical half-up quantization error for 480 -> 192 -> 480 is ceil(480/192) = 3 ticks
    assertMusicalEquivalence(doc, imp192.document, '480->192->480', { tickTolerance: 3 });
  });

  it('never mutates null AI velocity on export and honestly reports defaulted + dropped fields', () => {
    const base = createEmptyPianoScore({
      scoreId: TEST_CONTEXT.scoreId,
      workspaceId: TEST_CONTEXT.workspaceId,
      projectId: TEST_CONTEXT.projectId,
      title: 'AI Null Velocity',
    });
    const doc: MusicIrScoreDocument = {
      ...base,
      duration_ticks: 480,
      tracks: [
        {
          ...base.tracks[0]!,
          notes: [
            {
              note_id: 'ai_note_1',
              pitch_midi: 60,
              onset_ticks: 0,
              duration_ticks: 480,
              onset_seconds: 0,
              duration_seconds: 0.5,
              velocity: null,
              release_velocity: null,
              confidence: 0.93,
              source_note_id: 'bp_1',
              source_segment_id: null,
              hand: 'right',
            },
          ],
        },
      ],
    };

    const exp = exportMusicIrToMidi(doc, { format: 1, targetPpq: 480 });
    assert.equal(doc.tracks[0]!.notes[0]!.velocity, null, 'source Music IR velocity MUST stay null');
    assert.equal(exp.fidelity.lossless, false);
    assert.ok(exp.fidelity.entries.some((e) => e.category === 'defaulted' && e.eventType === 'null_velocity_fallback' && e.count === 1));
    assert.ok(exp.fidelity.entries.some((e) => e.category === 'dropped' && e.eventType === 'note_confidence'));
    assert.ok(exp.fidelity.entries.some((e) => e.category === 'dropped' && e.eventType === 'note_notation_hints'));
    assert.ok(exp.fidelity.entries.some((e) => e.category === 'dropped' && e.eventType === 'note_ids'));

    const reimported = importMidiToMusicIr(exp.bytes, TEST_CONTEXT);
    assert.equal(reimported.document.tracks[0]!.notes[0]!.velocity, DEFAULT_EXPORT_NULL_VELOCITY);
    assert.equal(reimported.document.tracks[0]!.notes[0]!.confidence, null);
    assert.equal(reimported.document.tracks[0]!.notes[0]!.hand, undefined);
  });

  it('supports Format 0 merge, track subset export, preserveTrackAndChannel=false, and includeTempoMap/ControlEvents toggles', () => {
    const trio = importMidiToMusicIr(
      createGoldenFixtures().find((f) => f.name === 'multiple_tracks')!.bytes,
      TEST_CONTEXT,
    ).document;

    // Format 0 merges into 1 MTrk chunk while preserving distinct channels (0, 1, 2) -> re-import splits back into 3 tracks
    const f0 = exportMusicIrToMidi(trio, { format: 0, preserveTrackAndChannel: true });
    assert.equal(f0.smfTrackChunkCount, 1);
    assert.ok(f0.fidelity.entries.some((e) => e.category === 'converted' && e.eventType === 'format_0_merged_tracks'));
    const f0Re = importMidiToMusicIr(f0.bytes, TEST_CONTEXT);
    assert.equal(f0Re.document.tracks.length, 3);
    assert.deepEqual(
      f0Re.document.tracks.map((t) => t.channel),
      [0, 1, 2],
    );

    // Selected track subset (only track 1 — Electric Piano)
    const sub = exportMusicIrToMidi(trio, { trackIds: [trio.tracks[1]!.track_id] });
    assert.equal(sub.exportedMusicTrackCount, 1);
    const subRe = importMidiToMusicIr(sub.bytes, TEST_CONTEXT);
    assert.equal(subRe.document.tracks.length, 1);
    assert.equal(subRe.document.tracks[0]!.name, 'Electric Piano');

    // Empty trackIds throws NO_TRACKS_SELECTED
    assert.throws(
      () => exportMusicIrToMidi(trio, { trackIds: ['nonexistent'] }),
      (e) => e instanceof MidiIoError && e.code === 'NO_TRACKS_SELECTED',
    );

    // preserveTrackAndChannel=false collapses all channels to 0
    const collapsed = exportMusicIrToMidi(trio, { format: 1, preserveTrackAndChannel: false });
    const collapsedRe = importMidiToMusicIr(collapsed.bytes, TEST_CONTEXT);
    assert.deepEqual(
      collapsedRe.document.tracks.map((t) => t.channel),
      [0, 0, 0],
    );

    // Exclude tempo & control events
    const pedal = importMidiToMusicIr(
      createGoldenFixtures().find((f) => f.name === 'sustain_pedal')!.bytes,
      TEST_CONTEXT,
    ).document;
    const stripped = exportMusicIrToMidi(pedal, { includeTempoMap: false, includeControlEvents: false });
    const strippedRe = importMidiToMusicIr(stripped.bytes, TEST_CONTEXT);
    assert.equal(strippedRe.document.tracks[0]!.control_events.length, 0);
    assert.equal(strippedRe.document.tempo_map[0]!.bpm, 120); // defaulted back to 120 because 96 BPM was excluded
  });
});
