import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createEmptyPianoScore, type MusicIrNoteEvent, type MusicIrScoreDocument } from '@mis/music-ir';
import {
  computeDiffSummaryText,
  diffMusicScores,
  queryDiffOverlayNotes,
} from '../src/index.js';

function makeDoc(overrides?: Partial<MusicIrScoreDocument>): MusicIrScoreDocument {
  const base = createEmptyPianoScore({
    scoreId: '11111111-1111-4111-8111-111111111111',
    workspaceId: '22222222-2222-4222-8222-222222222222',
    projectId: '33333333-3333-4333-8333-333333333333',
    title: 'Test Score',
    nowIso: '2026-12-16T00:00:00.000Z',
  });
  return {
    ...base,
    duration_ticks: 480 * 16,
    ...overrides,
  };
}

function note(
  id: string,
  pitch: number,
  onset: number,
  dur = 480,
  vel: number | null = 80,
  rel: number | null = null,
): MusicIrNoteEvent {
  return {
    note_id: id,
    pitch_midi: pitch,
    onset_ticks: onset,
    duration_ticks: dur,
    onset_seconds: null,
    duration_seconds: null,
    velocity: vel,
    release_velocity: rel,
    confidence: null,
    source_note_id: null,
    source_segment_id: null,
  };
}

describe('@mis/music-diff — Unit Tests', () => {
  it('reports zero changes and never mutates input documents when identical', () => {
    const a = makeDoc();
    a.tracks[0]!.notes = [note('n1', 60, 0), note('n2', 64, 480, 240, null)];
    const b: MusicIrScoreDocument = structuredClone(a);
    const snapA = JSON.stringify(a);
    const snapB = JSON.stringify(b);

    const diff = diffMusicScores(a, b);
    assert.equal(diff.summary.hasChanges, false);
    assert.equal(diff.summary.totalChanges, 0);
    assert.equal(diff.summary.notesUnchanged, 2);
    assert.equal(diff.matchingDiagnostics.sameLineageDetected, true);
    assert.equal(diff.matchingDiagnostics.matchedById, 2);
    assert.equal(computeDiffSummaryText(diff.summary), 'No musical changes');
    assert.equal(JSON.stringify(a), snapA);
    assert.equal(JSON.stringify(b), snapB);
  });

  it('detects added, removed, pitch, onset, duration, velocity, null velocity, release velocity, and track changes (same lineage)', () => {
    const a = makeDoc();
    a.tracks.push({
      ...structuredClone(a.tracks[0]!),
      track_id: 'trk_ep',
      name: 'EP',
      instrument_type: 'electric_piano',
      instrument_program: 4,
      channel: 1,
      notes: [],
    });
    a.tracks[0]!.notes = [
      note('n_keep', 60, 0, 480, 80),
      note('n_rem', 62, 480, 480, 80),
      note('n_pitch', 64, 960, 480, 80),
      note('n_time', 65, 1440, 240, 80),
      note('n_vel', 67, 1920, 480, null, null),
      note('n_move_trk', 69, 2400, 480, 90),
    ];

    const b = structuredClone(a);
    b.tracks[0]!.notes = [
      note('n_keep', 60, 0, 480, 80),
      note('n_pitch', 66, 960, 480, 80),
      note('n_vel', 67, 1920, 480, 102, 55),
      note('n_time', 65, 1920, 480, 80),
      note('n_add', 72, 2880, 480, 110),
    ];
    b.tracks[0]!.notes.sort((x, y) => x.onset_ticks - y.onset_ticks || x.pitch_midi - y.pitch_midi);
    b.tracks[1]!.notes = [note('n_move_trk', 69, 2400, 480, 90)];

    const diff = diffMusicScores(a, b);
    assert.equal(diff.summary.notesUnchanged, 1);
    assert.equal(diff.summary.notesAdded, 1);
    assert.equal(diff.summary.notesRemoved, 1);
    assert.equal(diff.summary.notesModified, 4);
    assert.equal(diff.summary.pitchChanges, 1);
    assert.equal(diff.summary.onsetChanges, 1);
    assert.equal(diff.summary.durationChanges, 1);
    assert.equal(diff.summary.velocityChanges, 1);
    assert.equal(diff.summary.releaseVelocityChanges, 1);
    assert.equal(diff.summary.noteTrackChanges, 1);

    const text = computeDiffSummaryText(diff.summary);
    assert.ok(text.includes('Added 1 note'));
    assert.ok(text.includes('removed 1 note'));
    assert.ok(text.includes('updated velocity (1)'));
    assert.ok(text.includes('moved tracks (1)'));
  });

  it('handles distinct MIDI-import lineages with shifted positional IDs without false mismatches', () => {
    const a = makeDoc({
      source_provenance: {
        source_type: 'MIDI_IMPORT',
        transcription_job_id: null,
        transcription_output_sha256: null,
        provider_id: 'mis-midi-io',
        model_id: null,
        model_version: null,
        preprocessing_profile_id: null,
        preprocessing_profile_version: null,
        source_audio_sha256: null,
        processed_audio_sha256: null,
        result_schema_version: 'smf-1',
        converted_at: '2026-12-16T01:00:00.000Z',
        conversion_warnings: [],
      },
    });
    a.tracks[0]!.notes = [note('t0_n0', 60, 0), note('t0_n1', 64, 480), note('t0_n2', 67, 960)];

    // Second separate MIDI import inserted B3 at tick 0 -> shifted all positional IDs t0_n0..t0_n3!
    const b = structuredClone(a);
    b.source_provenance!.converted_at = '2026-12-16T02:00:00.000Z';
    b.tracks[0]!.notes = [
      note('t0_n0', 59, 0),
      note('t0_n1', 60, 0),
      note('t0_n2', 64, 480),
      note('t0_n3', 67, 960),
    ];

    const diff = diffMusicScores(a, b);
    assert.equal(diff.matchingDiagnostics.sameLineageDetected, false);
    assert.equal(diff.matchingDiagnostics.matchedById, 0);
    assert.equal(diff.matchingDiagnostics.matchedExactMusical, 3);
    assert.equal(diff.summary.notesAdded, 1);
    assert.equal(diff.summary.notesRemoved, 0);
    assert.equal(diff.summary.notesModified, 0);
  });

  it('does NOT falsely match same-pitch notes at distant onsets (0 vs 480) in musical_only mode', () => {
    const a = makeDoc();
    a.tracks[0]!.notes = [note('a1', 60, 0, 240, 80)];
    const b = makeDoc();
    b.tracks[0]!.notes = [note('b1', 60, 480, 240, 80)];

    const diff = diffMusicScores(a, b, { matchingMode: 'musical_only', onsetToleranceTicks: 16 });
    assert.equal(diff.summary.notesRemoved, 1);
    assert.equal(diff.summary.notesAdded, 1);
    assert.equal(diff.summary.notesModified, 0);
  });

  it('matches same-pitch notes within tight tolerance (PPQ rounding jitter <= 16 ticks)', () => {
    const a = makeDoc();
    a.tracks[0]!.notes = [note('a1', 60, 480, 480, 80)];
    const b = makeDoc();
    b.tracks[0]!.notes = [note('b1', 60, 483, 477, 80)];

    const diff = diffMusicScores(a, b, { matchingMode: 'musical_only', onsetToleranceTicks: 16 });
    assert.equal(diff.summary.notesModified, 1);
    assert.equal(diff.summary.notesAdded, 0);
    assert.equal(diff.summary.notesRemoved, 0);
    assert.equal(diff.matchingDiagnostics.matchedTolerant, 1);
  });

  it('correctly pairs overlapping same-pitch notes by optimal duration/velocity cost', () => {
    const a = makeDoc();
    a.tracks[0]!.notes = [
      note('a_short', 60, 0, 240, 60),
      note('a_long', 60, 0, 960, 110),
    ];
    const b = makeDoc();
    // Swapped order + slight velocity edit on long note only
    b.tracks[0]!.notes = [
      note('b_long', 60, 0, 960, 112),
      note('b_short', 60, 0, 240, 60),
    ];

    const diff = diffMusicScores(a, b, { matchingMode: 'musical_only' });
    assert.equal(diff.summary.notesUnchanged, 1); // short exact match
    assert.equal(diff.summary.notesModified, 1); // long velocity 110 -> 112
    assert.equal(diff.summary.durationChanges, 0); // must NOT cross-pair short with long!
    assert.equal(diff.summary.velocityChanges, 1);
  });

  it('detects structural changes: track added/removed/renamed/instrument, tempo, time sig, key sig', () => {
    const a = makeDoc();
    a.tempo_map = [{ tick: 0, bpm: 120 }];
    a.time_signature_map = [{ tick: 0, numerator: 4, denominator: 4 }];
    a.key_signature_map = [{ tick: 0, fifths: 0, mode: 'major' }];
    a.tracks[0]!.name = 'Piano';

    const b = structuredClone(a);
    b.title = 'Renamed Score';
    b.tempo_map = [{ tick: 0, bpm: 108 }, { tick: 1920, bpm: 132 }];
    b.time_signature_map = [{ tick: 0, numerator: 3, denominator: 4 }];
    b.key_signature_map = [{ tick: 0, fifths: -2, mode: 'minor' }];
    b.tracks[0]!.name = 'Grand Piano';
    b.tracks[0]!.instrument_program = 1;
    b.tracks.push({
      ...structuredClone(a.tracks[0]!),
      track_id: 'trk_new',
      name: 'EP Layer',
      instrument_type: 'electric_piano',
      instrument_program: 4,
      channel: 1,
      notes: [],
    });

    const diff = diffMusicScores(a, b);
    assert.equal(diff.summary.metadataChanges, 1);
    assert.equal(diff.summary.tempoChanges, 2);
    assert.equal(diff.summary.timeSignatureChanges, 1);
    assert.equal(diff.summary.keySignatureChanges, 1);
    assert.equal(diff.summary.tracksAdded, 1);
    assert.equal(diff.summary.tracksRenamed, 1);
    assert.equal(diff.summary.trackInstrumentChanges, 1);
  });

  it('detects control event changes across CC64, CC7, CC11, midi_cc, and pitch_bend', () => {
    const a = makeDoc();
    a.tracks[0]!.control_events = [
      { event_id: 'c1', type: 'sustain_pedal', tick: 0, value: 127, controller_number: 64 },
      { event_id: 'c2', type: 'sustain_pedal', tick: 480, value: 0, controller_number: 64 },
      { event_id: 'c3', type: 'volume', tick: 0, value: 100, controller_number: 7 },
      { event_id: 'c4', type: 'pitch_bend', tick: 240, value: 512, controller_number: null },
    ];
    const b = structuredClone(a);
    b.tracks[0]!.control_events = [
      { event_id: 'c1', type: 'sustain_pedal', tick: 0, value: 64, controller_number: 64 }, // modified
      // c2 removed
      { event_id: 'c3', type: 'volume', tick: 0, value: 100, controller_number: 7 }, // unchanged
      { event_id: 'c4', type: 'pitch_bend', tick: 240, value: -1024, controller_number: null }, // modified
      { event_id: 'c5', type: 'expression', tick: 480, value: 90, controller_number: 11 }, // added
      { event_id: 'c6', type: 'midi_cc', tick: 480, value: 40, controller_number: 1 }, // added
    ];

    const diff = diffMusicScores(a, b);
    assert.equal(diff.summary.controlEventsAdded, 2);
    assert.equal(diff.summary.controlEventsRemoved, 1);
    assert.equal(diff.summary.controlEventsModified, 2);
    assert.equal(diff.summary.cc64Changes, 2);
  });

  it('normalizes mismatched PPQ via BigInt rational arithmetic and flags unsupported diagnostics', () => {
    const a = makeDoc({ ppq: 480, metadata: { extra: { tag: 1 } } });
    a.tracks[0]!.notes = [note('n1', 60, 480, 480, 80)];
    const b = makeDoc({ ppq: 960, metadata: { extra: { tag: 2 } } });
    b.tracks[0]!.notes = [note('n1', 60, 960, 960, 80)];

    const diff = diffMusicScores(a, b);
    assert.equal(diff.matchingDiagnostics.ppqNormalized, true);
    assert.equal(diff.summary.notesUnchanged, 1);
    assert.equal(diff.summary.totalChanges, 0);
    assert.ok(diff.unsupported.some((u) => u.code === 'PPQ_NORMALIZED'));
    assert.ok(diff.unsupported.some((u) => u.code === 'METADATA_EXTRA_DIFF'));
  });

  it('paginates large-score diffs and culls overlay notes to the visible tick window', () => {
    const a = makeDoc({ duration_ticks: 10_000 * 60 + 480 });
    const b = structuredClone(a);
    for (let i = 0; i < 10_000; i += 1) {
      a.tracks[0]!.notes.push(note(`n_${i}`, 36 + (i % 48), i * 60, 60, 80));
      b.tracks[0]!.notes.push(note(`n_${i}`, 36 + (i % 48), i * 60, 60, i % 10 === 0 ? 95 : 80));
    }

    const diff = diffMusicScores(a, b, { offset: 100, limit: 50 });
    assert.equal(diff.summary.notesModified, 1000);
    assert.equal(diff.summary.notesUnchanged, 9000);
    assert.equal(diff.changes.items.length, 50);
    assert.equal(diff.changes.totalCount, 1000);
    assert.equal(diff.changes.hasMore, true);
    assert.equal(diff.unchanged.items.length, 0); // omitted by default for speed

    const visible = queryDiffOverlayNotes(diff.overlay, 0, 6000, { maxItems: 500 });
    assert.ok(visible.items.length > 0 && visible.items.length <= 15);
    assert.equal(visible.truncated, false);
  });
});
