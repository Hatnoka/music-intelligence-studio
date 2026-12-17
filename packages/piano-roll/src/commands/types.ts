/**
 * Command Pattern Contracts for Piano Roll Canonical Music IR Editing.
 *
 * Commands are the ONLY layer permitted to transform `MusicIrScoreDocument`.
 * Every command is strictly immutable (never mutates the passed-in document or saved revision)
 * and produces a deterministic inverse via `undo(doc)`.
 */

import type { MusicIrScoreDocument } from '@mis/music-ir';

export type CommandChangeKind = 'notes_geometry' | 'notes_velocity' | 'control_events' | 'mixed';

export interface CommandExecutionResult {
  readonly document: MusicIrScoreDocument;
  readonly affectedNoteIds: readonly string[];
  readonly createdNoteIds: readonly string[];
  readonly deletedNoteIds: readonly string[];
  /** Suggested note selection after applying the command. */
  readonly nextSelection?: readonly string[];
  readonly affectedControlEventIds?: readonly string[];
  readonly createdControlEventIds?: readonly string[];
  readonly deletedControlEventIds?: readonly string[];
  /** Suggested control event selection after applying the command. */
  readonly nextControlSelection?: readonly string[];
  /** Drives selective dirty-flag rendering (e.g. velocity edits never redraw grid/ruler/CC64). */
  readonly changeKind?: CommandChangeKind;
}

export type PianoRollCommandType =
  | 'CREATE_NOTES'
  | 'MOVE_NOTES'
  | 'RESIZE_NOTES'
  | 'DELETE_NOTES'
  | 'DUPLICATE_NOTES'
  | 'PASTE_NOTES'
  | 'SET_NOTE_VELOCITIES'
  | 'CREATE_CONTROL_EVENTS'
  | 'MOVE_CONTROL_EVENTS'
  | 'UPDATE_CONTROL_VALUES'
  | 'DELETE_CONTROL_EVENTS'
  | 'COMPOSITE';

export interface PianoRollCommand {
  readonly id: string;
  readonly type: PianoRollCommandType;
  readonly label: string;
  readonly timestampMs: number;
  /** Optional grouping key for coalescing consecutive logical commands (e.g., rapid arrow nudges). */
  readonly groupKey?: string;
  execute(doc: MusicIrScoreDocument): CommandExecutionResult;
  undo(doc: MusicIrScoreDocument): CommandExecutionResult;
}

export class PianoRollCommandError extends Error {
  constructor(
    readonly code:
      | 'TRACK_NOT_FOUND'
      | 'INVALID_NOTE_PITCH'
      | 'INVALID_NOTE_DURATION'
      | 'INVALID_NOTE_ONSET'
      | 'INVALID_NOTE_VELOCITY'
      | 'DUPLICATE_NOTE_ID'
      | 'INVALID_CONTROL_EVENT'
      | 'DUPLICATE_CONTROL_EVENT_ID'
      | 'EMPTY_COMMAND'
      | 'MUSIC_IR_VALIDATION_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'PianoRollCommandError';
  }
}
