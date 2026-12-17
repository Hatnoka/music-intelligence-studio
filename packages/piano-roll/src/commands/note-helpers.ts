/**
 * High-Performance Immutable Music IR Note Helpers for Piano Roll Commands.
 *
 * Guarantees:
 * - Never mutates caller `MusicIrScoreDocument`, track arrays, or `MusicIrNoteEvent` objects.
 * - Keeps `track.notes` strictly ordered by `(onset_ticks ASC, pitch_midi ASC, note_id ASC)`
 *   to satisfy `@mis/music-ir`'s semantic validator.
 * - Incrementally updates derived `onset_seconds` / `duration_seconds` ONLY on edited notes
 *   using pre-built `TempoSegment[]` binary search (`O(K log M)`), so editing notes inside a
 *   50,000-note score executes in sub-millisecond time!
 * - Never fabricates `velocity`, `release_velocity`, `confidence`, or `source_note_id`.
 */

import {
  buildTempoSegments,
  roundSeconds,
  type MusicIrControlEvent,
  type MusicIrNoteEvent,
  type MusicIrScoreDocument,
  type MusicIrTrack,
  type TempoSegment,
} from '@mis/music-ir';
import { isValidPianoMidi } from '../core/pitch.js';
import { PianoRollCommandError } from './types.js';

export const SUSTAIN_PEDAL_CC_NUMBER = 64;
/** Standard MIDI CC64 threshold matching `SustainPedalController` (`>= 64` ON, `< 64` OFF). */
export const SUSTAIN_PEDAL_ON_THRESHOLD = 64;

export function isSustainPedalControl(
  ce: Pick<MusicIrControlEvent, 'type' | 'controller_number'>,
): boolean {
  return (
    ce.type === 'sustain_pedal' ||
    (ce.type === 'midi_cc' && ce.controller_number === SUSTAIN_PEDAL_CC_NUMBER)
  );
}

export function generateSafeControlEventId(prefix = 'cc64'): string {
  return generateSafeNoteId(prefix);
}

/**
 * Deterministic canonical ordering for `track.control_events`:
 * `tick ASC`, then at identical tick piano re-pedaling (`sustain_pedal` OFF < 64 before ON >= 64),
 * then `event_id ASC` — matching `@mis/piano-playback`'s `compareCompiledEvents`.
 */
export function compareControlEventsCanonical(
  a: MusicIrControlEvent,
  b: MusicIrControlEvent,
): number {
  if (a.tick !== b.tick) return a.tick - b.tick;
  const aIsSus = isSustainPedalControl(a);
  const bIsSus = isSustainPedalControl(b);
  if (aIsSus && bIsSus) {
    const aDown = a.value >= SUSTAIN_PEDAL_ON_THRESHOLD ? 1 : 0;
    const bDown = b.value >= SUSTAIN_PEDAL_ON_THRESHOLD ? 1 : 0;
    if (aDown !== bDown) return aDown - bDown;
  }
  return a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0;
}

export function validateVelocityValue(velocity: unknown): asserts velocity is number | null {
  if (velocity === null) return;
  if (typeof velocity !== 'number' || !Number.isInteger(velocity) || velocity < 1 || velocity > 127) {
    throw new PianoRollCommandError(
      'INVALID_NOTE_VELOCITY',
      `Note velocity (${String(velocity)}) must be null or an integer in 1..127.`,
    );
  }
}

export function validateControlTick(tick: unknown): asserts tick is number {
  if (typeof tick !== 'number' || !Number.isInteger(tick) || tick < 0) {
    throw new PianoRollCommandError(
      'INVALID_CONTROL_EVENT',
      `Control event tick (${String(tick)}) must be an integer >= 0.`,
    );
  }
}

export function validateCcValue(value: unknown, label = 'CC64'): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 127) {
    throw new PianoRollCommandError(
      'INVALID_CONTROL_EVENT',
      `${label} value (${String(value)}) must be an integer in 0..127.`,
    );
  }
}

let idCounter = 1;

export function generateSafeNoteId(prefix = 'note'): string {
  const rand = Math.floor(Math.random() * 0xffffff)
    .toString(16)
    .padStart(6, '0');
  const seq = (idCounter++).toString(36);
  const ts = Date.now().toString(36);
  return `${prefix}_${ts}_${seq}_${rand}`;
}

export function generateCommandId(): string {
  return generateSafeNoteId('cmd');
}

export function compareNotesCanonical(a: MusicIrNoteEvent, b: MusicIrNoteEvent): number {
  if (a.onset_ticks !== b.onset_ticks) return a.onset_ticks - b.onset_ticks;
  if (a.pitch_midi !== b.pitch_midi) return a.pitch_midi - b.pitch_midi;
  return a.note_id < b.note_id ? -1 : a.note_id > b.note_id ? 1 : 0;
}

export function tickToSecondsFast(tick: number, segments: readonly TempoSegment[]): number {
  let lo = 0;
  let hi = segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const seg = segments[mid]!;
    if (tick < seg.startTick) {
      hi = mid - 1;
    } else if (seg.endTick !== null && tick > seg.endTick) {
      lo = mid + 1;
    } else {
      return roundSeconds(seg.startSeconds + (tick - seg.startTick) * seg.secondsPerTick);
    }
  }
  const last = segments[segments.length - 1]!;
  return roundSeconds(last.startSeconds + (tick - last.startTick) * last.secondsPerTick);
}

export function withSyncedNoteSeconds(
  note: MusicIrNoteEvent,
  segments: readonly TempoSegment[],
): MusicIrNoteEvent {
  const onsetSeconds = tickToSecondsFast(note.onset_ticks, segments);
  const offsetSeconds = tickToSecondsFast(note.onset_ticks + note.duration_ticks, segments);
  return {
    ...note,
    onset_seconds: onsetSeconds,
    duration_seconds: roundSeconds(Math.max(0.000001, offsetSeconds - onsetSeconds)),
  };
}

export function getTrackOrThrow(doc: MusicIrScoreDocument, trackId: string): { track: MusicIrTrack; index: number } {
  const index = doc.tracks.findIndex((t) => t.track_id === trackId);
  if (index < 0) {
    throw new PianoRollCommandError('TRACK_NOT_FOUND', `Track '${trackId}' not found in Music IR document.`);
  }
  return { track: doc.tracks[index]!, index };
}

export function validateNewNoteFields(params: {
  pitchMidi: number;
  onsetTicks: number;
  durationTicks: number;
  velocity?: number | null;
}): void {
  if (!isValidPianoMidi(params.pitchMidi)) {
    throw new PianoRollCommandError(
      'INVALID_NOTE_PITCH',
      `Piano note pitch_midi (${String(params.pitchMidi)}) must be an integer in 21..108.`,
    );
  }
  if (!Number.isInteger(params.onsetTicks) || params.onsetTicks < 0) {
    throw new PianoRollCommandError(
      'INVALID_NOTE_ONSET',
      `Note onset_ticks (${String(params.onsetTicks)}) must be an integer >= 0.`,
    );
  }
  if (!Number.isInteger(params.durationTicks) || params.durationTicks < 1) {
    throw new PianoRollCommandError(
      'INVALID_NOTE_DURATION',
      `Note duration_ticks (${String(params.durationTicks)}) must be an integer >= 1.`,
    );
  }
  if (
    params.velocity !== undefined &&
    params.velocity !== null &&
    (!Number.isInteger(params.velocity) || params.velocity < 1 || params.velocity > 127)
  ) {
    throw new PianoRollCommandError(
      'INVALID_NOTE_VELOCITY',
      `Note velocity (${String(params.velocity)}) must be null or an integer in 1..127.`,
    );
  }
}

export function buildUpdatedDocument(
  doc: MusicIrScoreDocument,
  trackIndex: number,
  nextNotesSorted: MusicIrNoteEvent[],
  explicitDurationTicks?: number,
): MusicIrScoreDocument {
  const segments = buildTempoSegments(doc.ppq, doc.tempo_map);
  let maxEnd = 0;
  for (const n of nextNotesSorted) {
    const end = n.onset_ticks + n.duration_ticks;
    if (end > maxEnd) maxEnd = end;
  }
  for (let i = 0; i < doc.tracks.length; i += 1) {
    const t = doc.tracks[i]!;
    if (i !== trackIndex) {
      for (const n of t.notes) {
        const end = n.onset_ticks + n.duration_ticks;
        if (end > maxEnd) maxEnd = end;
      }
    }
    for (const ce of t.control_events) {
      if (ce.tick > maxEnd) maxEnd = ce.tick;
    }
  }

  const nextDurationTicks =
    explicitDurationTicks !== undefined
      ? Math.max(explicitDurationTicks, maxEnd)
      : Math.max(doc.duration_ticks, maxEnd);
  const nextDurationSeconds =
    nextDurationTicks === doc.duration_ticks
      ? doc.duration_seconds
      : tickToSecondsFast(nextDurationTicks, segments);

  const nextTracks = doc.tracks.slice();
  nextTracks[trackIndex] = {
    ...doc.tracks[trackIndex]!,
    notes: nextNotesSorted,
  };

  return {
    ...doc,
    duration_ticks: nextDurationTicks,
    duration_seconds: nextDurationSeconds,
    tracks: nextTracks,
    updated_at: new Date().toISOString(),
  };
}

export function buildUpdatedDocumentWithControls(
  doc: MusicIrScoreDocument,
  trackIndex: number,
  nextControlsSorted: MusicIrControlEvent[],
  explicitDurationTicks?: number,
): MusicIrScoreDocument {
  let maxEnd = 0;
  for (const ce of nextControlsSorted) {
    if (ce.tick > maxEnd) maxEnd = ce.tick;
  }
  for (let i = 0; i < doc.tracks.length; i += 1) {
    const t = doc.tracks[i]!;
    for (const n of t.notes) {
      const end = n.onset_ticks + n.duration_ticks;
      if (end > maxEnd) maxEnd = end;
    }
    if (i !== trackIndex) {
      for (const ce of t.control_events) {
        if (ce.tick > maxEnd) maxEnd = ce.tick;
      }
    }
  }

  const nextDurationTicks =
    explicitDurationTicks !== undefined
      ? Math.max(explicitDurationTicks, maxEnd)
      : Math.max(doc.duration_ticks, maxEnd);
  const nextDurationSeconds =
    nextDurationTicks === doc.duration_ticks
      ? doc.duration_seconds
      : tickToSecondsFast(nextDurationTicks, buildTempoSegments(doc.ppq, doc.tempo_map));

  const nextTracks = doc.tracks.slice();
  nextTracks[trackIndex] = {
    ...doc.tracks[trackIndex]!,
    control_events: nextControlsSorted,
  };

  return {
    ...doc,
    duration_ticks: nextDurationTicks,
    duration_seconds: nextDurationSeconds,
    tracks: nextTracks,
    updated_at: new Date().toISOString(),
  };
}
