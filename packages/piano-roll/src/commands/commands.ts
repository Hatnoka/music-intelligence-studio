/**
 * Core Piano Roll Editing Commands:
 * - `CreateNotesCommand`
 * - `MoveNotesCommand`
 * - `ResizeNotesCommand`
 * - `DeleteNotesCommand`
 * - `DuplicateNotesCommand`
 * - `PasteNotesCommand`
 * - `CompositeCommand`
 *
 * Every command is strictly reversible (`undo`), immutable (never touches saved revisions),
 * preserves transcription provenance (`source_note_id`, `source_segment_id`, `confidence`),
 * and NEVER fabricates missing `velocity` (`null` stays `null`!).
 */

import {
  buildTempoSegments,
  type MusicIrNoteEvent,
  type MusicIrScoreDocument,
} from '@mis/music-ir';
import { PIANO_KEY_MAX_MIDI, PIANO_KEY_MIN_MIDI } from '../core/pitch.js';
import type { ClipboardNotePayload, ResizeEdge } from '../state/editor-state.js';
import {
  buildUpdatedDocument,
  compareNotesCanonical,
  generateCommandId,
  generateSafeNoteId,
  getTrackOrThrow,
  validateNewNoteFields,
  withSyncedNoteSeconds,
} from './note-helpers.js';
import {
  PianoRollCommandError,
  type CommandExecutionResult,
  type PianoRollCommand,
} from './types.js';

export interface CreateNoteInput {
  readonly noteId?: string;
  readonly pitchMidi: number;
  readonly onsetTicks: number;
  readonly durationTicks: number;
  /** Strictly optional; defaults to `null` (NEVER fabricates fake velocity in Music IR!). */
  readonly velocity?: number | null;
  readonly hand?: 'left' | 'right' | null;
  readonly staff?: 1 | 2 | null;
  readonly voice?: number | null;
}

export class CreateNotesCommand implements PianoRollCommand {
  readonly id = generateCommandId();
  readonly type = 'CREATE_NOTES' as const;
  readonly label: string;
  readonly timestampMs = Date.now();

  private readonly assignedIds: string[];
  private previousDurationTicks: number | null = null;
  private createdSnapshots: MusicIrNoteEvent[] = [];

  constructor(
    private readonly trackId: string,
    private readonly inputs: readonly CreateNoteInput[],
  ) {
    if (inputs.length === 0) {
      throw new PianoRollCommandError('EMPTY_COMMAND', 'CreateNotesCommand requires at least one note.');
    }
    for (const inp of inputs) {
      validateNewNoteFields(inp);
    }
    this.assignedIds = inputs.map((i) => i.noteId ?? generateSafeNoteId('n'));
    this.label = inputs.length === 1 ? 'Create note' : `Create ${inputs.length} notes`;
  }

  execute(doc: MusicIrScoreDocument): CommandExecutionResult {
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const existingIds = new Set(track.notes.map((n) => n.note_id));
    for (const nid of this.assignedIds) {
      if (existingIds.has(nid)) {
        throw new PianoRollCommandError('DUPLICATE_NOTE_ID', `Note ID '${nid}' already exists.`);
      }
      existingIds.add(nid);
    }

    this.previousDurationTicks = doc.duration_ticks;
    const segments = buildTempoSegments(doc.ppq, doc.tempo_map);

    this.createdSnapshots = this.inputs.map((inp, idx) => {
      const base: MusicIrNoteEvent = {
        note_id: this.assignedIds[idx]!,
        pitch_midi: inp.pitchMidi,
        onset_ticks: inp.onsetTicks,
        duration_ticks: inp.durationTicks,
        onset_seconds: null,
        duration_seconds: null,
        velocity: inp.velocity ?? null, // Preserve null — never fabricate velocity!
        release_velocity: null,
        confidence: null,
        source_note_id: null,
        source_segment_id: null,
        ...(inp.hand !== undefined ? { hand: inp.hand } : {}),
        ...(inp.staff !== undefined ? { staff: inp.staff } : {}),
        ...(inp.voice !== undefined ? { voice: inp.voice } : {}),
      };
      return withSyncedNoteSeconds(base, segments);
    });

    const nextNotes = [...track.notes, ...this.createdSnapshots].sort(compareNotesCanonical);
    const nextDoc = buildUpdatedDocument(doc, index, nextNotes);

    return {
      document: nextDoc,
      affectedNoteIds: this.assignedIds,
      createdNoteIds: this.assignedIds,
      deletedNoteIds: [],
      nextSelection: this.assignedIds,
    };
  }

  undo(doc: MusicIrScoreDocument): CommandExecutionResult {
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const removeSet = new Set(this.assignedIds);
    const nextNotes = track.notes.filter((n) => !removeSet.has(n.note_id));
    const nextDoc = buildUpdatedDocument(
      doc,
      index,
      nextNotes,
      this.previousDurationTicks ?? undefined,
    );
    return {
      document: nextDoc,
      affectedNoteIds: this.assignedIds,
      createdNoteIds: [],
      deletedNoteIds: this.assignedIds,
      nextSelection: [],
    };
  }
}

export class MoveNotesCommand implements PianoRollCommand {
  readonly id = generateCommandId();
  readonly type = 'MOVE_NOTES' as const;
  readonly label: string;
  readonly timestampMs = Date.now();
  readonly groupKey?: string;

  private readonly noteIdSet: ReadonlySet<string>;
  private previousNotes = new Map<string, MusicIrNoteEvent>();
  private previousDurationTicks: number | null = null;
  private appliedDeltaTicks = 0;
  private appliedDeltaPitch = 0;

  constructor(
    private readonly trackId: string,
    private readonly noteIds: readonly string[],
    private readonly requestedDeltaTicks: number,
    private readonly requestedDeltaPitch: number,
    groupKey?: string,
  ) {
    if (noteIds.length === 0) {
      throw new PianoRollCommandError('EMPTY_COMMAND', 'MoveNotesCommand requires at least one noteId.');
    }
    this.noteIdSet = new Set(noteIds);
    this.groupKey = groupKey;
    this.label = noteIds.length === 1 ? 'Move note' : `Move ${noteIds.length} notes`;
  }

  execute(doc: MusicIrScoreDocument): CommandExecutionResult {
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const targets = track.notes.filter((n) => this.noteIdSet.has(n.note_id));
    if (targets.length === 0) {
      return { document: doc, affectedNoteIds: [], createdNoteIds: [], deletedNoteIds: [] };
    }

    // Clamp group delta uniformly across ALL selected notes so relative time & pitch intervals remain intact!
    let minOnset = Infinity;
    let minPitch = PIANO_KEY_MAX_MIDI;
    let maxPitch = PIANO_KEY_MIN_MIDI;
    for (const n of targets) {
      if (n.onset_ticks < minOnset) minOnset = n.onset_ticks;
      if (n.pitch_midi < minPitch) minPitch = n.pitch_midi;
      if (n.pitch_midi > maxPitch) maxPitch = n.pitch_midi;
    }

    const deltaTicks = Math.max(-minOnset, Math.round(this.requestedDeltaTicks));
    const deltaPitch = Math.max(
      PIANO_KEY_MIN_MIDI - minPitch,
      Math.min(PIANO_KEY_MAX_MIDI - maxPitch, Math.round(this.requestedDeltaPitch)),
    );

    if (deltaTicks === 0 && deltaPitch === 0) {
      return {
        document: doc,
        affectedNoteIds: [],
        createdNoteIds: [],
        deletedNoteIds: [],
        nextSelection: this.noteIds,
      };
    }

    this.appliedDeltaTicks = deltaTicks;
    this.appliedDeltaPitch = deltaPitch;
    this.previousDurationTicks = doc.duration_ticks;
    this.previousNotes = new Map(targets.map((n) => [n.note_id, n]));

    const segments = buildTempoSegments(doc.ppq, doc.tempo_map);
    const nextNotes = track.notes
      .map((n) => {
        if (!this.noteIdSet.has(n.note_id)) return n;
        // Preserve duration, velocity (including null), confidence, source_note_id, metadata!
        return withSyncedNoteSeconds(
          {
            ...n,
            onset_ticks: n.onset_ticks + deltaTicks,
            pitch_midi: n.pitch_midi + deltaPitch,
          },
          segments,
        );
      })
      .sort(compareNotesCanonical);

    const nextDoc = buildUpdatedDocument(doc, index, nextNotes);
    return {
      document: nextDoc,
      affectedNoteIds: targets.map((t) => t.note_id),
      createdNoteIds: [],
      deletedNoteIds: [],
      nextSelection: this.noteIds,
    };
  }

  undo(doc: MusicIrScoreDocument): CommandExecutionResult {
    if (this.previousNotes.size === 0 || (this.appliedDeltaTicks === 0 && this.appliedDeltaPitch === 0)) {
      return { document: doc, affectedNoteIds: [], createdNoteIds: [], deletedNoteIds: [] };
    }
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const nextNotes = track.notes
      .map((n) => this.previousNotes.get(n.note_id) ?? n)
      .sort(compareNotesCanonical);
    const nextDoc = buildUpdatedDocument(
      doc,
      index,
      nextNotes,
      this.previousDurationTicks ?? undefined,
    );
    return {
      document: nextDoc,
      affectedNoteIds: [...this.previousNotes.keys()],
      createdNoteIds: [],
      deletedNoteIds: [],
      nextSelection: this.noteIds,
    };
  }
}

export class ResizeNotesCommand implements PianoRollCommand {
  readonly id = generateCommandId();
  readonly type = 'RESIZE_NOTES' as const;
  readonly label: string;
  readonly timestampMs = Date.now();

  private readonly noteIdSet: ReadonlySet<string>;
  private previousNotes = new Map<string, MusicIrNoteEvent>();
  private previousDurationTicks: number | null = null;

  constructor(
    private readonly trackId: string,
    private readonly noteIds: readonly string[],
    private readonly edge: ResizeEdge,
    private readonly deltaTicks: number,
    private readonly minDurationTicks = 1,
  ) {
    if (noteIds.length === 0) {
      throw new PianoRollCommandError('EMPTY_COMMAND', 'ResizeNotesCommand requires at least one noteId.');
    }
    this.noteIdSet = new Set(noteIds);
    this.label = noteIds.length === 1 ? 'Resize note' : `Resize ${noteIds.length} notes`;
  }

  execute(doc: MusicIrScoreDocument): CommandExecutionResult {
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const targets = track.notes.filter((n) => this.noteIdSet.has(n.note_id));
    if (targets.length === 0 || this.deltaTicks === 0) {
      return { document: doc, affectedNoteIds: [], createdNoteIds: [], deletedNoteIds: [] };
    }

    const minDur = Math.max(1, Math.round(this.minDurationTicks));
    const d = Math.round(this.deltaTicks);
    this.previousDurationTicks = doc.duration_ticks;
    this.previousNotes = new Map();

    const segments = buildTempoSegments(doc.ppq, doc.tempo_map);
    const affected: string[] = [];

    const nextNotes = track.notes
      .map((n) => {
        if (!this.noteIdSet.has(n.note_id)) return n;

        let nextOnset = n.onset_ticks;
        let nextDuration: number;
        const endTick = n.onset_ticks + n.duration_ticks;

        if (this.edge === 'right') {
          nextDuration = Math.max(minDur, n.duration_ticks + d);
        } else {
          // Left edge: clamp so onset >= 0 AND duration >= minDur
          const maxOnset = endTick - minDur;
          nextOnset = Math.max(0, Math.min(maxOnset, n.onset_ticks + d));
          nextDuration = endTick - nextOnset;
        }

        if (nextOnset === n.onset_ticks && nextDuration === n.duration_ticks) {
          return n;
        }
        this.previousNotes.set(n.note_id, n);
        affected.push(n.note_id);
        return withSyncedNoteSeconds(
          {
            ...n,
            onset_ticks: nextOnset,
            duration_ticks: nextDuration,
          },
          segments,
        );
      })
      .sort(compareNotesCanonical);

    if (affected.length === 0) {
      return { document: doc, affectedNoteIds: [], createdNoteIds: [], deletedNoteIds: [] };
    }

    const nextDoc = buildUpdatedDocument(doc, index, nextNotes);
    return {
      document: nextDoc,
      affectedNoteIds: affected,
      createdNoteIds: [],
      deletedNoteIds: [],
      nextSelection: this.noteIds,
    };
  }

  undo(doc: MusicIrScoreDocument): CommandExecutionResult {
    if (this.previousNotes.size === 0) {
      return { document: doc, affectedNoteIds: [], createdNoteIds: [], deletedNoteIds: [] };
    }
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const nextNotes = track.notes
      .map((n) => this.previousNotes.get(n.note_id) ?? n)
      .sort(compareNotesCanonical);
    const nextDoc = buildUpdatedDocument(
      doc,
      index,
      nextNotes,
      this.previousDurationTicks ?? undefined,
    );
    return {
      document: nextDoc,
      affectedNoteIds: [...this.previousNotes.keys()],
      createdNoteIds: [],
      deletedNoteIds: [],
      nextSelection: this.noteIds,
    };
  }
}

export class DeleteNotesCommand implements PianoRollCommand {
  readonly id = generateCommandId();
  readonly type = 'DELETE_NOTES' as const;
  readonly label: string;
  readonly timestampMs = Date.now();

  private readonly noteIdSet: ReadonlySet<string>;
  private deletedSnapshots: MusicIrNoteEvent[] = [];

  constructor(
    private readonly trackId: string,
    private readonly noteIds: readonly string[],
  ) {
    if (noteIds.length === 0) {
      throw new PianoRollCommandError('EMPTY_COMMAND', 'DeleteNotesCommand requires at least one noteId.');
    }
    this.noteIdSet = new Set(noteIds);
    this.label = noteIds.length === 1 ? 'Delete note' : `Delete ${noteIds.length} notes`;
  }

  execute(doc: MusicIrScoreDocument): CommandExecutionResult {
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    this.deletedSnapshots = [];
    const remaining: MusicIrNoteEvent[] = [];
    for (const n of track.notes) {
      if (this.noteIdSet.has(n.note_id)) {
        this.deletedSnapshots.push(n);
      } else {
        remaining.push(n);
      }
    }
    if (this.deletedSnapshots.length === 0) {
      return { document: doc, affectedNoteIds: [], createdNoteIds: [], deletedNoteIds: [] };
    }
    const deletedIds = this.deletedSnapshots.map((n) => n.note_id);
    const nextDoc = buildUpdatedDocument(doc, index, remaining, doc.duration_ticks);
    return {
      document: nextDoc,
      affectedNoteIds: deletedIds,
      createdNoteIds: [],
      deletedNoteIds: deletedIds,
      nextSelection: [],
    };
  }

  undo(doc: MusicIrScoreDocument): CommandExecutionResult {
    if (this.deletedSnapshots.length === 0) {
      return { document: doc, affectedNoteIds: [], createdNoteIds: [], deletedNoteIds: [] };
    }
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const restored = [...track.notes, ...this.deletedSnapshots].sort(compareNotesCanonical);
    const restoredIds = this.deletedSnapshots.map((n) => n.note_id);
    const nextDoc = buildUpdatedDocument(doc, index, restored, doc.duration_ticks);
    return {
      document: nextDoc,
      affectedNoteIds: restoredIds,
      createdNoteIds: restoredIds,
      deletedNoteIds: [],
      nextSelection: restoredIds,
    };
  }
}

export class DuplicateNotesCommand implements PianoRollCommand {
  readonly id = generateCommandId();
  readonly type = 'DUPLICATE_NOTES' as const;
  readonly label: string;
  readonly timestampMs = Date.now();

  private readonly noteIdSet: ReadonlySet<string>;
  private createdIds: string[] = [];
  private previousDurationTicks: number | null = null;

  constructor(
    private readonly trackId: string,
    private readonly sourceNoteIds: readonly string[],
    private readonly offsetTicks?: number,
  ) {
    if (sourceNoteIds.length === 0) {
      throw new PianoRollCommandError('EMPTY_COMMAND', 'DuplicateNotesCommand requires at least one noteId.');
    }
    this.noteIdSet = new Set(sourceNoteIds);
    this.label = sourceNoteIds.length === 1 ? 'Duplicate note' : `Duplicate ${sourceNoteIds.length} notes`;
  }

  execute(doc: MusicIrScoreDocument): CommandExecutionResult {
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const sources = track.notes.filter((n) => this.noteIdSet.has(n.note_id));
    if (sources.length === 0) {
      return { document: doc, affectedNoteIds: [], createdNoteIds: [], deletedNoteIds: [] };
    }

    let minOnset = Infinity;
    let maxEnd = 0;
    for (const s of sources) {
      if (s.onset_ticks < minOnset) minOnset = s.onset_ticks;
      if (s.onset_ticks + s.duration_ticks > maxEnd) maxEnd = s.onset_ticks + s.duration_ticks;
    }
    const shift = this.offsetTicks ?? Math.max(doc.ppq / 4, maxEnd - minOnset);
    this.previousDurationTicks = doc.duration_ticks;

    // Assign stable IDs across redo so redo produces identical IDs
    if (this.createdIds.length !== sources.length) {
      const existing = new Set(track.notes.map((n) => n.note_id));
      this.createdIds = sources.map(() => {
        let candidate = generateSafeNoteId('dup');
        while (existing.has(candidate)) candidate = generateSafeNoteId('dup');
        existing.add(candidate);
        return candidate;
      });
    }

    const segments = buildTempoSegments(doc.ppq, doc.tempo_map);
    const duplicates: MusicIrNoteEvent[] = sources.map((src, i) =>
      withSyncedNoteSeconds(
        {
          ...src,
          note_id: this.createdIds[i]!,
          onset_ticks: src.onset_ticks + shift,
          // Duplicates are new manual copies — preserve velocity (null stays null) & do NOT clone source_note_id
          source_note_id: null,
          source_segment_id: null,
          confidence: null,
          ...(src.articulations ? { articulations: [...src.articulations] } : {}),
          ...(src.metadata ? { metadata: { ...src.metadata } } : {}),
        },
        segments,
      ),
    );

    const nextNotes = [...track.notes, ...duplicates].sort(compareNotesCanonical);
    const nextDoc = buildUpdatedDocument(doc, index, nextNotes);

    return {
      document: nextDoc,
      affectedNoteIds: this.createdIds,
      createdNoteIds: this.createdIds,
      deletedNoteIds: [],
      nextSelection: this.createdIds,
    };
  }

  undo(doc: MusicIrScoreDocument): CommandExecutionResult {
    if (this.createdIds.length === 0) {
      return { document: doc, affectedNoteIds: [], createdNoteIds: [], deletedNoteIds: [] };
    }
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const removeSet = new Set(this.createdIds);
    const nextNotes = track.notes.filter((n) => !removeSet.has(n.note_id));
    const nextDoc = buildUpdatedDocument(
      doc,
      index,
      nextNotes,
      this.previousDurationTicks ?? undefined,
    );
    return {
      document: nextDoc,
      affectedNoteIds: this.createdIds,
      createdNoteIds: [],
      deletedNoteIds: this.createdIds,
      nextSelection: this.sourceNoteIds,
    };
  }
}

export class PasteNotesCommand implements PianoRollCommand {
  readonly id = generateCommandId();
  readonly type = 'PASTE_NOTES' as const;
  readonly label: string;
  readonly timestampMs = Date.now();

  private createdIds: string[] = [];
  private previousDurationTicks: number | null = null;

  constructor(
    private readonly trackId: string,
    private readonly payload: readonly ClipboardNotePayload[],
    private readonly targetOnsetTicks: number,
  ) {
    if (payload.length === 0) {
      throw new PianoRollCommandError('EMPTY_COMMAND', 'PasteNotesCommand requires at least one clipboard note.');
    }
    this.label = payload.length === 1 ? 'Paste note' : `Paste ${payload.length} notes`;
  }

  execute(doc: MusicIrScoreDocument): CommandExecutionResult {
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const anchor = Math.max(0, Math.round(this.targetOnsetTicks));
    this.previousDurationTicks = doc.duration_ticks;

    if (this.createdIds.length !== this.payload.length) {
      const existing = new Set(track.notes.map((n) => n.note_id));
      this.createdIds = this.payload.map(() => {
        let candidate = generateSafeNoteId('pst');
        while (existing.has(candidate)) candidate = generateSafeNoteId('pst');
        existing.add(candidate);
        return candidate;
      });
    }

    const segments = buildTempoSegments(doc.ppq, doc.tempo_map);
    const pasted = this.payload.map((item, i) => {
      const onset = Math.max(0, anchor + Math.round(item.relativeOnsetTicks));
      const dur = Math.max(1, Math.round(item.durationTicks));
      const pitch = Math.max(PIANO_KEY_MIN_MIDI, Math.min(PIANO_KEY_MAX_MIDI, Math.round(item.pitchMidi)));
      return withSyncedNoteSeconds(
        {
          note_id: this.createdIds[i]!,
          pitch_midi: pitch,
          onset_ticks: onset,
          duration_ticks: dur,
          onset_seconds: null,
          duration_seconds: null,
          velocity: item.velocity,
          release_velocity: item.releaseVelocity,
          confidence: null,
          source_note_id: null,
          source_segment_id: null,
          ...(item.hand !== undefined ? { hand: item.hand } : {}),
          ...(item.staff !== undefined ? { staff: item.staff } : {}),
          ...(item.voice !== undefined ? { voice: item.voice } : {}),
          ...(item.articulations ? { articulations: [...item.articulations] } : {}),
          ...(item.metadata ? { metadata: { ...item.metadata } } : {}),
        },
        segments,
      );
    });

    const nextNotes = [...track.notes, ...pasted].sort(compareNotesCanonical);
    const nextDoc = buildUpdatedDocument(doc, index, nextNotes);

    return {
      document: nextDoc,
      affectedNoteIds: this.createdIds,
      createdNoteIds: this.createdIds,
      deletedNoteIds: [],
      nextSelection: this.createdIds,
    };
  }

  undo(doc: MusicIrScoreDocument): CommandExecutionResult {
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const removeSet = new Set(this.createdIds);
    const nextNotes = track.notes.filter((n) => !removeSet.has(n.note_id));
    const nextDoc = buildUpdatedDocument(
      doc,
      index,
      nextNotes,
      this.previousDurationTicks ?? undefined,
    );
    return {
      document: nextDoc,
      affectedNoteIds: this.createdIds,
      createdNoteIds: [],
      deletedNoteIds: this.createdIds,
      nextSelection: [],
    };
  }
}

export class CompositeCommand implements PianoRollCommand {
  readonly id = generateCommandId();
  readonly type = 'COMPOSITE' as const;
  readonly timestampMs = Date.now();

  constructor(
    readonly label: string,
    private readonly commands: readonly PianoRollCommand[],
  ) {
    if (commands.length === 0) {
      throw new PianoRollCommandError('EMPTY_COMMAND', 'CompositeCommand requires at least one child command.');
    }
  }

  execute(doc: MusicIrScoreDocument): CommandExecutionResult {
    let cur = doc;
    const affected = new Set<string>();
    const created: string[] = [];
    const deleted: string[] = [];
    const affectedCtrl = new Set<string>();
    const createdCtrl: string[] = [];
    const deletedCtrl: string[] = [];
    let nextSelection: readonly string[] | undefined;
    let nextControlSelection: readonly string[] | undefined;
    let changeKind: CommandExecutionResult['changeKind'];

    for (const cmd of this.commands) {
      const res = cmd.execute(cur);
      cur = res.document;
      for (const id of res.affectedNoteIds) affected.add(id);
      created.push(...res.createdNoteIds);
      deleted.push(...res.deletedNoteIds);
      if (res.affectedControlEventIds) for (const id of res.affectedControlEventIds) affectedCtrl.add(id);
      if (res.createdControlEventIds) createdCtrl.push(...res.createdControlEventIds);
      if (res.deletedControlEventIds) deletedCtrl.push(...res.deletedControlEventIds);
      if (res.nextSelection !== undefined) nextSelection = res.nextSelection;
      if (res.nextControlSelection !== undefined) nextControlSelection = res.nextControlSelection;
      const k = res.changeKind ?? 'notes_geometry';
      if (changeKind === undefined) changeKind = k;
      else if (changeKind !== k) changeKind = 'mixed';
    }

    return {
      document: cur,
      affectedNoteIds: [...affected],
      createdNoteIds: created,
      deletedNoteIds: deleted,
      nextSelection,
      ...(affectedCtrl.size > 0 || createdCtrl.length > 0 || deletedCtrl.length > 0
        ? {
            affectedControlEventIds: [...affectedCtrl],
            createdControlEventIds: createdCtrl,
            deletedControlEventIds: deletedCtrl,
          }
        : {}),
      nextControlSelection,
      changeKind: changeKind ?? 'mixed',
    };
  }

  undo(doc: MusicIrScoreDocument): CommandExecutionResult {
    let cur = doc;
    const affected = new Set<string>();
    const created: string[] = [];
    const deleted: string[] = [];
    const affectedCtrl = new Set<string>();
    const createdCtrl: string[] = [];
    const deletedCtrl: string[] = [];
    let nextSelection: readonly string[] | undefined;
    let nextControlSelection: readonly string[] | undefined;
    let changeKind: CommandExecutionResult['changeKind'];

    for (let i = this.commands.length - 1; i >= 0; i -= 1) {
      const res = this.commands[i]!.undo(cur);
      cur = res.document;
      for (const id of res.affectedNoteIds) affected.add(id);
      created.push(...res.createdNoteIds);
      deleted.push(...res.deletedNoteIds);
      if (res.affectedControlEventIds) for (const id of res.affectedControlEventIds) affectedCtrl.add(id);
      if (res.createdControlEventIds) createdCtrl.push(...res.createdControlEventIds);
      if (res.deletedControlEventIds) deletedCtrl.push(...res.deletedControlEventIds);
      if (res.nextSelection !== undefined) nextSelection = res.nextSelection;
      if (res.nextControlSelection !== undefined) nextControlSelection = res.nextControlSelection;
      const k = res.changeKind ?? 'notes_geometry';
      if (changeKind === undefined) changeKind = k;
      else if (changeKind !== k) changeKind = 'mixed';
    }

    return {
      document: cur,
      affectedNoteIds: [...affected],
      createdNoteIds: created,
      deletedNoteIds: deleted,
      nextSelection,
      ...(affectedCtrl.size > 0 || createdCtrl.length > 0 || deletedCtrl.length > 0
        ? {
            affectedControlEventIds: [...affectedCtrl],
            createdControlEventIds: createdCtrl,
            deletedControlEventIds: deletedCtrl,
          }
        : {}),
      nextControlSelection,
      changeKind: changeKind ?? 'mixed',
    };
  }
}
