/**
 * Strict 3-Layer Validation Framework for Canonical Music IR v1.0.0.
 *
 * Separates validation cleanly into three orthogonal layers:
 * 1. Structural validation — schema version, byte-size bounds, required fields, types, finite numbers.
 * 2. Semantic validation — musical domain invariants (pitch, duration > 0, unique note/track IDs,
 *    tempo/time/key maps, control event bounds, deterministic ordering, timeline bounds).
 * 3. Business validation — workspace/project/score ownership alignment, operational ceilings
 *    (max notes, max tracks, max document size), and AI provenance integrity.
 */

import {
  MAX_MIDI_PITCH,
  MAX_MUSIC_IR_DOCUMENT_BYTES,
  MAX_NOTES_PER_SCORE_DEFAULT,
  MAX_PPQ,
  MAX_TEMPO_BPM,
  MAX_TRACKS_PER_SCORE_DEFAULT,
  MIN_MIDI_PITCH,
  MIN_PPQ,
  MIN_TEMPO_BPM,
  SUPPORTED_MUSIC_IR_SCHEMA_VERSIONS,
  type MusicIrArticulation,
  type MusicIrControlEventType,
  type MusicIrInstrumentType,
  type MusicIrScoreDocument,
} from './types.js';

export type ValidationLayer = 'STRUCTURAL' | 'SEMANTIC' | 'BUSINESS';

export interface MusicIrValidationIssue {
  layer: ValidationLayer;
  code: string;
  path: string;
  message: string;
}

export interface MusicIrBusinessValidationOptions {
  expectedWorkspaceId?: string;
  expectedProjectId?: string;
  expectedScoreId?: string;
  maxDocumentBytes?: number;
  maxNotesPerScore?: number;
  maxTracksPerScore?: number;
  enforcePianoOnly?: boolean;
}

export interface MusicIrValidationResult {
  valid: boolean;
  issues: MusicIrValidationIssue[];
  structuralIssues: MusicIrValidationIssue[];
  semanticIssues: MusicIrValidationIssue[];
  businessIssues: MusicIrValidationIssue[];
}

const VALID_INSTRUMENTS: ReadonlySet<string> = new Set<MusicIrInstrumentType>([
  'piano',
  'electric_piano',
  'guitar',
  'vocals',
  'drums',
  'bass',
  'strings',
  'other',
]);

const VALID_CONTROL_TYPES: ReadonlySet<string> = new Set<MusicIrControlEventType>([
  'sustain_pedal',
  'volume',
  'expression',
  'pitch_bend',
  'midi_cc',
]);

const VALID_ARTICULATIONS: ReadonlySet<string> = new Set<MusicIrArticulation>([
  'staccato',
  'tenuto',
  'accent',
  'marcato',
  'legato',
  'fermata',
  'grace_note',
]);

const VALID_KEY_MODES: ReadonlySet<string> = new Set(['major', 'minor']);
const VALID_DENOMINATORS: ReadonlySet<number> = new Set([1, 2, 4, 8, 16, 32, 64]);
const SAFE_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isFiniteInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function isIsoDateString(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 10 && !Number.isNaN(Date.parse(value));
}

function measureUtf8Bytes(input: string): number {
  return new TextEncoder().encode(input).byteLength;
}

// =============================================================================
// LAYER 1: STRUCTURAL VALIDATION
// =============================================================================

export function validateMusicIrStructural(
  input: unknown,
  opts?: { maxDocumentBytes?: number },
): MusicIrValidationIssue[] {
  const issues: MusicIrValidationIssue[] = [];
  const push = (code: string, path: string, message: string) => {
    issues.push({ layer: 'STRUCTURAL', code, path, message });
  };

  if (!isRecord(input)) {
    push('INVALID_DOCUMENT_TYPE', '$', 'Music IR document must be a JSON object.');
    return issues;
  }

  const maxBytes = opts?.maxDocumentBytes ?? MAX_MUSIC_IR_DOCUMENT_BYTES;
  let serializedLength: number;
  try {
    serializedLength = measureUtf8Bytes(JSON.stringify(input));
  } catch {
    push('UNSERIALIZABLE_DOCUMENT', '$', 'Music IR document cannot be serialized to JSON.');
    return issues;
  }
  if (serializedLength > maxBytes) {
    push(
      'DOCUMENT_TOO_LARGE',
      '$',
      `Music IR document size (${serializedLength} bytes) exceeds maximum limit (${maxBytes} bytes).`,
    );
    return issues;
  }

  // Schema version check
  if (typeof input.schema_version !== 'string') {
    push('MISSING_SCHEMA_VERSION', 'schema_version', 'schema_version must be a string.');
  } else if (
    !(SUPPORTED_MUSIC_IR_SCHEMA_VERSIONS as readonly string[]).includes(input.schema_version)
  ) {
    push(
      'UNSUPPORTED_SCHEMA_VERSION',
      'schema_version',
      `Unsupported Music IR schema_version '${input.schema_version}'. Supported: ${SUPPORTED_MUSIC_IR_SCHEMA_VERSIONS.join(', ')}.`,
    );
  }

  // Required top-level identifiers & strings
  for (const field of ['score_id', 'workspace_id', 'project_id', 'title'] as const) {
    if (!isNonEmptyString(input[field])) {
      push('REQUIRED_STRING', field, `${field} must be a non-empty string.`);
    }
  }
  if (input.revision_id !== null && input.revision_id !== undefined && !isNonEmptyString(input.revision_id)) {
    push('INVALID_FIELD_TYPE', 'revision_id', 'revision_id must be a non-empty string or null.');
  }
  if (
    input.parent_revision_id !== null &&
    input.parent_revision_id !== undefined &&
    !isNonEmptyString(input.parent_revision_id)
  ) {
    push(
      'INVALID_FIELD_TYPE',
      'parent_revision_id',
      'parent_revision_id must be a non-empty string or null.',
    );
  }
  if (!isFiniteInteger(input.ppq)) {
    push('INVALID_FIELD_TYPE', 'ppq', 'ppq must be a finite integer.');
  }
  if (!isFiniteInteger(input.duration_ticks)) {
    push('INVALID_FIELD_TYPE', 'duration_ticks', 'duration_ticks must be a finite integer.');
  }
  if (!isFiniteNumber(input.duration_seconds)) {
    push('INVALID_FIELD_TYPE', 'duration_seconds', 'duration_seconds must be a finite number.');
  }
  if (!isIsoDateString(input.created_at)) {
    push('INVALID_TIMESTAMP', 'created_at', 'created_at must be a valid ISO-8601 timestamp string.');
  }
  if (!isIsoDateString(input.updated_at)) {
    push('INVALID_TIMESTAMP', 'updated_at', 'updated_at must be a valid ISO-8601 timestamp string.');
  }
  if (!isRecord(input.metadata)) {
    push('INVALID_FIELD_TYPE', 'metadata', 'metadata must be an object.');
  }
  if (input.source_provenance !== null && !isRecord(input.source_provenance)) {
    push('INVALID_FIELD_TYPE', 'source_provenance', 'source_provenance must be an object or null.');
  }

  // Maps structural checks
  if (!Array.isArray(input.tempo_map)) {
    push('INVALID_FIELD_TYPE', 'tempo_map', 'tempo_map must be an array.');
  } else {
    input.tempo_map.forEach((evt, idx) => {
      if (!isRecord(evt)) {
        push('INVALID_TEMPO_EVENT', `tempo_map[${idx}]`, 'Tempo event must be an object.');
        return;
      }
      if (!isFiniteInteger(evt.tick)) {
        push('INVALID_FIELD_TYPE', `tempo_map[${idx}].tick`, 'Tempo tick must be an integer.');
      }
      if (!isFiniteNumber(evt.bpm)) {
        push('INVALID_FIELD_TYPE', `tempo_map[${idx}].bpm`, 'Tempo bpm must be a finite number.');
      }
    });
  }

  if (!Array.isArray(input.time_signature_map)) {
    push('INVALID_FIELD_TYPE', 'time_signature_map', 'time_signature_map must be an array.');
  } else {
    input.time_signature_map.forEach((evt, idx) => {
      if (!isRecord(evt)) {
        push(
          'INVALID_TIME_SIGNATURE_EVENT',
          `time_signature_map[${idx}]`,
          'Time signature event must be an object.',
        );
        return;
      }
      if (!isFiniteInteger(evt.tick)) {
        push('INVALID_FIELD_TYPE', `time_signature_map[${idx}].tick`, 'tick must be an integer.');
      }
      if (!isFiniteInteger(evt.numerator)) {
        push(
          'INVALID_FIELD_TYPE',
          `time_signature_map[${idx}].numerator`,
          'numerator must be an integer.',
        );
      }
      if (!isFiniteInteger(evt.denominator)) {
        push(
          'INVALID_FIELD_TYPE',
          `time_signature_map[${idx}].denominator`,
          'denominator must be an integer.',
        );
      }
    });
  }

  if (!Array.isArray(input.key_signature_map)) {
    push('INVALID_FIELD_TYPE', 'key_signature_map', 'key_signature_map must be an array.');
  } else {
    input.key_signature_map.forEach((evt, idx) => {
      if (!isRecord(evt)) {
        push(
          'INVALID_KEY_SIGNATURE_EVENT',
          `key_signature_map[${idx}]`,
          'Key signature event must be an object.',
        );
        return;
      }
      if (!isFiniteInteger(evt.tick)) {
        push('INVALID_FIELD_TYPE', `key_signature_map[${idx}].tick`, 'tick must be an integer.');
      }
      if (!isFiniteInteger(evt.fifths)) {
        push('INVALID_FIELD_TYPE', `key_signature_map[${idx}].fifths`, 'fifths must be an integer.');
      }
      if (typeof evt.mode !== 'string' || !VALID_KEY_MODES.has(evt.mode)) {
        push(
          'INVALID_KEY_MODE',
          `key_signature_map[${idx}].mode`,
          "mode must be 'major' or 'minor'.",
        );
      }
    });
  }

  // Tracks structural checks
  if (!Array.isArray(input.tracks)) {
    push('INVALID_FIELD_TYPE', 'tracks', 'tracks must be an array.');
  } else {
    input.tracks.forEach((trk, tIdx) => {
      const tp = `tracks[${tIdx}]`;
      if (!isRecord(trk)) {
        push('INVALID_TRACK', tp, 'Track must be an object.');
        return;
      }
      if (!isNonEmptyString(trk.track_id)) {
        push('INVALID_TRACK_ID', `${tp}.track_id`, 'track_id must be a non-empty string.');
      }
      if (!isNonEmptyString(trk.name)) {
        push('REQUIRED_STRING', `${tp}.name`, 'Track name must be a non-empty string.');
      }
      if (typeof trk.instrument_type !== 'string' || !VALID_INSTRUMENTS.has(trk.instrument_type)) {
        push(
          'INVALID_INSTRUMENT_TYPE',
          `${tp}.instrument_type`,
          `Unsupported instrument_type '${String(trk.instrument_type)}'.`,
        );
      }
      if (!isFiniteInteger(trk.instrument_program)) {
        push('INVALID_FIELD_TYPE', `${tp}.instrument_program`, 'instrument_program must be integer.');
      }
      if (!isFiniteInteger(trk.channel)) {
        push('INVALID_FIELD_TYPE', `${tp}.channel`, 'channel must be an integer.');
      }
      if (!isFiniteNumber(trk.volume)) {
        push('INVALID_FIELD_TYPE', `${tp}.volume`, 'volume must be a finite number.');
      }
      if (!isFiniteNumber(trk.pan)) {
        push('INVALID_FIELD_TYPE', `${tp}.pan`, 'pan must be a finite number.');
      }
      if (typeof trk.mute !== 'boolean') {
        push('INVALID_FIELD_TYPE', `${tp}.mute`, 'mute must be a boolean.');
      }
      if (typeof trk.solo !== 'boolean') {
        push('INVALID_FIELD_TYPE', `${tp}.solo`, 'solo must be a boolean.');
      }

      if (!Array.isArray(trk.notes)) {
        push('INVALID_FIELD_TYPE', `${tp}.notes`, 'Track notes must be an array.');
      } else {
        trk.notes.forEach((n, nIdx) => {
          const np = `${tp}.notes[${nIdx}]`;
          if (!isRecord(n)) {
            push('INVALID_NOTE', np, 'Note must be an object.');
            return;
          }
          if (!isNonEmptyString(n.note_id)) {
            push('INVALID_NOTE_ID', `${np}.note_id`, 'note_id must be a non-empty string.');
          }
          if (!isFiniteInteger(n.pitch_midi)) {
            push('INVALID_PITCH', `${np}.pitch_midi`, 'pitch_midi must be an integer.');
          }
          if (!isFiniteInteger(n.onset_ticks)) {
            push('INVALID_ONSET', `${np}.onset_ticks`, 'onset_ticks must be an integer.');
          }
          if (!isFiniteInteger(n.duration_ticks)) {
            push('INVALID_DURATION', `${np}.duration_ticks`, 'duration_ticks must be an integer.');
          }
          if (n.onset_seconds !== null && n.onset_seconds !== undefined && !isFiniteNumber(n.onset_seconds)) {
            push('INVALID_FIELD_TYPE', `${np}.onset_seconds`, 'onset_seconds must be finite number or null.');
          }
          if (
            n.duration_seconds !== null &&
            n.duration_seconds !== undefined &&
            !isFiniteNumber(n.duration_seconds)
          ) {
            push(
              'INVALID_FIELD_TYPE',
              `${np}.duration_seconds`,
              'duration_seconds must be finite number or null.',
            );
          }
          if (n.velocity !== null && !isFiniteInteger(n.velocity)) {
            push('INVALID_VELOCITY', `${np}.velocity`, 'velocity must be an integer or null.');
          }
          if (n.release_velocity !== null && !isFiniteInteger(n.release_velocity)) {
            push(
              'INVALID_RELEASE_VELOCITY',
              `${np}.release_velocity`,
              'release_velocity must be an integer or null.',
            );
          }
          if (n.confidence !== null && !isFiniteNumber(n.confidence)) {
            push('INVALID_CONFIDENCE', `${np}.confidence`, 'confidence must be finite number or null.');
          }
          if (
            n.source_note_id !== null &&
            n.source_note_id !== undefined &&
            !isNonEmptyString(n.source_note_id)
          ) {
            push('INVALID_FIELD_TYPE', `${np}.source_note_id`, 'source_note_id must be string or null.');
          }
          if (
            n.source_segment_id !== null &&
            n.source_segment_id !== undefined &&
            !isNonEmptyString(n.source_segment_id)
          ) {
            push(
              'INVALID_FIELD_TYPE',
              `${np}.source_segment_id`,
              'source_segment_id must be string or null.',
            );
          }
          if (n.articulations !== undefined) {
            if (!Array.isArray(n.articulations)) {
              push('INVALID_ARTICULATIONS', `${np}.articulations`, 'articulations must be an array.');
            } else {
              for (const art of n.articulations) {
                if (typeof art !== 'string' || !VALID_ARTICULATIONS.has(art)) {
                  push(
                    'INVALID_ARTICULATIONS',
                    `${np}.articulations`,
                    `Unknown articulation '${String(art)}'.`,
                  );
                }
              }
            }
          }
        });
      }

      if (!Array.isArray(trk.control_events)) {
        push('INVALID_FIELD_TYPE', `${tp}.control_events`, 'control_events must be an array.');
      } else {
        trk.control_events.forEach((ce, cIdx) => {
          const cp = `${tp}.control_events[${cIdx}]`;
          if (!isRecord(ce)) {
            push('INVALID_CONTROL_EVENT', cp, 'Control event must be an object.');
            return;
          }
          if (!isNonEmptyString(ce.event_id)) {
            push('INVALID_CONTROL_EVENT', `${cp}.event_id`, 'event_id must be a non-empty string.');
          }
          if (typeof ce.type !== 'string' || !VALID_CONTROL_TYPES.has(ce.type)) {
            push(
              'INVALID_CONTROL_EVENT',
              `${cp}.type`,
              `Unsupported control event type '${String(ce.type)}'.`,
            );
          }
          if (!isFiniteInteger(ce.tick)) {
            push('INVALID_CONTROL_EVENT', `${cp}.tick`, 'Control event tick must be an integer.');
          }
          if (!isFiniteInteger(ce.value)) {
            push('INVALID_CONTROL_EVENT', `${cp}.value`, 'Control event value must be an integer.');
          }
        });
      }
    });
  }

  return issues;
}

// =============================================================================
// LAYER 2: SEMANTIC VALIDATION (MUSICAL DOMAIN INVARIANTS)
// =============================================================================

export function validateMusicIrSemantic(doc: MusicIrScoreDocument): MusicIrValidationIssue[] {
  const issues: MusicIrValidationIssue[] = [];
  const push = (code: string, path: string, message: string) => {
    issues.push({ layer: 'SEMANTIC', code, path, message });
  };

  if (doc.ppq < MIN_PPQ || doc.ppq > MAX_PPQ) {
    push('INVALID_PPQ', 'ppq', `ppq (${doc.ppq}) must be between ${MIN_PPQ} and ${MAX_PPQ}.`);
  }
  if (doc.duration_ticks < 0) {
    push('INVALID_DURATION', 'duration_ticks', 'duration_ticks must be >= 0.');
  }
  if (doc.duration_seconds < 0) {
    push('INVALID_DURATION', 'duration_seconds', 'duration_seconds must be >= 0.');
  }

  // Tempo map invariants
  if (doc.tempo_map.length === 0) {
    push('EMPTY_TEMPO_MAP', 'tempo_map', 'tempo_map must contain at least one event at tick 0.');
  } else {
    if (doc.tempo_map[0]!.tick !== 0) {
      push('TEMPO_MAP_MUST_START_AT_ZERO', 'tempo_map[0].tick', 'First tempo event must be at tick 0.');
    }
    let prevTick = -1;
    doc.tempo_map.forEach((evt, idx) => {
      if (evt.tick < 0) {
        push('NEGATIVE_TICK', `tempo_map[${idx}].tick`, 'Tempo tick cannot be negative.');
      }
      if (evt.tick <= prevTick) {
        push(
          'UNORDERED_TEMPO_MAP',
          `tempo_map[${idx}].tick`,
          `Tempo map must be strictly ascending by tick (${evt.tick} <= ${prevTick}).`,
        );
      }
      if (evt.bpm < MIN_TEMPO_BPM || evt.bpm > MAX_TEMPO_BPM) {
        push(
          'INVALID_TEMPO_VALUE',
          `tempo_map[${idx}].bpm`,
          `Tempo BPM (${evt.bpm}) must be between ${MIN_TEMPO_BPM} and ${MAX_TEMPO_BPM}.`,
        );
      }
      prevTick = evt.tick;
    });
  }

  // Time signature map invariants
  if (doc.time_signature_map.length === 0) {
    push(
      'EMPTY_TIME_SIGNATURE_MAP',
      'time_signature_map',
      'time_signature_map must contain at least one event at tick 0.',
    );
  } else {
    if (doc.time_signature_map[0]!.tick !== 0) {
      push(
        'TIME_SIGNATURE_MUST_START_AT_ZERO',
        'time_signature_map[0].tick',
        'First time signature event must be at tick 0.',
      );
    }
    let prevTick = -1;
    doc.time_signature_map.forEach((evt, idx) => {
      if (evt.tick < 0) {
        push('NEGATIVE_TICK', `time_signature_map[${idx}].tick`, 'Time signature tick cannot be negative.');
      }
      if (evt.tick <= prevTick) {
        push(
          'UNORDERED_TIME_SIGNATURE_MAP',
          `time_signature_map[${idx}].tick`,
          `time_signature_map must be strictly ascending by tick (${evt.tick} <= ${prevTick}).`,
        );
      }
      if (evt.numerator < 1 || evt.numerator > 64) {
        push(
          'INVALID_TIME_SIGNATURE',
          `time_signature_map[${idx}].numerator`,
          `Time signature numerator (${evt.numerator}) must be between 1 and 64.`,
        );
      }
      if (!VALID_DENOMINATORS.has(evt.denominator)) {
        push(
          'INVALID_TIME_SIGNATURE',
          `time_signature_map[${idx}].denominator`,
          `Time signature denominator (${evt.denominator}) must be a power of two in {1,2,4,8,16,32,64}.`,
        );
      }
      prevTick = evt.tick;
    });
  }

  // Key signature map invariants
  let prevKeyTick = -1;
  doc.key_signature_map.forEach((evt, idx) => {
    if (evt.tick < 0) {
      push('NEGATIVE_TICK', `key_signature_map[${idx}].tick`, 'Key signature tick cannot be negative.');
    }
    if (evt.tick <= prevKeyTick) {
      push(
        'UNORDERED_KEY_SIGNATURE_MAP',
        `key_signature_map[${idx}].tick`,
        'key_signature_map must be strictly ascending by tick.',
      );
    }
    if (evt.fifths < -7 || evt.fifths > 7) {
      push(
        'INVALID_KEY_SIGNATURE',
        `key_signature_map[${idx}].fifths`,
        `Key signature fifths (${evt.fifths}) must be between -7 and +7.`,
      );
    }
    prevKeyTick = evt.tick;
  });

  // Tracks, notes, and control events invariants
  const seenTrackIds = new Set<string>();
  const seenNoteIds = new Set<string>();
  const seenControlIds = new Set<string>();

  doc.tracks.forEach((trk, tIdx) => {
    const tp = `tracks[${tIdx}]`;
    if (!SAFE_ID_REGEX.test(trk.track_id)) {
      push('INVALID_TRACK_ID', `${tp}.track_id`, `Invalid track_id format '${trk.track_id}'.`);
    }
    if (seenTrackIds.has(trk.track_id)) {
      push('DUPLICATE_TRACK_ID', `${tp}.track_id`, `Duplicate track_id '${trk.track_id}'.`);
    }
    seenTrackIds.add(trk.track_id);

    if (trk.instrument_program < 0 || trk.instrument_program > 127) {
      push('INVALID_PROGRAM', `${tp}.instrument_program`, 'instrument_program must be in 0..127.');
    }
    if (trk.channel < 0 || trk.channel > 15) {
      push('INVALID_CHANNEL', `${tp}.channel`, 'MIDI channel must be in 0..15.');
    }
    if (trk.volume < 0 || trk.volume > 1) {
      push('INVALID_VOLUME', `${tp}.volume`, 'Track volume must be in 0.0..1.0.');
    }
    if (trk.pan < -1 || trk.pan > 1) {
      push('INVALID_PAN', `${tp}.pan`, 'Track pan must be in -1.0..1.0.');
    }

    let prevOnset = -1;
    let prevPitch = -1;
    trk.notes.forEach((n, nIdx) => {
      const np = `${tp}.notes[${nIdx}]`;
      if (!SAFE_ID_REGEX.test(n.note_id)) {
        push('INVALID_NOTE_ID', `${np}.note_id`, `Invalid note_id format '${n.note_id}'.`);
      }
      if (seenNoteIds.has(n.note_id)) {
        push('DUPLICATE_NOTE_ID', `${np}.note_id`, `Duplicate note_id '${n.note_id}'.`);
      }
      seenNoteIds.add(n.note_id);

      if (n.pitch_midi < MIN_MIDI_PITCH || n.pitch_midi > MAX_MIDI_PITCH) {
        push(
          'INVALID_PITCH',
          `${np}.pitch_midi`,
          `pitch_midi (${n.pitch_midi}) must be between ${MIN_MIDI_PITCH} and ${MAX_MIDI_PITCH}.`,
        );
      }
      if (n.onset_ticks < 0) {
        push('NEGATIVE_ONSET', `${np}.onset_ticks`, 'onset_ticks must be >= 0.');
      }
      if (n.duration_ticks <= 0) {
        push('INVALID_DURATION', `${np}.duration_ticks`, 'duration_ticks must be > 0.');
      }
      if (n.onset_ticks + n.duration_ticks > doc.duration_ticks) {
        push(
          'TIMELINE_OUT_OF_BOUNDS',
          `${np}`,
          `Note end tick (${n.onset_ticks + n.duration_ticks}) exceeds document duration_ticks (${doc.duration_ticks}).`,
        );
      }
      if (n.onset_seconds !== null && n.onset_seconds < 0) {
        push('NEGATIVE_ONSET_SECONDS', `${np}.onset_seconds`, 'onset_seconds must be >= 0.');
      }
      if (n.duration_seconds !== null && n.duration_seconds <= 0) {
        push('INVALID_DURATION_SECONDS', `${np}.duration_seconds`, 'duration_seconds must be > 0.');
      }
      if (n.velocity !== null && (n.velocity < 1 || n.velocity > 127)) {
        push('INVALID_VELOCITY', `${np}.velocity`, `velocity (${n.velocity}) must be in 1..127.`);
      }
      if (n.release_velocity !== null && (n.release_velocity < 0 || n.release_velocity > 127)) {
        push(
          'INVALID_RELEASE_VELOCITY',
          `${np}.release_velocity`,
          `release_velocity (${n.release_velocity}) must be in 0..127.`,
        );
      }
      if (n.confidence !== null && (n.confidence < 0 || n.confidence > 1)) {
        push('INVALID_CONFIDENCE', `${np}.confidence`, `confidence (${n.confidence}) must be in 0..1.`);
      }
      if (n.onset_ticks < prevOnset || (n.onset_ticks === prevOnset && n.pitch_midi < prevPitch)) {
        push(
          'UNORDERED_NOTES',
          np,
          'Track notes must be deterministically ordered by (onset_ticks ASC, pitch_midi ASC).',
        );
      }
      prevOnset = n.onset_ticks;
      prevPitch = n.pitch_midi;
    });

    let prevCtrlTick = -1;
    trk.control_events.forEach((ce, cIdx) => {
      const cp = `${tp}.control_events[${cIdx}]`;
      if (!SAFE_ID_REGEX.test(ce.event_id)) {
        push('INVALID_CONTROL_EVENT', `${cp}.event_id`, `Invalid control event_id '${ce.event_id}'.`);
      }
      if (seenControlIds.has(ce.event_id)) {
        push('DUPLICATE_CONTROL_EVENT_ID', `${cp}.event_id`, `Duplicate control event_id '${ce.event_id}'.`);
      }
      seenControlIds.add(ce.event_id);

      if (ce.tick < 0) {
        push('INVALID_CONTROL_EVENT', `${cp}.tick`, 'Control event tick must be >= 0.');
      }
      if (ce.tick > doc.duration_ticks) {
        push(
          'TIMELINE_OUT_OF_BOUNDS',
          `${cp}.tick`,
          `Control event tick (${ce.tick}) exceeds document duration_ticks (${doc.duration_ticks}).`,
        );
      }
      if (ce.tick < prevCtrlTick) {
        push(
          'UNORDERED_CONTROL_EVENTS',
          cp,
          'Control events must be ordered by non-decreasing tick.',
        );
      }
      prevCtrlTick = ce.tick;

      if (ce.type === 'pitch_bend') {
        if (ce.value < -8192 || ce.value > 8191) {
          push('INVALID_CONTROL_EVENT', `${cp}.value`, 'pitch_bend value must be in -8192..8191.');
        }
      } else {
        if (ce.value < 0 || ce.value > 127) {
          push('INVALID_CONTROL_EVENT', `${cp}.value`, `${ce.type} value must be in 0..127.`);
        }
        if (ce.type === 'midi_cc') {
          if (
            ce.controller_number === null ||
            ce.controller_number === undefined ||
            !Number.isInteger(ce.controller_number) ||
            ce.controller_number < 0 ||
            ce.controller_number > 127
          ) {
            push(
              'INVALID_CONTROL_EVENT',
              `${cp}.controller_number`,
              'midi_cc events require integer controller_number in 0..127.',
            );
          }
        }
      }
    });
  });

  return issues;
}

// =============================================================================
// LAYER 3: BUSINESS VALIDATION (TENANT ALIGNMENT, LIMITS, PROVENANCE)
// =============================================================================

export function validateMusicIrBusiness(
  doc: MusicIrScoreDocument,
  options?: MusicIrBusinessValidationOptions,
): MusicIrValidationIssue[] {
  const issues: MusicIrValidationIssue[] = [];
  const push = (code: string, path: string, message: string) => {
    issues.push({ layer: 'BUSINESS', code, path, message });
  };

  if (options?.expectedWorkspaceId && doc.workspace_id !== options.expectedWorkspaceId) {
    push(
      'WORKSPACE_MISMATCH',
      'workspace_id',
      'Document workspace_id does not match the authorized workspace context.',
    );
  }
  if (options?.expectedProjectId && doc.project_id !== options.expectedProjectId) {
    push(
      'PROJECT_MISMATCH',
      'project_id',
      'Document project_id does not match the target project.',
    );
  }
  if (options?.expectedScoreId && doc.score_id !== options.expectedScoreId) {
    push('SCORE_ID_MISMATCH', 'score_id', 'Document score_id does not match the target score.');
  }

  const maxTracks = options?.maxTracksPerScore ?? MAX_TRACKS_PER_SCORE_DEFAULT;
  if (doc.tracks.length > maxTracks) {
    push(
      'TOO_MANY_TRACKS',
      'tracks',
      `Track count (${doc.tracks.length}) exceeds maximum (${maxTracks}).`,
    );
  }

  const maxNotes = options?.maxNotesPerScore ?? MAX_NOTES_PER_SCORE_DEFAULT;
  let totalNotes = 0;
  for (let i = 0; i < doc.tracks.length; i += 1) {
    const trk = doc.tracks[i]!;
    totalNotes += trk.notes.length;
    if (
      options?.enforcePianoOnly &&
      trk.instrument_type !== 'piano' &&
      trk.instrument_type !== 'electric_piano'
    ) {
      push(
        'UNSUPPORTED_INSTRUMENT_IN_PIANO_MODE',
        `tracks[${i}].instrument_type`,
        `Instrument '${trk.instrument_type}' is not allowed in piano-only mode.`,
      );
    }
  }
  if (totalNotes > maxNotes) {
    push(
      'TOO_MANY_NOTES',
      'tracks',
      `Total note count (${totalNotes}) exceeds maximum (${maxNotes}).`,
    );
  }

  if (doc.source_provenance?.source_type === 'AI_TRANSCRIPTION') {
    if (!isNonEmptyString(doc.source_provenance.transcription_job_id)) {
      push(
        'MISSING_TRANSCRIPTION_PROVENANCE',
        'source_provenance.transcription_job_id',
        'AI_TRANSCRIPTION provenance must include transcription_job_id.',
      );
    }
    if (!isNonEmptyString(doc.source_provenance.provider_id)) {
      push(
        'MISSING_TRANSCRIPTION_PROVENANCE',
        'source_provenance.provider_id',
        'AI_TRANSCRIPTION provenance must include provider_id.',
      );
    }
    if (!isNonEmptyString(doc.source_provenance.model_id)) {
      push(
        'MISSING_TRANSCRIPTION_PROVENANCE',
        'source_provenance.model_id',
        'AI_TRANSCRIPTION provenance must include model_id.',
      );
    }
    if (!isNonEmptyString(doc.source_provenance.model_version)) {
      push(
        'MISSING_TRANSCRIPTION_PROVENANCE',
        'source_provenance.model_version',
        'AI_TRANSCRIPTION provenance must include model_version.',
      );
    }
  }

  return issues;
}

// =============================================================================
// UNIFIED 3-LAYER VALIDATOR
// =============================================================================

export function validateMusicIr(
  input: unknown,
  options?: MusicIrBusinessValidationOptions,
): MusicIrValidationResult {
  const structuralIssues = validateMusicIrStructural(input, {
    maxDocumentBytes: options?.maxDocumentBytes,
  });
  if (structuralIssues.length > 0) {
    return {
      valid: false,
      issues: [...structuralIssues],
      structuralIssues,
      semanticIssues: [],
      businessIssues: [],
    };
  }

  const doc = input as MusicIrScoreDocument;
  const semanticIssues = validateMusicIrSemantic(doc);
  const businessIssues = validateMusicIrBusiness(doc, options);
  const issues = [...structuralIssues, ...semanticIssues, ...businessIssues];

  return {
    valid: issues.length === 0,
    issues,
    structuralIssues,
    semanticIssues,
    businessIssues,
  };
}
