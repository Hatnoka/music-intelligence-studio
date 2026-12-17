/**
 * Deterministic Music IR Revision Diff Engine.
 *
 * Computes structured, note-level and timeline-level differences between two immutable
 * Music IR v1.0.0 score revisions covering all required change classes:
 * - note_added, note_removed
 * - pitch_changed, onset_changed, duration_changed, velocity_changed
 * - track_changed (note moved across tracks + track-level additions/removals/updates)
 * - tempo_changed
 * - time_signature_changed
 */

import type {
  MusicIrNoteEvent,
  MusicIrScoreDocument,
  MusicIrTempoEvent,
  MusicIrTimeSignatureEvent,
} from './types.js';

export type RevisionChangeType =
  | 'note_added'
  | 'note_removed'
  | 'pitch_changed'
  | 'onset_changed'
  | 'duration_changed'
  | 'velocity_changed'
  | 'track_changed'
  | 'tempo_changed'
  | 'time_signature_changed';

export interface NoteAddedChange {
  type: 'note_added';
  track_id: string;
  note_id: string;
  note: MusicIrNoteEvent;
}

export interface NoteRemovedChange {
  type: 'note_removed';
  track_id: string;
  note_id: string;
  previous_note: MusicIrNoteEvent;
}

export interface PitchChangedChange {
  type: 'pitch_changed';
  track_id: string;
  note_id: string;
  from_pitch_midi: number;
  to_pitch_midi: number;
}

export interface OnsetChangedChange {
  type: 'onset_changed';
  track_id: string;
  note_id: string;
  from_onset_ticks: number;
  to_onset_ticks: number;
}

export interface DurationChangedChange {
  type: 'duration_changed';
  track_id: string;
  note_id: string;
  from_duration_ticks: number;
  to_duration_ticks: number;
}

export interface VelocityChangedChange {
  type: 'velocity_changed';
  track_id: string;
  note_id: string;
  from_velocity: number | null;
  to_velocity: number | null;
}

export interface TrackChangedChange {
  type: 'track_changed';
  scope: 'note_reassigned' | 'track_added' | 'track_removed' | 'track_metadata_updated';
  note_id?: string;
  from_track_id?: string;
  to_track_id?: string;
  track_id?: string;
  changed_fields?: string[];
}

export interface TempoChangedChange {
  type: 'tempo_changed';
  action: 'added' | 'removed' | 'updated';
  tick: number;
  from_bpm: number | null;
  to_bpm: number | null;
}

export interface TimeSignatureChangedChange {
  type: 'time_signature_changed';
  action: 'added' | 'removed' | 'updated';
  tick: number;
  from_value: { numerator: number; denominator: number } | null;
  to_value: { numerator: number; denominator: number } | null;
}

export type MusicIrRevisionChange =
  | NoteAddedChange
  | NoteRemovedChange
  | PitchChangedChange
  | OnsetChangedChange
  | DurationChangedChange
  | VelocityChangedChange
  | TrackChangedChange
  | TempoChangedChange
  | TimeSignatureChangedChange;

export interface MusicIrRevisionDiff {
  from_revision_id: string | null;
  to_revision_id: string | null;
  has_changes: boolean;
  summary: {
    total_changes: number;
    notes_added: number;
    notes_removed: number;
    pitch_changes: number;
    onset_changes: number;
    duration_changes: number;
    velocity_changes: number;
    track_changes: number;
    tempo_changes: number;
    time_signature_changes: number;
  };
  changes: MusicIrRevisionChange[];
}

interface IndexedNote {
  trackId: string;
  note: MusicIrNoteEvent;
}

function indexNotes(doc: MusicIrScoreDocument): Map<string, IndexedNote> {
  const map = new Map<string, IndexedNote>();
  for (const track of doc.tracks) {
    for (const note of track.notes) {
      map.set(note.note_id, { trackId: track.track_id, note });
    }
  }
  return map;
}

function diffTempoMaps(
  fromMap: readonly MusicIrTempoEvent[],
  toMap: readonly MusicIrTempoEvent[],
): TempoChangedChange[] {
  const changes: TempoChangedChange[] = [];
  const fromByTick = new Map<number, MusicIrTempoEvent>(fromMap.map((e) => [e.tick, e]));
  const toByTick = new Map<number, MusicIrTempoEvent>(toMap.map((e) => [e.tick, e]));
  const allTicks = [...new Set([...fromByTick.keys(), ...toByTick.keys()])].sort((a, b) => a - b);

  for (const tick of allTicks) {
    const before = fromByTick.get(tick);
    const after = toByTick.get(tick);
    if (!before && after) {
      changes.push({ type: 'tempo_changed', action: 'added', tick, from_bpm: null, to_bpm: after.bpm });
    } else if (before && !after) {
      changes.push({
        type: 'tempo_changed',
        action: 'removed',
        tick,
        from_bpm: before.bpm,
        to_bpm: null,
      });
    } else if (before && after && before.bpm !== after.bpm) {
      changes.push({
        type: 'tempo_changed',
        action: 'updated',
        tick,
        from_bpm: before.bpm,
        to_bpm: after.bpm,
      });
    }
  }
  return changes;
}

function diffTimeSignatureMaps(
  fromMap: readonly MusicIrTimeSignatureEvent[],
  toMap: readonly MusicIrTimeSignatureEvent[],
): TimeSignatureChangedChange[] {
  const changes: TimeSignatureChangedChange[] = [];
  const fromByTick = new Map<number, MusicIrTimeSignatureEvent>(fromMap.map((e) => [e.tick, e]));
  const toByTick = new Map<number, MusicIrTimeSignatureEvent>(toMap.map((e) => [e.tick, e]));
  const allTicks = [...new Set([...fromByTick.keys(), ...toByTick.keys()])].sort((a, b) => a - b);

  for (const tick of allTicks) {
    const before = fromByTick.get(tick);
    const after = toByTick.get(tick);
    if (!before && after) {
      changes.push({
        type: 'time_signature_changed',
        action: 'added',
        tick,
        from_value: null,
        to_value: { numerator: after.numerator, denominator: after.denominator },
      });
    } else if (before && !after) {
      changes.push({
        type: 'time_signature_changed',
        action: 'removed',
        tick,
        from_value: { numerator: before.numerator, denominator: before.denominator },
        to_value: null,
      });
    } else if (
      before &&
      after &&
      (before.numerator !== after.numerator || before.denominator !== after.denominator)
    ) {
      changes.push({
        type: 'time_signature_changed',
        action: 'updated',
        tick,
        from_value: { numerator: before.numerator, denominator: before.denominator },
        to_value: { numerator: after.numerator, denominator: after.denominator },
      });
    }
  }
  return changes;
}

/**
 * Compares two immutable Music IR documents and returns a deterministic structured diff.
 */
export function diffMusicIrRevisions(
  fromDoc: MusicIrScoreDocument,
  toDoc: MusicIrScoreDocument,
): MusicIrRevisionDiff {
  const changes: MusicIrRevisionChange[] = [];

  // 1. Tempo changes
  const tempoChanges = diffTempoMaps(fromDoc.tempo_map, toDoc.tempo_map);
  changes.push(...tempoChanges);

  // 2. Time signature changes
  const tsChanges = diffTimeSignatureMaps(fromDoc.time_signature_map, toDoc.time_signature_map);
  changes.push(...tsChanges);

  // 3. Track-level structural & mixer metadata changes
  const fromTracks = new Map(fromDoc.tracks.map((t) => [t.track_id, t]));
  const toTracks = new Map(toDoc.tracks.map((t) => [t.track_id, t]));
  const allTrackIds = [...new Set([...fromTracks.keys(), ...toTracks.keys()])].sort();

  for (const trackId of allTrackIds) {
    const before = fromTracks.get(trackId);
    const after = toTracks.get(trackId);
    if (!before && after) {
      changes.push({ type: 'track_changed', scope: 'track_added', track_id: trackId });
    } else if (before && !after) {
      changes.push({ type: 'track_changed', scope: 'track_removed', track_id: trackId });
    } else if (before && after) {
      const changedFields: string[] = [];
      if (before.name !== after.name) changedFields.push('name');
      if (before.instrument_type !== after.instrument_type) changedFields.push('instrument_type');
      if (before.instrument_program !== after.instrument_program) {
        changedFields.push('instrument_program');
      }
      if (before.channel !== after.channel) changedFields.push('channel');
      if (before.volume !== after.volume) changedFields.push('volume');
      if (before.pan !== after.pan) changedFields.push('pan');
      if (before.mute !== after.mute) changedFields.push('mute');
      if (before.solo !== after.solo) changedFields.push('solo');
      if (changedFields.length > 0) {
        changes.push({
          type: 'track_changed',
          scope: 'track_metadata_updated',
          track_id: trackId,
          changed_fields: changedFields,
        });
      }
    }
  }

  // 4. Note-level changes keyed by stable `note_id`
  const fromNotes = indexNotes(fromDoc);
  const toNotes = indexNotes(toDoc);
  const allNoteIds = [...new Set([...fromNotes.keys(), ...toNotes.keys()])].sort();

  let notesAdded = 0;
  let notesRemoved = 0;
  let pitchChanges = 0;
  let onsetChanges = 0;
  let durationChanges = 0;
  let velocityChanges = 0;
  let noteTrackMoves = 0;

  for (const noteId of allNoteIds) {
    const before = fromNotes.get(noteId);
    const after = toNotes.get(noteId);

    if (!before && after) {
      changes.push({
        type: 'note_added',
        track_id: after.trackId,
        note_id: noteId,
        note: after.note,
      });
      notesAdded += 1;
      continue;
    }

    if (before && !after) {
      changes.push({
        type: 'note_removed',
        track_id: before.trackId,
        note_id: noteId,
        previous_note: before.note,
      });
      notesRemoved += 1;
      continue;
    }

    if (before && after) {
      if (before.trackId !== after.trackId) {
        changes.push({
          type: 'track_changed',
          scope: 'note_reassigned',
          note_id: noteId,
          from_track_id: before.trackId,
          to_track_id: after.trackId,
        });
        noteTrackMoves += 1;
      }
      if (before.note.pitch_midi !== after.note.pitch_midi) {
        changes.push({
          type: 'pitch_changed',
          track_id: after.trackId,
          note_id: noteId,
          from_pitch_midi: before.note.pitch_midi,
          to_pitch_midi: after.note.pitch_midi,
        });
        pitchChanges += 1;
      }
      if (before.note.onset_ticks !== after.note.onset_ticks) {
        changes.push({
          type: 'onset_changed',
          track_id: after.trackId,
          note_id: noteId,
          from_onset_ticks: before.note.onset_ticks,
          to_onset_ticks: after.note.onset_ticks,
        });
        onsetChanges += 1;
      }
      if (before.note.duration_ticks !== after.note.duration_ticks) {
        changes.push({
          type: 'duration_changed',
          track_id: after.trackId,
          note_id: noteId,
          from_duration_ticks: before.note.duration_ticks,
          to_duration_ticks: after.note.duration_ticks,
        });
        durationChanges += 1;
      }
      if (before.note.velocity !== after.note.velocity) {
        changes.push({
          type: 'velocity_changed',
          track_id: after.trackId,
          note_id: noteId,
          from_velocity: before.note.velocity,
          to_velocity: after.note.velocity,
        });
        velocityChanges += 1;
      }
    }
  }

  const trackChangesTotal =
    changes.filter((c) => c.type === 'track_changed').length;

  return {
    from_revision_id: fromDoc.revision_id,
    to_revision_id: toDoc.revision_id,
    has_changes: changes.length > 0,
    summary: {
      total_changes: changes.length,
      notes_added: notesAdded,
      notes_removed: notesRemoved,
      pitch_changes: pitchChanges,
      onset_changes: onsetChanges,
      duration_changes: durationChanges,
      velocity_changes: velocityChanges,
      track_changes: trackChangesTotal + (noteTrackMoves - noteTrackMoves), // already counted in filter
      tempo_changes: tempoChanges.length,
      time_signature_changes: tsChanges.length,
    },
    changes,
  };
}
