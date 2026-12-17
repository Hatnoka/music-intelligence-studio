/**
 * Canonical Music Intermediate Representation (Music IR) v1.0.0 — Core Domain Types.
 *
 * Design invariants:
 * - Zero framework dependencies (no React, Next.js, NestJS, Prisma, or Python runtime).
 * - Model-independent: never depends on Spotify Basic Pitch or any single AI model.
 * - Integer musical ticks (`ppq`, default 480) are the canonical musical timeline coordinate;
 *   seconds (`onset_seconds`, `duration_seconds`, `duration_seconds` on document) are derived/cached
 *   for audio synchronization and provenance without introducing floating-point editing drift.
 * - Nullable musical attributes (`velocity`, `release_velocity`, `confidence`) are NEVER fabricated.
 */

export const MUSIC_IR_SCHEMA_VERSION = '1.0.0' as const;
export const SUPPORTED_MUSIC_IR_SCHEMA_VERSIONS = [MUSIC_IR_SCHEMA_VERSION] as const;

/**
 * Standard musical resolution: 480 Pulses Per Quarter note (PPQ).
 * Divisible cleanly by 2, 3, 4, 5, 6, 8, 10, 12, 16, 24, 32, 48, 64, 96, 120, 160, 240, 480
 * — exact representation for straight subdivisions, triplets, quintuplets, and 64th notes,
 * and natively compatible with Standard MIDI Files (SMF).
 */
export const DEFAULT_MUSIC_IR_PPQ = 480;
export const DEFAULT_TEMPO_BPM = 120;
export const DEFAULT_TIME_SIGNATURE_NUMERATOR = 4;
export const DEFAULT_TIME_SIGNATURE_DENOMINATOR = 4;

export const MIN_PPQ = 24;
export const MAX_PPQ = 15_360;
export const MIN_MIDI_PITCH = 0;
export const MAX_MIDI_PITCH = 127;
export const PIANO_MIN_MIDI_PITCH = 21; // A0
export const PIANO_MAX_MIDI_PITCH = 108; // C8
export const MIN_TEMPO_BPM = 10;
export const MAX_TEMPO_BPM = 999;
export const MAX_MUSIC_IR_DOCUMENT_BYTES = 10 * 1024 * 1024; // 10 MiB hard safety ceiling
export const MAX_NOTES_PER_SCORE_DEFAULT = 250_000;
export const MAX_TRACKS_PER_SCORE_DEFAULT = 64;

export type MusicIrSchemaVersion = typeof MUSIC_IR_SCHEMA_VERSION;

export type MusicIrInstrumentType =
  | 'piano'
  | 'electric_piano'
  | 'guitar'
  | 'vocals'
  | 'drums'
  | 'bass'
  | 'strings'
  | 'other';

export type MusicIrKeyMode = 'major' | 'minor';

export type MusicIrArticulation =
  | 'staccato'
  | 'tenuto'
  | 'accent'
  | 'marcato'
  | 'legato'
  | 'fermata'
  | 'grace_note';

export type MusicIrControlEventType =
  | 'sustain_pedal' // MIDI CC64 (0..127)
  | 'volume' // MIDI CC7 (0..127)
  | 'expression' // MIDI CC11 (0..127)
  | 'pitch_bend' // 14-bit signed (-8192..8191)
  | 'midi_cc'; // Extensible generic MIDI CC (controller_number 0..127, value 0..127)

export interface MusicIrTempoEvent {
  /** Absolute musical tick (>= 0, integer). First event MUST be at tick 0. */
  tick: number;
  /** Quarter-note beats per minute (> 0, finite). */
  bpm: number;
  /** Optional origin indicator (e.g., 'default', 'user', 'beat_tracker'). */
  source?: string | null;
}

export interface MusicIrTimeSignatureEvent {
  /** Absolute musical tick (>= 0, integer). First event MUST be at tick 0. */
  tick: number;
  /** Top number of time signature (e.g. 4 in 4/4, 3 in 3/4, 6 in 6/8). */
  numerator: number;
  /** Bottom note value power of two (1, 2, 4, 8, 16, 32, 64). */
  denominator: number;
}

export interface MusicIrKeySignatureEvent {
  /** Absolute musical tick (>= 0, integer). */
  tick: number;
  /** Circle-of-fifths offset (-7 flats .. 0 C major/A minor .. +7 sharps). */
  fifths: number;
  mode: MusicIrKeyMode;
}

export interface MusicIrControlEvent {
  event_id: string;
  type: MusicIrControlEventType;
  /** Absolute musical tick (>= 0, integer). */
  tick: number;
  /** CC value (0..127) or pitch_bend (-8192..8191). */
  value: number;
  /** Required for `midi_cc`; canonical default for named CCs (64, 7, 11). */
  controller_number?: number | null;
  /** Cached real-time position in seconds derived from tick + tempo_map. */
  time_seconds?: number | null;
  source?: string | null;
  metadata?: Record<string, unknown>;
}

export interface MusicIrNoteEvent {
  note_id: string;
  /** Standard MIDI pitch (0..127; acoustic piano is 21..108). */
  pitch_midi: number;
  /** Canonical musical onset in integer ticks (>= 0). */
  onset_ticks: number;
  /** Canonical musical duration in integer ticks (>= 1). */
  duration_ticks: number;
  /** Derived/cached real-time onset in seconds for audio sync & provenance. */
  onset_seconds: number | null;
  /** Derived/cached real-time duration in seconds for audio sync & provenance. */
  duration_seconds: number | null;
  /** Key-on velocity (1..127) when known; strictly null when unavailable (never fabricated). */
  velocity: number | null;
  /** Key-off release velocity (0..127) when known; strictly null when unavailable. */
  release_velocity: number | null;
  /** Model confidence score (0.0..1.0) when transcribed; strictly null when unavailable. */
  confidence: number | null;
  /** Preserved note identifier from original immutable TranscriptionResult (null for manual notes). */
  source_note_id: string | null;
  /** Preserved segment identifier from segmented AI transcription (null if unsegmented/manual). */
  source_segment_id: string | null;
  /** Optional piano hand / staff hints for future notation & piano roll separation. */
  hand?: 'left' | 'right' | null;
  staff?: 1 | 2 | null;
  voice?: number | null;
  articulations?: MusicIrArticulation[];
  metadata?: Record<string, unknown>;
}

export interface MusicIrTrack {
  track_id: string;
  name: string;
  instrument_type: MusicIrInstrumentType;
  /** General MIDI program number (0..127; Acoustic Grand Piano = 0). */
  instrument_program: number;
  /** MIDI channel (0..15; default 0 for piano). */
  channel: number;
  /** Track mix volume (0.0..1.0). */
  volume: number;
  /** Stereo pan (-1.0 left .. 0.0 center .. +1.0 right). */
  pan: number;
  mute: boolean;
  solo: boolean;
  notes: MusicIrNoteEvent[];
  control_events: MusicIrControlEvent[];
}

export interface MusicIrScoreMetadata {
  composer?: string | null;
  arranger?: string | null;
  copyright?: string | null;
  notes?: string | null;
  tags?: string[];
  extra?: Record<string, unknown>;
}

export type MusicIrSourceType =
  | 'AI_TRANSCRIPTION'
  | 'MANUAL_COMPOSITION'
  | 'MIDI_IMPORT'
  | 'MUSICXML_IMPORT'
  | 'RESTORE';

export interface MusicIrSourceProvenance {
  source_type: MusicIrSourceType;
  transcription_job_id: string | null;
  transcription_output_sha256: string | null;
  provider_id: string | null;
  model_id: string | null;
  model_version: string | null;
  preprocessing_profile_id: string | null;
  preprocessing_profile_version: string | null;
  source_audio_sha256: string | null;
  processed_audio_sha256: string | null;
  result_schema_version: string | null;
  is_mock_output?: boolean | null;
  converted_at: string | null;
  conversion_warnings: string[];
}

export interface MusicIrScoreDocument {
  score_id: string;
  workspace_id: string;
  project_id: string;
  title: string;
  schema_version: MusicIrSchemaVersion;
  revision_id: string | null;
  parent_revision_id: string | null;
  /** Canonical Pulses Per Quarter note (integer, default 480). */
  ppq: number;
  /** Total musical length in integer ticks (>= max note end tick, >= 0). */
  duration_ticks: number;
  /** Derived/cached real-time duration in seconds (>= 0). */
  duration_seconds: number;
  tempo_map: MusicIrTempoEvent[];
  time_signature_map: MusicIrTimeSignatureEvent[];
  key_signature_map: MusicIrKeySignatureEvent[];
  tracks: MusicIrTrack[];
  metadata: MusicIrScoreMetadata;
  source_provenance: MusicIrSourceProvenance | null;
  created_at: string;
  updated_at: string;
}

/**
 * Provider-independent mirror of Canonical Transcription Result v1.0.0
 * consumed by `convertTranscriptionResultToMusicIr` without importing NestJS or Python types.
 */
export interface TranscriptionResultNoteInput {
  note_id?: string | null;
  onset_ms: number;
  offset_ms: number;
  onset_seconds?: number | null;
  offset_seconds?: number | null;
  duration_seconds?: number | null;
  midi_pitch: number;
  velocity: number | null;
  confidence: number | null;
  hand?: 'left' | 'right' | null;
  staff?: number | null;
  source_segment_id?: string | null;
}

export interface TranscriptionResultPedalInput {
  pedal_type: 'sustain' | 'soft' | 'sostenuto';
  onset_ms: number;
  offset_ms: number;
  value: number;
}

export interface TranscriptionResultTrackInput {
  track_index: number;
  name: string;
  instrument: string;
  notes: TranscriptionResultNoteInput[];
  pedal_events: TranscriptionResultPedalInput[];
}

export interface TranscriptionResultInput {
  result_schema_version: string;
  time_unit: 'milliseconds';
  job_id: string;
  correlation_id: string;
  provider_id: string;
  model_id: string;
  model_version: string;
  audio_duration_ms: number;
  sample_rate_hz: number;
  channels: number;
  instrument: string;
  tracks: TranscriptionResultTrackInput[];
  processing_metadata: {
    inference_duration_ms: number;
    queue_wait_ms: number;
    device: string;
    audio_sha256: string;
    is_mock_output: boolean;
    preprocessing_profile_id?: string | null;
    preprocessing_profile_version?: string | null;
    source_audio_sha256?: string | null;
    processed_audio_sha256?: string | null;
    inference_parameters?: Record<string, unknown>;
    peak_ram_mb?: number | null;
    real_time_factor?: number | null;
    segment_count?: number;
    created_at?: string | null;
  };
  warnings: string[];
}

/** Legacy Phase 01 draft header retained only for schema migration compatibility. */
export interface MusicIrHeader {
  schemaVersion: string;
  title?: string;
  ppq: number;
}
