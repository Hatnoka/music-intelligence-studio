/**
 * Phase 06.2 — Musical Expression Commands (Velocity & Sustain Pedal CC64).
 *
 * Guarantees:
 * - Strictly immutable over Canonical Music IR v1.0.0 (`@mis/music-ir`).
 * - Never fabricates `velocity` for untouched `null` AI-transcribed notes.
 * - Undo restores exact prior `null` vs integer `1..127` velocity and exact `source_note_id` provenance.
 * - CC64 events use canonical `type: 'sustain_pedal'`, `controller_number: 64`, `value: 0..127`
 *   (ordered deterministically via `compareControlEventsCanonical`).
 * - Declares `changeKind` so the renderer skips untouched layers on velocity/CC64 edits.
 */

import {
  buildTempoSegments,
  type MusicIrControlEvent,
  type MusicIrScoreDocument,
} from '@mis/music-ir';
import {
  SUSTAIN_PEDAL_CC_NUMBER,
  buildUpdatedDocumentWithControls,
  compareControlEventsCanonical,
  generateCommandId,
  generateSafeControlEventId,
  getTrackOrThrow,
  tickToSecondsFast,
  validateCcValue,
  validateControlTick,
  validateVelocityValue,
} from './note-helpers.js';
import {
  PianoRollCommandError,
  type CommandExecutionResult,
  type PianoRollCommand,
} from './types.js';

export interface NoteVelocityUpdate {
  readonly noteId: string;
  /** Strictly `null` (unset) or integer `1..127`. */
  readonly velocity: number | null;
}

export class SetNoteVelocitiesCommand implements PianoRollCommand {
  readonly id = generateCommandId();
  readonly type = 'SET_NOTE_VELOCITIES' as const;
  readonly label: string;
  readonly timestampMs = Date.now();
  readonly groupKey?: string;

  private readonly targetMap = new Map<string, number | null>();
  private previousVelocities = new Map<string, number | null>();
  private initialized = false;

  constructor(
    private readonly trackId: string,
    updates: readonly NoteVelocityUpdate[],
    groupKey?: string,
  ) {
    if (updates.length === 0) {
      throw new PianoRollCommandError(
        'EMPTY_COMMAND',
        'SetNoteVelocitiesCommand requires at least one update.',
      );
    }
    for (const u of updates) {
      validateVelocityValue(u.velocity);
      this.targetMap.set(u.noteId, u.velocity);
    }
    this.groupKey = groupKey;
    const count = this.targetMap.size;
    this.label = count === 1 ? 'Edit velocity' : `Edit velocity (${count} notes)`;
  }

  execute(doc: MusicIrScoreDocument): CommandExecutionResult {
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    let changed = false;
    const affected: string[] = [];

    const nextNotes = track.notes.map((n) => {
      if (!this.targetMap.has(n.note_id)) return n;
      const nextVel = this.targetMap.get(n.note_id)!;
      if (n.velocity === nextVel) return n;
      if (!this.initialized) {
        this.previousVelocities.set(n.note_id, n.velocity);
      }
      changed = true;
      affected.push(n.note_id);
      return { ...n, velocity: nextVel };
    });
    this.initialized = true;

    if (!changed) {
      return {
        document: doc,
        affectedNoteIds: [],
        createdNoteIds: [],
        deletedNoteIds: [],
        changeKind: 'notes_velocity',
      };
    }

    // Geometry, ordering, and derived seconds are strictly unchanged — skip sort & duration scan!
    const nextTracks = doc.tracks.slice();
    nextTracks[index] = { ...track, notes: nextNotes };
    const nextDoc: MusicIrScoreDocument = {
      ...doc,
      tracks: nextTracks,
      updated_at: new Date().toISOString(),
    };

    return {
      document: nextDoc,
      affectedNoteIds: affected,
      createdNoteIds: [],
      deletedNoteIds: [],
      changeKind: 'notes_velocity',
    };
  }

  undo(doc: MusicIrScoreDocument): CommandExecutionResult {
    if (this.previousVelocities.size === 0) {
      return {
        document: doc,
        affectedNoteIds: [],
        createdNoteIds: [],
        deletedNoteIds: [],
        changeKind: 'notes_velocity',
      };
    }
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const affected: string[] = [];
    const nextNotes = track.notes.map((n) => {
      if (!this.previousVelocities.has(n.note_id)) return n;
      affected.push(n.note_id);
      return { ...n, velocity: this.previousVelocities.get(n.note_id)! };
    });

    const nextTracks = doc.tracks.slice();
    nextTracks[index] = { ...track, notes: nextNotes };
    const nextDoc: MusicIrScoreDocument = {
      ...doc,
      tracks: nextTracks,
      updated_at: new Date().toISOString(),
    };

    return {
      document: nextDoc,
      affectedNoteIds: affected,
      createdNoteIds: [],
      deletedNoteIds: [],
      changeKind: 'notes_velocity',
    };
  }
}

export interface CreateControlEventInput {
  readonly eventId?: string;
  readonly tick: number;
  readonly value: number;
  readonly type?: 'sustain_pedal' | 'midi_cc';
  readonly controllerNumber?: number;
  readonly source?: string | null;
  readonly metadata?: Record<string, unknown>;
}

const SAFE_CONTROL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

export class CreateControlEventsCommand implements PianoRollCommand {
  readonly id = generateCommandId();
  readonly type = 'CREATE_CONTROL_EVENTS' as const;
  readonly label: string;
  readonly timestampMs = Date.now();

  private readonly assignedIds: string[];
  private previousDurationTicks: number | null = null;

  constructor(
    private readonly trackId: string,
    private readonly inputs: readonly CreateControlEventInput[],
  ) {
    if (inputs.length === 0) {
      throw new PianoRollCommandError(
        'EMPTY_COMMAND',
        'CreateControlEventsCommand requires at least one event.',
      );
    }
    for (const inp of inputs) {
      validateControlTick(inp.tick);
      validateCcValue(inp.value);
      if (inp.eventId !== undefined && !SAFE_CONTROL_ID_RE.test(inp.eventId)) {
        throw new PianoRollCommandError(
          'INVALID_CONTROL_EVENT',
          `Invalid control event_id '${inp.eventId}'.`,
        );
      }
    }
    this.assignedIds = inputs.map((i) => i.eventId ?? generateSafeControlEventId('cc64'));
    this.label =
      inputs.length === 1 ? 'Add sustain pedal event' : `Add ${inputs.length} sustain pedal events`;
  }

  execute(doc: MusicIrScoreDocument): CommandExecutionResult {
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const existingIds = new Set(track.control_events.map((c) => c.event_id));
    for (const id of this.assignedIds) {
      if (existingIds.has(id)) {
        throw new PianoRollCommandError(
          'DUPLICATE_CONTROL_EVENT_ID',
          `Control event ID '${id}' already exists.`,
        );
      }
      existingIds.add(id);
    }

    this.previousDurationTicks = doc.duration_ticks;
    const segments = buildTempoSegments(doc.ppq, doc.tempo_map);
    const created: MusicIrControlEvent[] = this.inputs.map((inp, idx) => ({
      event_id: this.assignedIds[idx]!,
      type: inp.type ?? 'sustain_pedal',
      tick: inp.tick,
      value: inp.value,
      controller_number: inp.controllerNumber ?? SUSTAIN_PEDAL_CC_NUMBER,
      time_seconds: tickToSecondsFast(inp.tick, segments),
      source: inp.source === undefined ? 'user' : inp.source,
      ...(inp.metadata ? { metadata: { ...inp.metadata } } : {}),
    }));

    const nextControls = [...track.control_events, ...created].sort(compareControlEventsCanonical);
    const nextDoc = buildUpdatedDocumentWithControls(doc, index, nextControls);

    return {
      document: nextDoc,
      affectedNoteIds: [],
      createdNoteIds: [],
      deletedNoteIds: [],
      affectedControlEventIds: this.assignedIds,
      createdControlEventIds: this.assignedIds,
      deletedControlEventIds: [],
      nextControlSelection: this.assignedIds,
      changeKind: 'control_events',
    };
  }

  undo(doc: MusicIrScoreDocument): CommandExecutionResult {
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const removeSet = new Set(this.assignedIds);
    const nextControls = track.control_events.filter((c) => !removeSet.has(c.event_id));
    const nextDoc = buildUpdatedDocumentWithControls(
      doc,
      index,
      nextControls,
      this.previousDurationTicks ?? undefined,
    );
    return {
      document: nextDoc,
      affectedNoteIds: [],
      createdNoteIds: [],
      deletedNoteIds: [],
      affectedControlEventIds: this.assignedIds,
      createdControlEventIds: [],
      deletedControlEventIds: this.assignedIds,
      nextControlSelection: [],
      changeKind: 'control_events',
    };
  }
}

export class MoveControlEventsCommand implements PianoRollCommand {
  readonly id = generateCommandId();
  readonly type = 'MOVE_CONTROL_EVENTS' as const;
  readonly label: string;
  readonly timestampMs = Date.now();
  readonly groupKey?: string;

  private readonly idSet: ReadonlySet<string>;
  private previousEvents = new Map<string, MusicIrControlEvent>();
  private previousDurationTicks: number | null = null;

  constructor(
    private readonly trackId: string,
    private readonly eventIds: readonly string[],
    private readonly requestedDeltaTicks: number,
    groupKey?: string,
  ) {
    if (eventIds.length === 0) {
      throw new PianoRollCommandError(
        'EMPTY_COMMAND',
        'MoveControlEventsCommand requires at least one eventId.',
      );
    }
    this.idSet = new Set(eventIds);
    this.groupKey = groupKey;
    this.label =
      this.idSet.size === 1 ? 'Move sustain pedal event' : `Move ${this.idSet.size} pedal events`;
  }

  execute(doc: MusicIrScoreDocument): CommandExecutionResult {
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const targets = track.control_events.filter((c) => this.idSet.has(c.event_id));
    if (targets.length === 0) {
      return {
        document: doc,
        affectedNoteIds: [],
        createdNoteIds: [],
        deletedNoteIds: [],
        changeKind: 'control_events',
      };
    }

    const minTick = Math.min(...targets.map((c) => c.tick));
    const delta = Math.max(-minTick, Math.round(this.requestedDeltaTicks));
    if (delta === 0) {
      return {
        document: doc,
        affectedNoteIds: [],
        createdNoteIds: [],
        deletedNoteIds: [],
        changeKind: 'control_events',
      };
    }

    if (this.previousEvents.size === 0) {
      for (const t of targets) {
        this.previousEvents.set(t.event_id, t);
      }
      this.previousDurationTicks = doc.duration_ticks;
    }

    const segments = buildTempoSegments(doc.ppq, doc.tempo_map);
    const nextControls = track.control_events
      .map((c) => {
        if (!this.idSet.has(c.event_id)) return c;
        const nextTick = c.tick + delta;
        return {
          ...c,
          tick: nextTick,
          time_seconds: tickToSecondsFast(nextTick, segments),
        };
      })
      .sort(compareControlEventsCanonical);

    const nextDoc = buildUpdatedDocumentWithControls(doc, index, nextControls);
    const affected = targets.map((t) => t.event_id);

    return {
      document: nextDoc,
      affectedNoteIds: [],
      createdNoteIds: [],
      deletedNoteIds: [],
      affectedControlEventIds: affected,
      createdControlEventIds: [],
      deletedControlEventIds: [],
      nextControlSelection: this.eventIds,
      changeKind: 'control_events',
    };
  }

  undo(doc: MusicIrScoreDocument): CommandExecutionResult {
    if (this.previousEvents.size === 0) {
      return {
        document: doc,
        affectedNoteIds: [],
        createdNoteIds: [],
        deletedNoteIds: [],
        changeKind: 'control_events',
      };
    }
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const nextControls = track.control_events
      .map((c) => this.previousEvents.get(c.event_id) ?? c)
      .sort(compareControlEventsCanonical);
    const nextDoc = buildUpdatedDocumentWithControls(
      doc,
      index,
      nextControls,
      this.previousDurationTicks ?? undefined,
    );
    const affected = [...this.previousEvents.keys()];

    return {
      document: nextDoc,
      affectedNoteIds: [],
      createdNoteIds: [],
      deletedNoteIds: [],
      affectedControlEventIds: affected,
      createdControlEventIds: [],
      deletedControlEventIds: [],
      nextControlSelection: affected,
      changeKind: 'control_events',
    };
  }
}

export interface ControlValueUpdate {
  readonly eventId: string;
  readonly value: number;
}

export class UpdateControlEventValuesCommand implements PianoRollCommand {
  readonly id = generateCommandId();
  readonly type = 'UPDATE_CONTROL_VALUES' as const;
  readonly label: string;
  readonly timestampMs = Date.now();
  readonly groupKey?: string;

  private readonly targetMap = new Map<string, number>();
  private previousValues = new Map<string, number>();
  private initialized = false;

  constructor(
    private readonly trackId: string,
    updates: readonly ControlValueUpdate[],
    groupKey?: string,
  ) {
    if (updates.length === 0) {
      throw new PianoRollCommandError(
        'EMPTY_COMMAND',
        'UpdateControlEventValuesCommand requires at least one update.',
      );
    }
    for (const u of updates) {
      validateCcValue(u.value);
      this.targetMap.set(u.eventId, u.value);
    }
    this.groupKey = groupKey;
    this.label =
      this.targetMap.size === 1
        ? 'Edit sustain pedal value'
        : `Edit ${this.targetMap.size} pedal values`;
  }

  execute(doc: MusicIrScoreDocument): CommandExecutionResult {
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    let changed = false;
    const affected: string[] = [];

    const mapped = track.control_events.map((c) => {
      if (!this.targetMap.has(c.event_id)) return c;
      const nextVal = this.targetMap.get(c.event_id)!;
      if (c.value === nextVal) return c;
      if (!this.initialized) {
        this.previousValues.set(c.event_id, c.value);
      }
      changed = true;
      affected.push(c.event_id);
      return { ...c, value: nextVal };
    });
    this.initialized = true;

    if (!changed) {
      return {
        document: doc,
        affectedNoteIds: [],
        createdNoteIds: [],
        deletedNoteIds: [],
        changeKind: 'control_events',
      };
    }

    const nextControls = mapped.sort(compareControlEventsCanonical);
    const nextTracks = doc.tracks.slice();
    nextTracks[index] = { ...track, control_events: nextControls };
    return {
      document: { ...doc, tracks: nextTracks, updated_at: new Date().toISOString() },
      affectedNoteIds: [],
      createdNoteIds: [],
      deletedNoteIds: [],
      affectedControlEventIds: affected,
      createdControlEventIds: [],
      deletedControlEventIds: [],
      changeKind: 'control_events',
    };
  }

  undo(doc: MusicIrScoreDocument): CommandExecutionResult {
    if (this.previousValues.size === 0) {
      return {
        document: doc,
        affectedNoteIds: [],
        createdNoteIds: [],
        deletedNoteIds: [],
        changeKind: 'control_events',
      };
    }
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const affected: string[] = [];
    const nextControls = track.control_events
      .map((c) => {
        if (!this.previousValues.has(c.event_id)) return c;
        affected.push(c.event_id);
        return { ...c, value: this.previousValues.get(c.event_id)! };
      })
      .sort(compareControlEventsCanonical);

    const nextTracks = doc.tracks.slice();
    nextTracks[index] = { ...track, control_events: nextControls };
    return {
      document: { ...doc, tracks: nextTracks, updated_at: new Date().toISOString() },
      affectedNoteIds: [],
      createdNoteIds: [],
      deletedNoteIds: [],
      affectedControlEventIds: affected,
      createdControlEventIds: [],
      deletedControlEventIds: [],
      changeKind: 'control_events',
    };
  }
}

export class DeleteControlEventsCommand implements PianoRollCommand {
  readonly id = generateCommandId();
  readonly type = 'DELETE_CONTROL_EVENTS' as const;
  readonly label: string;
  readonly timestampMs = Date.now();

  private readonly idSet: ReadonlySet<string>;
  private deletedSnapshots: MusicIrControlEvent[] = [];

  constructor(
    private readonly trackId: string,
    eventIds: readonly string[],
  ) {
    if (eventIds.length === 0) {
      throw new PianoRollCommandError(
        'EMPTY_COMMAND',
        'DeleteControlEventsCommand requires at least one eventId.',
      );
    }
    this.idSet = new Set(eventIds);
    this.label =
      this.idSet.size === 1
        ? 'Delete sustain pedal event'
        : `Delete ${this.idSet.size} pedal events`;
  }

  execute(doc: MusicIrScoreDocument): CommandExecutionResult {
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const removed: MusicIrControlEvent[] = [];
    const kept: MusicIrControlEvent[] = [];
    for (const c of track.control_events) {
      if (this.idSet.has(c.event_id)) removed.push(c);
      else kept.push(c);
    }
    if (removed.length === 0) {
      return {
        document: doc,
        affectedNoteIds: [],
        createdNoteIds: [],
        deletedNoteIds: [],
        changeKind: 'control_events',
      };
    }
    if (this.deletedSnapshots.length === 0) {
      this.deletedSnapshots = removed;
    }

    const nextTracks = doc.tracks.slice();
    nextTracks[index] = { ...track, control_events: kept };
    const deletedIds = removed.map((r) => r.event_id);
    return {
      document: { ...doc, tracks: nextTracks, updated_at: new Date().toISOString() },
      affectedNoteIds: [],
      createdNoteIds: [],
      deletedNoteIds: [],
      affectedControlEventIds: deletedIds,
      createdControlEventIds: [],
      deletedControlEventIds: deletedIds,
      nextControlSelection: [],
      changeKind: 'control_events',
    };
  }

  undo(doc: MusicIrScoreDocument): CommandExecutionResult {
    if (this.deletedSnapshots.length === 0) {
      return {
        document: doc,
        affectedNoteIds: [],
        createdNoteIds: [],
        deletedNoteIds: [],
        changeKind: 'control_events',
      };
    }
    const { track, index } = getTrackOrThrow(doc, this.trackId);
    const nextControls = [...track.control_events, ...this.deletedSnapshots].sort(
      compareControlEventsCanonical,
    );
    const nextDoc = buildUpdatedDocumentWithControls(doc, index, nextControls);
    const restoredIds = this.deletedSnapshots.map((r) => r.event_id);
    return {
      document: nextDoc,
      affectedNoteIds: [],
      createdNoteIds: [],
      deletedNoteIds: [],
      affectedControlEventIds: restoredIds,
      createdControlEventIds: restoredIds,
      deletedControlEventIds: [],
      nextControlSelection: restoredIds,
      changeKind: 'control_events',
    };
  }
}
