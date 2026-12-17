/**
 * Transient Piano Roll Editor State (`EditorStateStore`).
 *
 * Strictly separated from:
 * 1. Canonical Music IR document (source of truth for musical data).
 * 2. Undo/Redo `CommandHistory` (logical edit operations).
 * 3. Persisted Backend Music IR Revisions (immutable server records).
 *
 * Playhead position during active playback is deliberately NOT pushed into React state
 * at 60 Hz; it is read directly inside the Canvas overlay `requestAnimationFrame` loop.
 */

import type { MusicIrNoteEvent } from '@mis/music-ir';
import type { SnapDivision } from '../core/snap.js';
import type { PianoRollViewport } from '../core/viewport.js';

export type EditorTool = 'select' | 'draw' | 'erase';
export type ResizeEdge = 'left' | 'right';

export interface MarqueeBox {
  readonly startX: number;
  readonly startY: number;
  readonly currentX: number;
  readonly currentY: number;
}

export interface NormalizedRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export function normalizeMarquee(box: MarqueeBox): NormalizedRect {
  const x = Math.min(box.startX, box.currentX);
  const y = Math.min(box.startY, box.currentY);
  return {
    x,
    y,
    width: Math.abs(box.currentX - box.startX),
    height: Math.abs(box.currentY - box.startY),
  };
}

export interface LaneConfig {
  readonly visible: boolean;
  readonly collapsed: boolean;
  readonly heightPx: number;
}

export interface ExpressionLanesState {
  readonly velocity: LaneConfig;
  readonly cc64: LaneConfig;
}

export interface TransientControlGhost {
  readonly eventId: string;
  readonly tick: number;
  readonly value: number;
  readonly isNew?: boolean;
}

export interface TransientNoteGhost {
  readonly noteId: string;
  readonly pitchMidi: number;
  readonly onsetTicks: number;
  readonly durationTicks: number;
  readonly velocity: number | null;
  readonly isNew?: boolean;
}

export interface ClipboardNotePayload {
  /** Offset in ticks relative to the earliest copied note's onset. */
  readonly relativeOnsetTicks: number;
  readonly durationTicks: number;
  readonly pitchMidi: number;
  readonly velocity: number | null;
  readonly releaseVelocity: number | null;
  readonly hand?: 'left' | 'right' | null;
  readonly staff?: 1 | 2 | null;
  readonly voice?: number | null;
  readonly articulations?: MusicIrNoteEvent['articulations'];
  readonly metadata?: Record<string, unknown>;
}

export interface TransientEditorState {
  readonly activeTrackId: string | null;
  readonly tool: EditorTool;
  readonly snapDivision: SnapDivision;
  /** Default note creation duration in ticks when clicking (default 1 quarter note = 480). */
  readonly defaultNoteDurationTicks: number;
  /**
   * Default velocity applied ONLY when the user manually draws a new note (`null` = unset by default).
   * NEVER retroactively applied to existing AI-transcribed or manual notes.
   */
  readonly defaultNewNoteVelocity: number | null;
  readonly viewport: PianoRollViewport;
  readonly selectedNoteIds: ReadonlySet<string>;
  readonly hoveredNoteId: string | null;
  readonly hoveredResizeEdge: ResizeEdge | null;
  readonly hoveredMidiPitch: number | null;
  readonly focusedKeyboardMidi: number | null;
  readonly hoveredVelocityNoteId: string | null;
  readonly selectedControlEventIds: ReadonlySet<string>;
  readonly hoveredControlEventId: string | null;
  readonly marquee: MarqueeBox | null;
  /** Temporary drag/resize/draw previews rendered on canvas without mutating Music IR. */
  readonly transientGhosts: readonly TransientNoteGhost[];
  /** Note IDs currently hidden from their committed positions because a drag preview replaces them. */
  readonly suppressedNoteIds: ReadonlySet<string>;
  /** Temporary velocity previews while dragging stems in the Velocity Lane. */
  readonly transientVelocityOverrides: ReadonlyMap<string, number>;
  /** Temporary CC64 node previews while dragging/creating in the Sustain Pedal Lane. */
  readonly transientControlGhosts: readonly TransientControlGhost[];
  /** CC64 event IDs hidden from committed positions while a drag preview replaces them. */
  readonly suppressedControlEventIds: ReadonlySet<string>;
  readonly lanes: ExpressionLanesState;
  readonly clipboard: readonly ClipboardNotePayload[];
  readonly readOnly: boolean;
}

export type EditorStateListener = (state: TransientEditorState) => void;

export class EditorStateStore {
  private state: TransientEditorState;
  private readonly listeners = new Set<EditorStateListener>();

  constructor(initial: TransientEditorState) {
    this.state = initial;
  }

  getSnapshot(): TransientEditorState {
    return this.state;
  }

  subscribe(listener: EditorStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setState(partial: Partial<TransientEditorState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of [...this.listeners]) {
      listener(this.state);
    }
  }

  update(updater: (prev: TransientEditorState) => TransientEditorState): void {
    const next = updater(this.state);
    if (next === this.state) return;
    this.state = next;
    for (const listener of [...this.listeners]) {
      listener(this.state);
    }
  }

  clearSelection(): void {
    if (this.state.selectedNoteIds.size === 0) return;
    this.setState({ selectedNoteIds: new Set() });
  }

  selectSingle(noteId: string): void {
    if (this.state.selectedNoteIds.size === 1 && this.state.selectedNoteIds.has(noteId)) return;
    this.setState({ selectedNoteIds: new Set([noteId]) });
  }

  toggleSelection(noteId: string): void {
    const next = new Set(this.state.selectedNoteIds);
    if (next.has(noteId)) next.delete(noteId);
    else next.add(noteId);
    this.setState({ selectedNoteIds: next });
  }

  setSelection(noteIds: Iterable<string>): void {
    this.setState({ selectedNoteIds: new Set(noteIds) });
  }

  clearControlSelection(): void {
    if (this.state.selectedControlEventIds.size === 0) return;
    this.setState({ selectedControlEventIds: new Set() });
  }

  setControlSelection(eventIds: Iterable<string>): void {
    this.setState({ selectedControlEventIds: new Set(eventIds) });
  }

  toggleControlSelection(eventId: string): void {
    const next = new Set(this.state.selectedControlEventIds);
    if (next.has(eventId)) next.delete(eventId);
    else next.add(eventId);
    this.setState({ selectedControlEventIds: next });
  }

  clearTransientInteraction(): void {
    if (
      this.state.marquee === null &&
      this.state.transientGhosts.length === 0 &&
      this.state.suppressedNoteIds.size === 0 &&
      this.state.transientVelocityOverrides.size === 0 &&
      this.state.transientControlGhosts.length === 0 &&
      this.state.suppressedControlEventIds.size === 0
    ) {
      return;
    }
    this.setState({
      marquee: null,
      transientGhosts: [],
      suppressedNoteIds: new Set(),
      transientVelocityOverrides: new Map(),
      transientControlGhosts: [],
      suppressedControlEventIds: new Set(),
    });
  }

  dispose(): void {
    this.listeners.clear();
  }
}
