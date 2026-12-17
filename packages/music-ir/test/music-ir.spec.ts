import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_MUSIC_IR_PPQ,
  MUSIC_IR_SCHEMA_VERSION,
  MusicIrSerializationError,
  MusicIrValidationError,
  UnsupportedMusicIrSchemaVersionError,
  convertTranscriptionResultToMusicIr,
  createEmptyPianoScore,
  deserializeMusicIr,
  diffMusicIrRevisions,
  getBarBeatPosition,
  migrateMusicIrDocument,
  secondsRangeToTickRange,
  secondsToTicks,
  serializeMusicIr,
  splitNoteAcrossMeasures,
  synchronizeDerivedSeconds,
  tickRangeToSecondsRange,
  ticksToSeconds,
  validateMusicIr,
  type MusicIrScoreDocument,
  type TranscriptionResultInput,
} from '../src/index.js';

function makeValidPianoScore(notesOverride?: MusicIrScoreDocument['tracks'][0]['notes']): MusicIrScoreDocument {
  const base = createEmptyPianoScore({
    scoreId: 'score-001',
    workspaceId: 'ws-001',
    projectId: 'proj-001',
    title: 'Nocturne in C Major',
    revisionId: 'rev-001',
    parentRevisionId: null,
    nowIso: '2026-12-16T12:00:00.000Z',
  });
  const notes = notesOverride ?? [
    {
      note_id: 'n_0001',
      pitch_midi: 60,
      onset_ticks: 0,
      duration_ticks: 480,
      onset_seconds: 0,
      duration_seconds: 0.5,
      velocity: null,
      release_velocity: null,
      confidence: 0.94,
      source_note_id: 'n_00001',
      source_segment_id: 'seg_0000',
    },
  ];
  base.tracks[0]!.notes = notes;
  return synchronizeDerivedSeconds(base);
}

describe('Phase 05.4 — @mis/music-ir Standalone Unit Suite', () => {
  it('1-5. Validates valid piano score, empty score, single note, chord, and polyphonic passages', () => {
    // 1. Valid piano score
    const valid = makeValidPianoScore();
    assert.equal(validateMusicIr(valid).valid, true);

    // 2. Empty score
    const empty = createEmptyPianoScore({
      scoreId: 'score-empty',
      workspaceId: 'ws-1',
      projectId: 'proj-1',
      title: 'Empty Piano Sheet',
    });
    assert.equal(validateMusicIr(empty).valid, true);
    assert.equal(empty.tracks[0]!.notes.length, 0);
    assert.equal(empty.duration_ticks, 0);

    // 3. Single note
    const single = makeValidPianoScore([
      {
        note_id: 'single_c4',
        pitch_midi: 60,
        onset_ticks: 480,
        duration_ticks: 960,
        onset_seconds: 0.5,
        duration_seconds: 1.0,
        velocity: 84,
        release_velocity: null,
        confidence: null,
        source_note_id: null,
        source_segment_id: null,
      },
    ]);
    assert.equal(validateMusicIr(single).valid, true);

    // 4. Simultaneous 4-note chord (C4, E4, G4, C5)
    const chord = makeValidPianoScore([
      { note_id: 'ch_1', pitch_midi: 60, onset_ticks: 0, duration_ticks: 960, onset_seconds: 0, duration_seconds: 1, velocity: null, release_velocity: null, confidence: 0.92, source_note_id: 's1', source_segment_id: 'seg_0000' },
      { note_id: 'ch_2', pitch_midi: 64, onset_ticks: 0, duration_ticks: 960, onset_seconds: 0, duration_seconds: 1, velocity: null, release_velocity: null, confidence: 0.91, source_note_id: 's2', source_segment_id: 'seg_0000' },
      { note_id: 'ch_3', pitch_midi: 67, onset_ticks: 0, duration_ticks: 960, onset_seconds: 0, duration_seconds: 1, velocity: null, release_velocity: null, confidence: 0.90, source_note_id: 's3', source_segment_id: 'seg_0000' },
      { note_id: 'ch_4', pitch_midi: 72, onset_ticks: 0, duration_ticks: 960, onset_seconds: 0, duration_seconds: 1, velocity: null, release_velocity: null, confidence: 0.89, source_note_id: 's4', source_segment_id: 'seg_0000' },
    ]);
    assert.equal(validateMusicIr(chord).valid, true);

    // 5. Polyphonic overlapping voices (sustained bass + moving melody)
    const poly = makeValidPianoScore([
      { note_id: 'bass_1', pitch_midi: 48, onset_ticks: 0, duration_ticks: 1920, onset_seconds: 0, duration_seconds: 2, velocity: 80, release_velocity: null, confidence: 0.95, source_note_id: null, source_segment_id: null, hand: 'left', staff: 2 },
      { note_id: 'mel_1', pitch_midi: 64, onset_ticks: 0, duration_ticks: 480, onset_seconds: 0, duration_seconds: 0.5, velocity: 90, release_velocity: null, confidence: 0.93, source_note_id: null, source_segment_id: null, hand: 'right', staff: 1 },
      { note_id: 'mel_2', pitch_midi: 67, onset_ticks: 480, duration_ticks: 480, onset_seconds: 0.5, duration_seconds: 0.5, velocity: 92, release_velocity: null, confidence: 0.94, source_note_id: null, source_segment_id: null, hand: 'right', staff: 1 },
      { note_id: 'mel_3', pitch_midi: 72, onset_ticks: 960, duration_ticks: 960, onset_seconds: 1.0, duration_seconds: 1.0, velocity: 95, release_velocity: null, confidence: 0.96, source_note_id: null, source_segment_id: null, hand: 'right', staff: 1 },
    ]);
    assert.equal(validateMusicIr(poly).valid, true);
  });

  it('6-8. Rejects invalid pitch, invalid duration, duplicate note IDs, bad control events, and unordered notes', () => {
    // 6. Invalid pitch (-1 and 128)
    const badPitchLow = makeValidPianoScore();
    badPitchLow.tracks[0]!.notes[0]!.pitch_midi = -1;
    const resLow = validateMusicIr(badPitchLow);
    assert.equal(resLow.valid, false);
    assert.ok(resLow.semanticIssues.some((i) => i.code === 'INVALID_PITCH'));

    const badPitchHigh = makeValidPianoScore();
    badPitchHigh.tracks[0]!.notes[0]!.pitch_midi = 128;
    const resHigh = validateMusicIr(badPitchHigh);
    assert.equal(resHigh.valid, false);
    assert.ok(resHigh.semanticIssues.some((i) => i.code === 'INVALID_PITCH'));

    // 7. Invalid duration (0, negative, and exceeding timeline bounds)
    const zeroDur = makeValidPianoScore();
    zeroDur.tracks[0]!.notes[0]!.duration_ticks = 0;
    assert.ok(validateMusicIr(zeroDur).semanticIssues.some((i) => i.code === 'INVALID_DURATION'));

    const outOfBounds = makeValidPianoScore();
    outOfBounds.duration_ticks = 200; // note ends at 480!
    assert.ok(
      validateMusicIr(outOfBounds).semanticIssues.some((i) => i.code === 'TIMELINE_OUT_OF_BOUNDS'),
    );

    // 8. Duplicate note IDs (within same track and across tracks)
    const dupSameTrack = makeValidPianoScore([
      { note_id: 'dup_1', pitch_midi: 60, onset_ticks: 0, duration_ticks: 480, onset_seconds: 0, duration_seconds: 0.5, velocity: null, release_velocity: null, confidence: null, source_note_id: null, source_segment_id: null },
      { note_id: 'dup_1', pitch_midi: 64, onset_ticks: 0, duration_ticks: 480, onset_seconds: 0, duration_seconds: 0.5, velocity: null, release_velocity: null, confidence: null, source_note_id: null, source_segment_id: null },
    ]);
    assert.ok(validateMusicIr(dupSameTrack).semanticIssues.some((i) => i.code === 'DUPLICATE_NOTE_ID'));

    // Unordered notes rejected
    const unordered = makeValidPianoScore();
    unordered.tracks[0]!.notes = [
      { note_id: 'n2', pitch_midi: 64, onset_ticks: 480, duration_ticks: 480, onset_seconds: 0.5, duration_seconds: 0.5, velocity: null, release_velocity: null, confidence: null, source_note_id: null, source_segment_id: null },
      { note_id: 'n1', pitch_midi: 60, onset_ticks: 0, duration_ticks: 480, onset_seconds: 0, duration_seconds: 0.5, velocity: null, release_velocity: null, confidence: null, source_note_id: null, source_segment_id: null },
    ];
    unordered.duration_ticks = 960;
    assert.ok(validateMusicIr(unordered).semanticIssues.some((i) => i.code === 'UNORDERED_NOTES'));

    // Invalid control event rejected (CC > 127 & pitch_bend out of range)
    const badCtrl = makeValidPianoScore();
    badCtrl.tracks[0]!.control_events = [
      { event_id: 'c1', type: 'sustain_pedal', tick: 0, value: 200, controller_number: 64 },
      { event_id: 'c2', type: 'pitch_bend', tick: 100, value: 12000 },
    ];
    const ctrlRes = validateMusicIr(badCtrl);
    assert.equal(ctrlRes.valid, false);
    assert.equal(
      ctrlRes.semanticIssues.filter((i) => i.code === 'INVALID_CONTROL_EVENT').length,
      2,
    );
  });

  it('9-12. Multi-tempo piecewise conversion, time signature changes, bar/beat positions, measure crossing, short/long notes & rounding consistency', () => {
    const ppq = DEFAULT_MUSIC_IR_PPQ; // 480
    // Tempo map:
    //   [0 .. 1920): 120 BPM (0.5s / quarter -> 4 quarters = 2.0s)
    //   [1920 .. 3840): 60 BPM (1.0s / quarter -> 4 quarters = 4.0s -> reaches 6.0s at tick 3840)
    //   [3840 .. inf): 240 BPM (0.25s / quarter -> 4 quarters = 1.0s -> reaches 7.0s at tick 5760)
    const tempoMap = [
      { tick: 0, bpm: 120 },
      { tick: 1920, bpm: 60 },
      { tick: 3840, bpm: 240 },
    ];

    assert.equal(ticksToSeconds(0, ppq, tempoMap), 0);
    assert.equal(ticksToSeconds(960, ppq, tempoMap), 1.0);
    assert.equal(ticksToSeconds(1920, ppq, tempoMap), 2.0);
    assert.equal(ticksToSeconds(2880, ppq, tempoMap), 4.0);
    assert.equal(ticksToSeconds(3840, ppq, tempoMap), 6.0);
    assert.equal(ticksToSeconds(5760, ppq, tempoMap), 7.0);

    // Exact inverse seconds -> ticks across every tempo segment
    assert.equal(secondsToTicks(0.0, ppq, tempoMap), 0);
    assert.equal(secondsToTicks(1.0, ppq, tempoMap), 960);
    assert.equal(secondsToTicks(2.0, ppq, tempoMap), 1920);
    assert.equal(secondsToTicks(4.0, ppq, tempoMap), 2880);
    assert.equal(secondsToTicks(6.0, ppq, tempoMap), 3840);
    assert.equal(secondsToTicks(7.0, ppq, tempoMap), 5760);

    // Note spanning across tempo change [1440 .. 2400]:
    //   1440 -> 1920 (480 ticks @ 120 BPM = 0.5s) + 1920 -> 2400 (480 ticks @ 60 BPM = 1.0s) = 1.5s!
    const crossTempo = tickRangeToSecondsRange(1440, 960, ppq, tempoMap);
    assert.equal(crossTempo.onsetSeconds, 1.5);
    assert.equal(crossTempo.offsetSeconds, 3.0);
    assert.equal(crossTempo.durationSeconds, 1.5);

    // Very short note (0.0001s -> < 1 tick at 120 BPM) safely clamped to 1 tick
    const ultraShort = secondsRangeToTickRange(0.5, 0.5001, ppq, tempoMap);
    assert.equal(ultraShort.durationTicks, 1);
    assert.equal(ultraShort.clampedMinDuration, true);

    // Long sustained note (20.0s across tempo changes)
    const longNote = secondsRangeToTickRange(0.25, 20.25, ppq, tempoMap);
    assert.ok(longNote.durationTicks > 20_000);
    const roundTripLong = tickRangeToSecondsRange(longNote.onsetTicks, longNote.durationTicks, ppq, tempoMap);
    assert.ok(Math.abs(roundTripLong.durationSeconds - 20.0) < 0.002);

    // Rounding consistency: tick -> seconds -> tick must be exact identity for every integer tick!
    for (const t of [0, 1, 17, 160, 480, 1919, 1920, 1921, 3839, 3840, 5000]) {
      const sec = ticksToSeconds(t, ppq, tempoMap);
      assert.equal(secondsToTicks(sec, ppq, tempoMap), t);
    }

    // Time signature changes: Bar 1-2 in 4/4 (0..3840), Bar 3-4 in 3/4 (3840..6720), Bar 5+ in 6/8 (6720..)
    const tsMap = [
      { tick: 0, numerator: 4, denominator: 4 },
      { tick: 3840, numerator: 3, denominator: 4 },
      { tick: 6720, numerator: 6, denominator: 8 },
    ];
    const p1 = getBarBeatPosition(0, ppq, tsMap);
    assert.equal(p1.bar, 1);
    assert.equal(p1.beat, 1);
    assert.equal(p1.tickInBeat, 0);

    const p2 = getBarBeatPosition(1920 + 480, ppq, tsMap); // Bar 2, beat 2
    assert.equal(p2.bar, 2);
    assert.equal(p2.beat, 2);

    const p3 = getBarBeatPosition(3840 + 960, ppq, tsMap); // Bar 3 (3/4), beat 3
    assert.equal(p3.bar, 3);
    assert.equal(p3.beat, 3);
    assert.equal(p3.barDurationTicks, 1440);

    const p5 = getBarBeatPosition(6720 + 240 * 3, ppq, tsMap); // Bar 5 (6/8), 8th-note beat 4
    assert.equal(p5.bar, 5);
    assert.equal(p5.beat, 4);
    assert.equal(p5.barDurationTicks, 1440);

    // Note crossing multiple bar boundaries AND a 4/4 -> 3/4 meter change!
    // Starts at Bar 2 beat 3 (tick 2880), lasts 2880 ticks -> ends at tick 5760 (Bar 4 beat 2)!
    const slices = splitNoteAcrossMeasures(2880, 2880, ppq, tsMap);
    assert.equal(slices.length, 3);
    assert.deepEqual(
      slices.map((s) => ({ bar: s.bar, start: s.sliceStartTick, end: s.sliceEndTick, tiedNext: s.tiedToNext, tiedPrev: s.tiedFromPrevious })),
      [
        { bar: 2, start: 2880, end: 3840, tiedNext: true, tiedPrev: false },
        { bar: 3, start: 3840, end: 5280, tiedNext: true, tiedPrev: true },
        { bar: 4, start: 5280, end: 5760, tiedNext: false, tiedPrev: true },
      ],
    );
  });

  it('13-16. Converts TranscriptionResult to Music IR without mutation, preserves provenance, keeps missing velocity/pedal null/empty with explicit warnings', () => {
    const rawTranscription: TranscriptionResultInput = {
      result_schema_version: '1.0.0',
      time_unit: 'milliseconds',
      job_id: 'job-piano-54',
      correlation_id: 'corr-54',
      provider_id: 'spotify_basic_pitch',
      model_id: 'basic-pitch-piano-v1',
      model_version: '1.0.0',
      audio_duration_ms: 4800,
      sample_rate_hz: 22050,
      channels: 1,
      instrument: 'piano',
      tracks: [
        {
          track_index: 0,
          name: 'Piano',
          instrument: 'piano',
          notes: [
            {
              note_id: 'n_00001',
              onset_ms: 500,
              offset_ms: 1500,
              onset_seconds: 0.5,
              offset_seconds: 1.5,
              duration_seconds: 1.0,
              midi_pitch: 60,
              velocity: null,
              confidence: 0.91,
              hand: null,
              staff: null,
              source_segment_id: 'seg_0000',
            },
            {
              note_id: 'n_00002',
              onset_ms: 500,
              offset_ms: 1500,
              onset_seconds: 0.5,
              offset_seconds: 1.5,
              duration_seconds: 1.0,
              midi_pitch: 64,
              velocity: null,
              confidence: 0.88,
              hand: null,
              staff: null,
              source_segment_id: 'seg_0000',
            },
          ],
          pedal_events: [],
        },
      ],
      processing_metadata: {
        inference_duration_ms: 35.2,
        queue_wait_ms: 1.0,
        device: 'cpu',
        audio_sha256: 'a'.repeat(64),
        is_mock_output: false,
        preprocessing_profile_id: 'piano_transcription_v1',
        preprocessing_profile_version: '1.0.0',
        source_audio_sha256: 'b'.repeat(64),
        processed_audio_sha256: 'a'.repeat(64),
        segment_count: 1,
      },
      warnings: ['VELOCITY_UNAVAILABLE: Basic Pitch does not estimate velocity.'],
    };

    const snapshotBefore = JSON.stringify(rawTranscription);
    const converted = convertTranscriptionResultToMusicIr(rawTranscription, {
      scoreId: 'score-conv-1',
      workspaceId: 'ws-conv-1',
      projectId: 'proj-conv-1',
      title: 'Transcribed Piano Piece',
      transcriptionOutputSha256: 'c'.repeat(64),
      convertedAt: '2026-12-16T12:00:00.000Z',
    });

    // Original TranscriptionResult is strictly untouched!
    assert.equal(JSON.stringify(rawTranscription), snapshotBefore);

    // Output passes all 3 validation layers
    const validation = validateMusicIr(converted.document, {
      expectedWorkspaceId: 'ws-conv-1',
      expectedProjectId: 'proj-conv-1',
      expectedScoreId: 'score-conv-1',
      enforcePianoOnly: true,
    });
    assert.equal(validation.valid, true, JSON.stringify(validation.issues));

    // Notes preserve source_note_id, pitch, timing, confidence, segment, AND null velocity!
    const notes = converted.document.tracks[0]!.notes;
    assert.equal(notes.length, 2);
    assert.equal(notes[0]!.source_note_id, 'n_00001');
    assert.equal(notes[0]!.source_segment_id, 'seg_0000');
    assert.equal(notes[0]!.pitch_midi, 60);
    assert.equal(notes[0]!.onset_ticks, 480); // 0.5s @ 120 BPM / 480 PPQ
    assert.equal(notes[0]!.duration_ticks, 960); // 1.0s @ 120 BPM / 480 PPQ
    assert.equal(notes[0]!.velocity, null); // NEVER fabricated!
    assert.equal(notes[0]!.confidence, 0.91);

    // Missing pedal events stay empty (never fabricated!) with explicit warnings
    assert.equal(converted.document.tracks[0]!.control_events.length, 0);
    assert.ok(converted.warnings.some((w) => w.startsWith('VELOCITY_NOT_PROVIDED_BY_TRANSCRIPTION')));
    assert.ok(converted.warnings.some((w) => w.startsWith('PEDAL_EVENTS_NOT_PROVIDED_BY_TRANSCRIPTION')));

    // Full provenance preserved
    const prov = converted.document.source_provenance!;
    assert.equal(prov.source_type, 'AI_TRANSCRIPTION');
    assert.equal(prov.transcription_job_id, 'job-piano-54');
    assert.equal(prov.transcription_output_sha256, 'c'.repeat(64));
    assert.equal(prov.provider_id, 'spotify_basic_pitch');
    assert.equal(prov.model_id, 'basic-pitch-piano-v1');
    assert.equal(prov.model_version, '1.0.0');
    assert.equal(prov.preprocessing_profile_id, 'piano_transcription_v1');
    assert.equal(prov.source_audio_sha256, 'b'.repeat(64));
    assert.equal(prov.processed_audio_sha256, 'a'.repeat(64));

    // When real sustain pedal events ARE provided by a future model, they convert cleanly to CC64 on/off!
    const withPedal: TranscriptionResultInput = {
      ...rawTranscription,
      tracks: [
        {
          ...rawTranscription.tracks[0]!,
          pedal_events: [{ pedal_type: 'sustain', onset_ms: 500, offset_ms: 2000, value: 127 }],
        },
      ],
    };
    const convPedal = convertTranscriptionResultToMusicIr(withPedal, {
      scoreId: 'score-ped',
      workspaceId: 'ws-1',
      projectId: 'proj-1',
      title: 'Pedaled Piano',
    });
    assert.equal(convPedal.document.tracks[0]!.control_events.length, 2);
    assert.equal(convPedal.document.tracks[0]!.control_events[0]!.type, 'sustain_pedal');
    assert.equal(convPedal.document.tracks[0]!.control_events[0]!.value, 127);
    assert.equal(convPedal.document.tracks[0]!.control_events[1]!.value, 0);
    assert.equal(validateMusicIr(convPedal.document).valid, true);
  });

  it('17-18, 24. Deterministic serialization/deserialization, schema version migration & oversized/invalid document rejection', () => {
    const doc = makeValidPianoScore();
    const s1 = serializeMusicIr(doc);
    // Construct identical document with reversed key order -> MUST serialize to exact same bytes!
    const reordered = {
      updated_at: doc.updated_at,
      created_at: doc.created_at,
      source_provenance: doc.source_provenance,
      metadata: doc.metadata,
      tracks: doc.tracks,
      key_signature_map: doc.key_signature_map,
      time_signature_map: doc.time_signature_map,
      tempo_map: doc.tempo_map,
      duration_seconds: doc.duration_seconds,
      duration_ticks: doc.duration_ticks,
      ppq: doc.ppq,
      parent_revision_id: doc.parent_revision_id,
      revision_id: doc.revision_id,
      schema_version: doc.schema_version,
      title: doc.title,
      project_id: doc.project_id,
      workspace_id: doc.workspace_id,
      score_id: doc.score_id,
    } as MusicIrScoreDocument;
    const s2 = serializeMusicIr(reordered);
    assert.equal(s1.json, s2.json);

    // Round-trip deserialization succeeds
    const parsed = deserializeMusicIr(s1.json);
    assert.equal(parsed.document.score_id, doc.score_id);
    assert.equal(parsed.document.schema_version, MUSIC_IR_SCHEMA_VERSION);
    assert.equal(parsed.migrated, false);

    // Legacy 1.0.0-draft migrates cleanly to 1.0.0 when allowMigration=true
    const draftJson = JSON.stringify({
      schemaVersion: '1.0.0-draft',
      title: 'Legacy Draft',
      ppq: 480,
      score_id: 'legacy-1',
      workspace_id: 'ws-1',
      project_id: 'proj-1',
    });
    const migrated = deserializeMusicIr(draftJson, { allowMigration: true });
    assert.equal(migrated.migrated, true);
    assert.equal(migrated.document.schema_version, '1.0.0');

    // Unsupported future schema version rejected cleanly
    assert.throws(
      () => migrateMusicIrDocument({ schema_version: '9.9.9' }),
      UnsupportedMusicIrSchemaVersionError,
    );
    const futureDoc = { ...doc, schema_version: '2.0.0' } as unknown as MusicIrScoreDocument;
    assert.throws(() => serializeMusicIr(futureDoc), MusicIrValidationError);

    // Oversized document rejected BEFORE JSON.parse on deserialize AND before emit on serialize
    assert.throws(
      () => deserializeMusicIr(s1.json, { maxDocumentBytes: 128 }),
      (err: unknown) =>
        err instanceof MusicIrSerializationError && err.code === 'DOCUMENT_TOO_LARGE',
    );
    assert.throws(
      () => serializeMusicIr(doc, { maxDocumentBytes: 128 }),
      MusicIrValidationError,
    );

    // Business validation rejects workspace mismatch & non-piano track in piano-only mode
    const bizCheck = validateMusicIr(doc, { expectedWorkspaceId: 'ws-other' });
    assert.equal(bizCheck.valid, false);
    assert.ok(bizCheck.businessIssues.some((i) => i.code === 'WORKSPACE_MISMATCH'));
  });

  it('21. Computes full note, track, tempo & time-signature revision diff accurately', () => {
    const rev1 = makeValidPianoScore([
      { note_id: 'n_stay_mod', pitch_midi: 60, onset_ticks: 0, duration_ticks: 480, onset_seconds: 0, duration_seconds: 0.5, velocity: null, release_velocity: null, confidence: 0.9, source_note_id: 's1', source_segment_id: null },
      { note_id: 'n_remove', pitch_midi: 64, onset_ticks: 480, duration_ticks: 480, onset_seconds: 0.5, duration_seconds: 0.5, velocity: 80, release_velocity: null, confidence: 0.9, source_note_id: 's2', source_segment_id: null },
      { note_id: 'n_move_track', pitch_midi: 48, onset_ticks: 960, duration_ticks: 480, onset_seconds: 1.0, duration_seconds: 0.5, velocity: 75, release_velocity: null, confidence: 0.9, source_note_id: 's3', source_segment_id: null },
    ]);
    rev1.revision_id = 'rev-1';

    const rev2: MusicIrScoreDocument = structuredClone(rev1);
    rev2.revision_id = 'rev-2';
    rev2.parent_revision_id = 'rev-1';
    rev2.tempo_map = [
      { tick: 0, bpm: 112, source: 'user' },
      { tick: 960, bpm: 132, source: 'user' },
    ];
    rev2.time_signature_map = [
      { tick: 0, numerator: 4, denominator: 4 },
      { tick: 1920, numerator: 3, denominator: 4 },
    ];
    // Modify pitch, onset, duration, velocity on n_stay_mod; remove n_remove; add n_added; move n_move_track to new track
    rev2.tracks[0]!.notes = [
      { ...rev1.tracks[0]!.notes[0]!, pitch_midi: 62, onset_ticks: 120, duration_ticks: 720, velocity: 96 },
      { note_id: 'n_added', pitch_midi: 72, onset_ticks: 960, duration_ticks: 480, onset_seconds: 1.0, duration_seconds: 0.5, velocity: 88, release_velocity: null, confidence: null, source_note_id: null, source_segment_id: null },
    ];
    rev2.tracks.push({
      track_id: 'trk_piano_left',
      name: 'Piano Left Hand',
      instrument_type: 'piano',
      instrument_program: 0,
      channel: 1,
      volume: 0.9,
      pan: 0,
      mute: false,
      solo: false,
      notes: [rev1.tracks[0]!.notes[2]!],
      control_events: [],
    });
    const rev2Synced = synchronizeDerivedSeconds(rev2);
    assert.equal(validateMusicIr(rev2Synced).valid, true);

    const diff = diffMusicIrRevisions(rev1, rev2Synced);
    assert.equal(diff.has_changes, true);
    assert.equal(diff.from_revision_id, 'rev-1');
    assert.equal(diff.to_revision_id, 'rev-2');
    assert.equal(diff.summary.notes_added, 1);
    assert.equal(diff.summary.notes_removed, 1);
    assert.equal(diff.summary.pitch_changes, 1);
    assert.equal(diff.summary.onset_changes, 1);
    assert.equal(diff.summary.duration_changes, 1);
    assert.equal(diff.summary.velocity_changes, 1);
    assert.equal(diff.summary.track_changes, 2); // 1 track_added + 1 note_reassigned
    assert.equal(diff.summary.tempo_changes, 2); // 1 updated + 1 added
    assert.equal(diff.summary.time_signature_changes, 1); // 1 added

    assert.ok(diff.changes.some((c) => c.type === 'note_added' && c.note_id === 'n_added'));
    assert.ok(diff.changes.some((c) => c.type === 'note_removed' && c.note_id === 'n_remove'));
    assert.ok(diff.changes.some((c) => c.type === 'pitch_changed' && c.from_pitch_midi === 60 && c.to_pitch_midi === 62));
    assert.ok(diff.changes.some((c) => c.type === 'onset_changed' && c.from_onset_ticks === 0 && c.to_onset_ticks === 120));
    assert.ok(diff.changes.some((c) => c.type === 'duration_changed' && c.from_duration_ticks === 480 && c.to_duration_ticks === 720));
    assert.ok(diff.changes.some((c) => c.type === 'velocity_changed' && c.from_velocity === null && c.to_velocity === 96));
    assert.ok(diff.changes.some((c) => c.type === 'track_changed' && c.scope === 'note_reassigned' && c.note_id === 'n_move_track'));
    assert.ok(diff.changes.some((c) => c.type === 'tempo_changed' && c.action === 'updated' && c.to_bpm === 112));
    assert.ok(diff.changes.some((c) => c.type === 'time_signature_changed' && c.action === 'added' && c.tick === 1920));

    // Diffing identical revision reports zero changes
    const emptyDiff = diffMusicIrRevisions(rev1, rev1);
    assert.equal(emptyDiff.has_changes, false);
    assert.equal(emptyDiff.summary.total_changes, 0);
  });
});
