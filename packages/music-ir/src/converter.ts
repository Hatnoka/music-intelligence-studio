/**
 * Non-Mutating Converter: Canonical TranscriptionResult v1.0.0 -> Canonical Music IR v1.0.0.
 *
 * Guarantees:
 * - Never mutates the original TranscriptionResult input.
 * - Preserves `source_note_id`, `source_segment_id`, `pitch_midi`, `onset`/`offset`/`duration`,
 *   `confidence` (when present), and full audio/model provenance.
 * - NEVER fabricates `velocity` or `sustain_pedal` events when the transcription model
 *   did not output them — records explicit structured conversion warnings instead.
 * - Produces deterministic sorted note and control-event order for reproducible hashing & diffs.
 */

import {
  computeMinimumDocumentDurationTicks,
  roundSeconds,
  secondsRangeToTickRange,
  secondsToTicks,
  ticksToSeconds,
} from './timeline.js';
import {
  DEFAULT_MUSIC_IR_PPQ,
  DEFAULT_TEMPO_BPM,
  DEFAULT_TIME_SIGNATURE_DENOMINATOR,
  DEFAULT_TIME_SIGNATURE_NUMERATOR,
  MAX_MIDI_PITCH,
  MIN_MIDI_PITCH,
  MUSIC_IR_SCHEMA_VERSION,
  type MusicIrControlEvent,
  type MusicIrInstrumentType,
  type MusicIrKeySignatureEvent,
  type MusicIrNoteEvent,
  type MusicIrScoreDocument,
  type MusicIrTempoEvent,
  type MusicIrTimeSignatureEvent,
  type MusicIrTrack,
  type TranscriptionResultInput,
} from './types.js';

export interface ConvertTranscriptionToMusicIrOptions {
  scoreId: string;
  workspaceId: string;
  projectId: string;
  title: string;
  revisionId?: string | null;
  parentRevisionId?: string | null;
  transcriptionJobId?: string;
  transcriptionOutputSha256?: string | null;
  ppq?: number;
  tempoMap?: MusicIrTempoEvent[];
  timeSignatureMap?: MusicIrTimeSignatureEvent[];
  keySignatureMap?: MusicIrKeySignatureEvent[];
  convertedAt?: string;
}

export interface TranscriptionConversionOutput {
  document: MusicIrScoreDocument;
  warnings: string[];
  stats: {
    inputNoteCount: number;
    convertedNoteCount: number;
    skippedNoteCount: number;
    clampedShortNoteCount: number;
    convertedPedalEventCount: number;
  };
}

function normalizeInstrumentType(raw: string): MusicIrInstrumentType {
  const lower = raw.toLowerCase();
  if (
    lower === 'piano' ||
    lower === 'electric_piano' ||
    lower === 'guitar' ||
    lower === 'vocals' ||
    lower === 'drums' ||
    lower === 'bass' ||
    lower === 'strings' ||
    lower === 'other'
  ) {
    return lower;
  }
  return 'other';
}

function sortNotesDeterministic(notes: MusicIrNoteEvent[]): MusicIrNoteEvent[] {
  return [...notes].sort((a, b) => {
    if (a.onset_ticks !== b.onset_ticks) return a.onset_ticks - b.onset_ticks;
    if (a.pitch_midi !== b.pitch_midi) return a.pitch_midi - b.pitch_midi;
    if (a.duration_ticks !== b.duration_ticks) return a.duration_ticks - b.duration_ticks;
    return a.note_id.localeCompare(b.note_id);
  });
}

function sortControlEventsDeterministic(events: MusicIrControlEvent[]): MusicIrControlEvent[] {
  return [...events].sort((a, b) => {
    if (a.tick !== b.tick) return a.tick - b.tick;
    return a.event_id.localeCompare(b.event_id);
  });
}

/**
 * Helper to create a valid, empty piano Music IR v1.0.0 score document.
 */
export function createEmptyPianoScore(params: {
  scoreId: string;
  workspaceId: string;
  projectId: string;
  title: string;
  revisionId?: string | null;
  parentRevisionId?: string | null;
  ppq?: number;
  tempoBpm?: number;
  timeSignature?: { numerator: number; denominator: number };
  nowIso?: string;
}): MusicIrScoreDocument {
  const now = params.nowIso ?? new Date().toISOString();
  const ppq = params.ppq ?? DEFAULT_MUSIC_IR_PPQ;
  const bpm = params.tempoBpm ?? DEFAULT_TEMPO_BPM;
  const num = params.timeSignature?.numerator ?? DEFAULT_TIME_SIGNATURE_NUMERATOR;
  const den = params.timeSignature?.denominator ?? DEFAULT_TIME_SIGNATURE_DENOMINATOR;

  return {
    score_id: params.scoreId,
    workspace_id: params.workspaceId,
    project_id: params.projectId,
    title: params.title,
    schema_version: MUSIC_IR_SCHEMA_VERSION,
    revision_id: params.revisionId ?? null,
    parent_revision_id: params.parentRevisionId ?? null,
    ppq,
    duration_ticks: 0,
    duration_seconds: 0,
    tempo_map: [{ tick: 0, bpm, source: 'default' }],
    time_signature_map: [{ tick: 0, numerator: num, denominator: den }],
    key_signature_map: [],
    tracks: [
      {
        track_id: 'trk_piano_0',
        name: 'Piano',
        instrument_type: 'piano',
        instrument_program: 0,
        channel: 0,
        volume: 1.0,
        pan: 0.0,
        mute: false,
        solo: false,
        notes: [],
        control_events: [],
      },
    ],
    metadata: {},
    source_provenance: {
      source_type: 'MANUAL_COMPOSITION',
      transcription_job_id: null,
      transcription_output_sha256: null,
      provider_id: null,
      model_id: null,
      model_version: null,
      preprocessing_profile_id: null,
      preprocessing_profile_version: null,
      source_audio_sha256: null,
      processed_audio_sha256: null,
      result_schema_version: null,
      is_mock_output: false,
      converted_at: now,
      conversion_warnings: [],
    },
    created_at: now,
    updated_at: now,
  };
}

/**
 * Pure converter transforming an immutable Phase 05.3 `TranscriptionResult` into a
 * Canonical Music IR v1.0.0 `MusicIrScoreDocument`.
 */
export function convertTranscriptionResultToMusicIr(
  result: TranscriptionResultInput,
  options: ConvertTranscriptionToMusicIrOptions,
): TranscriptionConversionOutput {
  const convertedAt = options.convertedAt ?? new Date().toISOString();
  const ppq = options.ppq ?? DEFAULT_MUSIC_IR_PPQ;

  const warnings: string[] = [];
  const usedDefaultTempo = !options.tempoMap || options.tempoMap.length === 0;
  const usedDefaultTimeSig = !options.timeSignatureMap || options.timeSignatureMap.length === 0;

  const tempoMap: MusicIrTempoEvent[] = usedDefaultTempo
    ? [{ tick: 0, bpm: DEFAULT_TEMPO_BPM, source: 'default_assumed' }]
    : options.tempoMap!.map((e) => ({ ...e }));
  const timeSignatureMap: MusicIrTimeSignatureEvent[] = usedDefaultTimeSig
    ? [
        {
          tick: 0,
          numerator: DEFAULT_TIME_SIGNATURE_NUMERATOR,
          denominator: DEFAULT_TIME_SIGNATURE_DENOMINATOR,
        },
      ]
    : options.timeSignatureMap!.map((e) => ({ ...e }));
  const keySignatureMap: MusicIrKeySignatureEvent[] = (options.keySignatureMap ?? []).map((e) => ({
    ...e,
  }));

  if (usedDefaultTempo) {
    warnings.push(
      `DEFAULT_TEMPO_ASSUMED: Transcription result did not include beat/tempo estimation; defaulted to ${DEFAULT_TEMPO_BPM} BPM.`,
    );
  }
  if (usedDefaultTimeSig) {
    warnings.push(
      `DEFAULT_TIME_SIGNATURE_ASSUMED: Defaulted time signature to ${DEFAULT_TIME_SIGNATURE_NUMERATOR}/${DEFAULT_TIME_SIGNATURE_DENOMINATOR}.`,
    );
  }

  let inputNoteCount = 0;
  let convertedNoteCount = 0;
  let skippedNoteCount = 0;
  let clampedShortNoteCount = 0;
  let convertedPedalEventCount = 0;
  let anyNullVelocity = false;
  let anyNonNullVelocity = false;

  const usedNoteIds = new Set<string>();
  const tracks: MusicIrTrack[] = [];

  for (const srcTrack of result.tracks) {
    const instrumentType = normalizeInstrumentType(srcTrack.instrument);
    const trackId = `trk_${instrumentType}_${srcTrack.track_index}`;
    const convertedNotes: MusicIrNoteEvent[] = [];

    srcTrack.notes.forEach((srcNote, idx) => {
      inputNoteCount += 1;

      // Skip invalid pitches or invalid temporal spans cleanly with warning (never crash!)
      if (
        !Number.isInteger(srcNote.midi_pitch) ||
        srcNote.midi_pitch < MIN_MIDI_PITCH ||
        srcNote.midi_pitch > MAX_MIDI_PITCH
      ) {
        skippedNoteCount += 1;
        warnings.push(
          `SKIPPED_INVALID_PITCH: Skipped note index ${idx} in track ${srcTrack.track_index} (midi_pitch=${String(srcNote.midi_pitch)}).`,
        );
        return;
      }

      const onsetSec =
        srcNote.onset_seconds !== null && srcNote.onset_seconds !== undefined
          ? srcNote.onset_seconds
          : srcNote.onset_ms / 1000.0;
      const offsetSec =
        srcNote.offset_seconds !== null && srcNote.offset_seconds !== undefined
          ? srcNote.offset_seconds
          : srcNote.offset_ms / 1000.0;

      if (!Number.isFinite(onsetSec) || !Number.isFinite(offsetSec) || onsetSec < 0 || offsetSec <= onsetSec) {
        skippedNoteCount += 1;
        warnings.push(
          `SKIPPED_INVALID_TIMING: Skipped note index ${idx} in track ${srcTrack.track_index} (onset=${onsetSec}s, offset=${offsetSec}s).`,
        );
        return;
      }

      const { onsetTicks, durationTicks, clampedMinDuration } = secondsRangeToTickRange(
        onsetSec,
        offsetSec,
        ppq,
        tempoMap,
      );
      if (clampedMinDuration) {
        clampedShortNoteCount += 1;
      }

      // Preserve exact source_note_id, guaranteeing uniqueness across tracks
      const rawSourceNoteId =
        srcNote.note_id && srcNote.note_id.trim().length > 0
          ? srcNote.note_id.trim()
          : `src_t${srcTrack.track_index}_n${String(idx + 1).padStart(5, '0')}`;

      let noteId = `ir_${rawSourceNoteId}`;
      let collisionSuffix = 2;
      while (usedNoteIds.has(noteId)) {
        noteId = `ir_${rawSourceNoteId}_${collisionSuffix}`;
        collisionSuffix += 1;
      }
      usedNoteIds.add(noteId);

      // Strictly preserve nullable velocity (NEVER fabricate!)
      const velocity =
        srcNote.velocity !== null &&
        srcNote.velocity !== undefined &&
        Number.isInteger(srcNote.velocity) &&
        srcNote.velocity >= 1 &&
        srcNote.velocity <= 127
          ? srcNote.velocity
          : null;
      if (velocity === null) {
        anyNullVelocity = true;
      } else {
        anyNonNullVelocity = true;
      }

      const confidence =
        srcNote.confidence !== null &&
        srcNote.confidence !== undefined &&
        Number.isFinite(srcNote.confidence) &&
        srcNote.confidence >= 0 &&
        srcNote.confidence <= 1
          ? srcNote.confidence
          : null;

      const staff = srcNote.staff === 1 || srcNote.staff === 2 ? srcNote.staff : null;

      convertedNotes.push({
        note_id: noteId,
        pitch_midi: srcNote.midi_pitch,
        onset_ticks: onsetTicks,
        duration_ticks: durationTicks,
        onset_seconds: roundSeconds(onsetSec),
        duration_seconds: roundSeconds(offsetSec - onsetSec),
        velocity,
        release_velocity: null,
        confidence,
        source_note_id: rawSourceNoteId,
        source_segment_id: srcNote.source_segment_id ?? null,
        hand: srcNote.hand ?? null,
        staff,
        voice: null,
        articulations: [],
        metadata: {},
      });
      convertedNoteCount += 1;
    });

    // Convert genuine pedal events only if provided by the transcription model (never fabricate!)
    const controlEvents: MusicIrControlEvent[] = [];
    srcTrack.pedal_events.forEach((pedal, pIdx) => {
      if (pedal.pedal_type !== 'sustain') {
        warnings.push(
          `UNMAPPED_PEDAL_TYPE: Pedal event ${pIdx} type '${pedal.pedal_type}' mapped to generic midi_cc.`,
        );
      }
      const onsetSec = Math.max(0, pedal.onset_ms / 1000.0);
      const offsetSec = Math.max(onsetSec, pedal.offset_ms / 1000.0);
      const onsetTick = secondsToTicks(onsetSec, ppq, tempoMap);
      const offsetTick = Math.max(onsetTick + 1, secondsToTicks(offsetSec, ppq, tempoMap));
      const clampedVal = Math.max(0, Math.min(127, Math.round(pedal.value)));

      const ccNum = pedal.pedal_type === 'sustain' ? 64 : pedal.pedal_type === 'soft' ? 67 : 66;
      const evtType = pedal.pedal_type === 'sustain' ? 'sustain_pedal' : 'midi_cc';

      controlEvents.push({
        event_id: `ctrl_${srcTrack.track_index}_p${pIdx}_on`,
        type: evtType,
        tick: onsetTick,
        value: clampedVal,
        controller_number: ccNum,
        time_seconds: roundSeconds(onsetSec),
        source: 'ai_transcription',
      });
      controlEvents.push({
        event_id: `ctrl_${srcTrack.track_index}_p${pIdx}_off`,
        type: evtType,
        tick: offsetTick,
        value: 0,
        controller_number: ccNum,
        time_seconds: roundSeconds(offsetSec),
        source: 'ai_transcription',
      });
      convertedPedalEventCount += 1;
    });

    tracks.push({
      track_id: trackId,
      name: srcTrack.name || 'Piano',
      instrument_type: instrumentType,
      instrument_program: instrumentType === 'electric_piano' ? 4 : 0,
      channel: Math.min(15, Math.max(0, srcTrack.track_index)),
      volume: 1.0,
      pan: 0.0,
      mute: false,
      solo: false,
      notes: sortNotesDeterministic(convertedNotes),
      control_events: sortControlEventsDeterministic(controlEvents),
    });
  }

  if (clampedShortNoteCount > 0) {
    warnings.push(
      `SHORT_NOTES_CLAMPED_TO_MIN_TICK: ${clampedShortNoteCount} ultra-short note(s) were clamped to minimum duration of 1 tick at ${ppq} PPQ.`,
    );
  }
  if (convertedNoteCount === 0) {
    warnings.push('EMPTY_TRANSCRIPTION_SCORE: Transcription contained zero convertible notes.');
  } else if (anyNullVelocity && !anyNonNullVelocity) {
    warnings.push(
      'VELOCITY_NOT_PROVIDED_BY_TRANSCRIPTION: Note velocity remains null (not fabricated).',
    );
  } else if (anyNullVelocity) {
    warnings.push(
      'PARTIAL_VELOCITY_MISSING: Some transcribed notes had null velocity and were preserved as null.',
    );
  }
  if (convertedPedalEventCount === 0) {
    warnings.push(
      'PEDAL_EVENTS_NOT_PROVIDED_BY_TRANSCRIPTION: Sustain pedal events remain empty (not fabricated).',
    );
  }

  // Carry forward relevant upstream warnings without mutating original array
  for (const upstreamWarn of result.warnings) {
    if (!warnings.includes(upstreamWarn)) {
      warnings.push(upstreamWarn);
    }
  }

  const audioDurationTicks = secondsToTicks(result.audio_duration_ms / 1000.0, ppq, tempoMap);
  const contentEndTicks = computeMinimumDocumentDurationTicks({ tracks });
  const durationTicks = Math.max(audioDurationTicks, contentEndTicks);
  const durationSeconds = Math.max(
    roundSeconds(result.audio_duration_ms / 1000.0),
    ticksToSeconds(durationTicks, ppq, tempoMap),
  );

  const document: MusicIrScoreDocument = {
    score_id: options.scoreId,
    workspace_id: options.workspaceId,
    project_id: options.projectId,
    title: options.title,
    schema_version: MUSIC_IR_SCHEMA_VERSION,
    revision_id: options.revisionId ?? null,
    parent_revision_id: options.parentRevisionId ?? null,
    ppq,
    duration_ticks: durationTicks,
    duration_seconds: durationSeconds,
    tempo_map: tempoMap,
    time_signature_map: timeSignatureMap,
    key_signature_map: keySignatureMap,
    tracks,
    metadata: {},
    source_provenance: {
      source_type: 'AI_TRANSCRIPTION',
      transcription_job_id: options.transcriptionJobId ?? result.job_id,
      transcription_output_sha256: options.transcriptionOutputSha256 ?? null,
      provider_id: result.provider_id,
      model_id: result.model_id,
      model_version: result.model_version,
      preprocessing_profile_id: result.processing_metadata.preprocessing_profile_id ?? null,
      preprocessing_profile_version:
        result.processing_metadata.preprocessing_profile_version ?? null,
      source_audio_sha256:
        result.processing_metadata.source_audio_sha256 ?? result.processing_metadata.audio_sha256,
      processed_audio_sha256: result.processing_metadata.processed_audio_sha256 ?? null,
      result_schema_version: result.result_schema_version,
      is_mock_output: result.processing_metadata.is_mock_output,
      converted_at: convertedAt,
      conversion_warnings: [...warnings],
    },
    created_at: convertedAt,
    updated_at: convertedAt,
  };

  return {
    document,
    warnings,
    stats: {
      inputNoteCount,
      convertedNoteCount,
      skippedNoteCount,
      clampedShortNoteCount,
      convertedPedalEventCount,
    },
  };
}
