/**
 * Headless UI-Independent Piano Roll Controller (`PianoRollController`).
 *
 * Orchestrates:
 * - Canonical `MusicIrScoreDocument` (never mutates persisted revisions)
 * - Transient `EditorStateStore` (selection, tool, viewport, marquee, drag ghosts)
 * - Command-based `CommandHistory` (undo/redo with logical grouping & dirty tracking)
 * - `NoteSpatialIndex` (`O(log N + K)` viewport culling)
 * - `PianoRollPlaybackBridge` (single audio scheduler via `@mis/piano-playback`)
 * - Optional `ScoreRevisionPersistencePort` (optimistic concurrency revision saves)
 * - Unified Pointer / Wheel / Touch / Keyboard interaction state machine
 * - 3-layer Canvas 2D renderer with dirty flags + `requestAnimationFrame` overlay loop
 *
 * Zero React or Next.js imports!
 */

import {
  getBarBeatPosition,
  type MusicIrControlEvent,
  type MusicIrNoteEvent,
  type MusicIrScoreDocument,
} from '@mis/music-ir';
import type {
  AudioClockPort,
  PianoAudioRenderer,
  PianoPlaybackEngine,
} from '@mis/piano-playback';
import {
  CompositeCommand,
  CreateNotesCommand,
  DeleteNotesCommand,
  DuplicateNotesCommand,
  MoveNotesCommand,
  PasteNotesCommand,
  ResizeNotesCommand,
} from '../commands/commands.js';
import {
  CreateControlEventsCommand,
  DeleteControlEventsCommand,
  MoveControlEventsCommand,
  SetNoteVelocitiesCommand,
  UpdateControlEventValuesCommand,
  type NoteVelocityUpdate,
} from '../commands/expression-commands.js';
import {
  SUSTAIN_PEDAL_ON_THRESHOLD,
  validateCcValue,
  validateControlTick,
  validateVelocityValue,
} from '../commands/note-helpers.js';
import type { CommandExecutionResult, PianoRollCommand } from '../commands/types.js';
import { tickToX, xToTick, yToMidi } from '../core/coordinates.js';
import { clampPianoMidi, midiToRowIndex } from '../core/pitch.js';
import { getSnapStepTicks, snapTickToGrid, type SnapDivision } from '../core/snap.js';
import type { TimelineGridMarkers } from '../core/timeline-grid.js';
import {
  clampViewport,
  createDefaultViewport,
  fitViewportToNotes,
  scrollViewportBy,
  zoomHorizontalAt,
  zoomVerticalAt,
  type PianoRollViewport,
} from '../core/viewport.js';
import { CommandHistory, type HistorySnapshot } from '../history/command-history.js';
import {
  hitTestCc64Event,
  hitTestNoteAtPoint,
  hitTestPianoKeyboard,
  hitTestVelocityStem,
  laneYToCc64,
  laneYToVelocity,
  queryNotesIntersectingMarquee,
} from '../interactions/hit-test.js';
import { ControlEventIndex } from '../performance/control-index.js';
import { NoteSpatialIndex } from '../performance/spatial-index.js';
import {
  renderGridLayer,
  renderKeyboardCanvas,
  renderNotesLayer,
  renderOverlayLayer,
  renderRulerCanvas,
  syncCanvasResolution,
} from '../renderer/canvas-renderer.js';
import { renderCc64LaneCanvas, renderVelocityLaneCanvas } from '../renderer/lane-renderer.js';
import { DEFAULT_PIANO_ROLL_THEME, type PianoRollTheme } from '../renderer/theme.js';
import {
  EditorStateStore,
  normalizeMarquee,
  type ClipboardNotePayload,
  type EditorTool,
  type LaneConfig,
  type ResizeEdge,
  type TransientControlGhost,
  type TransientEditorState,
  type TransientNoteGhost,
} from '../state/editor-state.js';
import { PianoAuditionController } from './audition-controller.js';
import { PianoRollPlaybackBridge, type PlaybackBridgeSnapshot } from './playback-bridge.js';
import type {
  LoadedScoreEnvelope,
  SaveRevisionResponse,
  ScoreRevisionPersistencePort,
} from './revision-persistence.js';

export interface PianoRollLaneRefs {
  velocityCanvas?: HTMLCanvasElement | null;
  cc64Canvas?: HTMLCanvasElement | null;
  velocityPlayheadEl?: HTMLElement | null;
  cc64PlayheadEl?: HTMLElement | null;
}

export interface PianoRollCanvasRefs extends PianoRollLaneRefs {
  readonly gridCanvas: HTMLCanvasElement;
  readonly notesCanvas: HTMLCanvasElement;
  readonly overlayCanvas: HTMLCanvasElement;
  readonly keyboardCanvas: HTMLCanvasElement;
  readonly rulerCanvas: HTMLCanvasElement;
  readonly keyboardWidthPx: number;
  readonly rulerHeightPx: number;
}

export interface PianoRollControllerSnapshot {
  readonly document: MusicIrScoreDocument;
  readonly revisionId: string | null;
  readonly version: number;
  readonly editor: TransientEditorState;
  readonly history: HistorySnapshot;
  readonly playback: PlaybackBridgeSnapshot;
  readonly noteCount: number;
  readonly selectedCount: number;
  readonly controlEventCount: number;
  readonly selectedControlCount: number;
  readonly activeAuditionPitches: readonly number[];
  readonly isSaving: boolean;
}

type DragSession =
  | {
      readonly kind: 'move';
      readonly anchorNoteId: string;
      readonly anchorOrigOnset: number;
      readonly anchorOrigPitch: number;
      readonly startTickRaw: number;
      readonly startMidi: number;
      readonly originals: readonly MusicIrNoteEvent[];
      lastDeltaTicks: number;
      lastDeltaPitch: number;
    }
  | {
      readonly kind: 'resize';
      readonly edge: ResizeEdge;
      readonly anchorOrigTick: number;
      readonly originals: readonly MusicIrNoteEvent[];
      lastDeltaTicks: number;
    }
  | {
      readonly kind: 'draw';
      readonly pitchMidi: number;
      readonly anchorOnsetTick: number;
      currentDurationTicks: number;
    }
  | {
      readonly kind: 'marquee';
      readonly additive: boolean;
      readonly baseSelection: ReadonlySet<string>;
      readonly startX: number;
      readonly startY: number;
    }
  | {
      readonly kind: 'velocity';
      readonly laneHeight: number;
      readonly mode: 'absolute' | 'relative';
      readonly anchorOrigVelocity: number | null;
      readonly targets: readonly { readonly noteId: string; readonly origVelocity: number | null }[];
      currentOverrides: Map<string, number>;
    }
  | {
      readonly kind: 'cc64';
      readonly laneHeight: number;
      readonly anchorOrigTick: number;
      readonly anchorOrigValue: number;
      readonly startTickRaw: number;
      readonly startY: number;
      readonly originals: readonly MusicIrControlEvent[];
      lastDeltaTicks: number;
      lastDeltaValue: number;
    };

export class PianoRollController {
  readonly store: EditorStateStore;
  readonly history: CommandHistory;
  readonly spatialIndex: NoteSpatialIndex;
  readonly controlIndex: ControlEventIndex;
  readonly playback: PianoRollPlaybackBridge;
  readonly audition: PianoAuditionController | null;

  private document: MusicIrScoreDocument;
  private revisionId: string | null;
  private version: number;
  private readonly persistence: ScoreRevisionPersistencePort | null;
  private readonly theme: PianoRollTheme;
  private readonly ownsAudition: boolean;

  private canvases: PianoRollCanvasRefs | null = null;
  private rafId: number | null = null;
  private dirtyGrid = true;
  private dirtyNotes = true;
  private dirtyOverlay = true;
  private dirtyKeyboard = true;
  private dirtyRuler = true;
  private dirtyVelocity = true;
  private dirtyCc64 = true;
  private cachedGrid: TimelineGridMarkers | null = null;

  // Reusable scratch arrays (zero per-frame heap allocations inside rAF!)
  private readonly scratchVisible: MusicIrNoteEvent[] = [];
  private readonly scratchActive: MusicIrNoteEvent[] = [];
  private readonly scratchVelocityVisible: MusicIrNoteEvent[] = [];
  private readonly scratchCc64Visible: MusicIrControlEvent[] = [];
  private readonly scratchActivePitches = new Set<number>();
  private readonly scratchCombinedPitches = new Set<number>();
  private lastRenderedActiveKey = '';
  private lastRenderedPlayheadTick = -1;
  private lastRenderedLanePlayheadX = Number.NaN;
  private lastRenderedDpr = 0;

  private editGeneration = 0;
  private savePromise: Promise<SaveRevisionResponse> | null = null;
  private lastSavedDocument: MusicIrScoreDocument;

  private drag: DragSession | null = null;
  private readonly activeTouches = new Map<number, { x: number; y: number }>();
  private readonly activeKeyboardPointers = new Map<number, number>();
  private lastPinchDistX: number | null = null;

  private readonly listeners = new Set<(snap: PianoRollControllerSnapshot) => void>();
  private readonly unsubPlayback: () => void;
  private readonly unsubAudition: (() => void) | null = null;
  private disposed = false;

  // Telemetry counters for performance benchmarking
  renderedGridPasses = 0;
  renderedNotePasses = 0;
  renderedOverlayPasses = 0;
  renderedVelocityPasses = 0;
  renderedCc64Passes = 0;
  renderedKeyboardPasses = 0;
  renderedRulerPasses = 0;
  lastCulledNoteCount = 0;

  constructor(options: {
    initialDocument: MusicIrScoreDocument;
    revisionId?: string | null;
    version?: number;
    readOnly?: boolean;
    maxHistoryEntries?: number;
    defaultNewNoteVelocity?: number | null;
    playbackEngine?: PianoPlaybackEngine | null;
    audioClock?: AudioClockPort | null;
    audioRenderer?: PianoAudioRenderer | null;
    audition?: PianoAuditionController | null;
    persistence?: ScoreRevisionPersistencePort | null;
    theme?: PianoRollTheme;
    initialViewport?: PianoRollViewport;
    initialLanes?: {
      velocity?: Partial<LaneConfig>;
      cc64?: Partial<LaneConfig>;
    };
  }) {
    this.document = options.initialDocument;
    this.lastSavedDocument = options.initialDocument;
    this.revisionId = options.revisionId ?? options.initialDocument.revision_id ?? null;
    this.version = options.version ?? 1;
    this.persistence = options.persistence ?? null;
    this.theme = options.theme ?? DEFAULT_PIANO_ROLL_THEME;

    if (options.defaultNewNoteVelocity !== undefined) {
      validateVelocityValue(options.defaultNewNoteVelocity);
    }

    const firstTrackId = this.document.tracks[0]?.track_id ?? null;
    const viewport =
      options.initialViewport ?? createDefaultViewport(1000, 560, this.document.ppq);

    this.store = new EditorStateStore({
      activeTrackId: firstTrackId,
      tool: 'select',
      snapDivision: 'sixteenth',
      defaultNoteDurationTicks: this.document.ppq, // 1 quarter note default
      defaultNewNoteVelocity: options.defaultNewNoteVelocity ?? null,
      viewport,
      selectedNoteIds: new Set(),
      hoveredNoteId: null,
      hoveredResizeEdge: null,
      hoveredMidiPitch: null,
      focusedKeyboardMidi: null,
      hoveredVelocityNoteId: null,
      selectedControlEventIds: new Set(),
      hoveredControlEventId: null,
      marquee: null,
      transientGhosts: [],
      suppressedNoteIds: new Set(),
      transientVelocityOverrides: new Map(),
      transientControlGhosts: [],
      suppressedControlEventIds: new Set(),
      lanes: {
        velocity: {
          visible: options.initialLanes?.velocity?.visible ?? true,
          collapsed: options.initialLanes?.velocity?.collapsed ?? false,
          heightPx: clampLaneHeight(options.initialLanes?.velocity?.heightPx ?? 108),
        },
        cc64: {
          visible: options.initialLanes?.cc64?.visible ?? true,
          collapsed: options.initialLanes?.cc64?.collapsed ?? false,
          heightPx: clampLaneHeight(options.initialLanes?.cc64?.heightPx ?? 84),
        },
      },
      clipboard: [],
      readOnly: options.readOnly ?? false,
    });

    this.history = new CommandHistory({ maxEntries: options.maxHistoryEntries ?? 200 });
    this.history.markSaved();

    this.spatialIndex = new NoteSpatialIndex();
    this.controlIndex = new ControlEventIndex();
    this.rebuildSpatialIndex();
    this.rebuildControlIndex();

    if (options.audition !== undefined) {
      this.audition = options.audition;
      this.ownsAudition = false;
    } else if (options.audioClock && options.audioRenderer) {
      this.audition = new PianoAuditionController(options.audioClock, options.audioRenderer);
      this.ownsAudition = true;
    } else {
      this.audition = null;
      this.ownsAudition = false;
    }

    if (this.audition) {
      this.unsubAudition = this.audition.subscribe(() => {
        this.dirtyKeyboard = true;
        this.emit();
      });
    }

    this.playback = new PianoRollPlaybackBridge(options.playbackEngine ?? null);
    this.playback.setDocument(this.document);
    this.unsubPlayback = this.playback.subscribe(() => {
      this.dirtyOverlay = true;
      this.dirtyRuler = true;
      this.dirtyKeyboard = true;
      this.emit();
    });
  }

  getDocument(): MusicIrScoreDocument {
    return this.document;
  }

  getActiveTrackNotes(): readonly MusicIrNoteEvent[] {
    const tid = this.store.getSnapshot().activeTrackId;
    if (!tid) return [];
    return this.document.tracks.find((t) => t.track_id === tid)?.notes ?? [];
  }

  getActiveTrackControls(): readonly MusicIrControlEvent[] {
    const tid = this.store.getSnapshot().activeTrackId;
    if (!tid) return [];
    return this.document.tracks.find((t) => t.track_id === tid)?.control_events ?? [];
  }

  getTotalTimelineTicks(): number {
    return Math.max(this.document.ppq * 16, this.document.duration_ticks + this.document.ppq * 8);
  }

  getSnapshot(): PianoRollControllerSnapshot {
    const editor = this.store.getSnapshot();
    return {
      document: this.document,
      revisionId: this.revisionId,
      version: this.version,
      editor,
      history: this.history.getSnapshot(),
      playback: this.playback.getSnapshot(),
      noteCount: this.spatialIndex.size,
      selectedCount: editor.selectedNoteIds.size,
      controlEventCount: this.controlIndex.size,
      selectedControlCount: editor.selectedControlEventIds.size,
      activeAuditionPitches: this.audition ? [...this.audition.getActivePitches()].sort((a, b) => a - b) : [],
      isSaving: this.savePromise !== null,
    };
  }

  isSaving(): boolean {
    return this.savePromise !== null;
  }

  subscribe(listener: (snap: PianoRollControllerSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Loads a new persisted score envelope (clears history & transient selection cleanly).
   */
  loadPersistedEnvelope(envelope: LoadedScoreEnvelope): void {
    this.document = envelope.document;
    this.lastSavedDocument = envelope.document;
    this.revisionId = envelope.currentRevisionId;
    this.version = envelope.version;
    this.editGeneration += 1;
    this.drag = null;
    this.releaseAllAudition();
    this.history.clear();
    this.history.markSaved();
    const firstTrackId = this.document.tracks[0]?.track_id ?? null;
    this.store.setState({
      activeTrackId: firstTrackId,
      selectedNoteIds: new Set(),
      selectedControlEventIds: new Set(),
      marquee: null,
      transientGhosts: [],
      suppressedNoteIds: new Set(),
      transientVelocityOverrides: new Map(),
      transientControlGhosts: [],
      suppressedControlEventIds: new Set(),
    });
    this.rebuildSpatialIndex();
    this.rebuildControlIndex();
    this.playback.setDocument(this.document);
    this.markAllDirty();
    this.emit();
  }

  /**
   * Persists the current in-memory canonical Music IR document as a new immutable revision
   * with strict optimistic concurrency (`expectedParentRevisionId` + `expectedVersion`).
   * On failure or HTTP 409 conflict, local edits & Undo/Redo history remain completely preserved!
   */
  async saveRevision(changeSummary?: string): Promise<SaveRevisionResponse> {
    if (!this.persistence) {
      throw new Error('No ScoreRevisionPersistencePort configured on PianoRollController.');
    }
    if (this.store.getSnapshot().readOnly) {
      throw new Error('Cannot save revision in read-only mode.');
    }
    if (!this.revisionId) {
      throw new Error('Cannot save revision without an expectedParentRevisionId.');
    }
    if (this.savePromise) {
      return this.savePromise;
    }

    const genAtStart = this.editGeneration;
    const markerAtStart = this.history.getCurrentMarkerId();
    const baselineRevisionId = this.revisionId;
    const baselineVersion = this.version;
    const documentSnapshot = this.document;

    const pending = this.persistence
      .saveRevision({
        workspaceId: documentSnapshot.workspace_id,
        scoreId: documentSnapshot.score_id,
        expectedParentRevisionId: baselineRevisionId,
        expectedVersion: baselineVersion,
        document: documentSnapshot,
        changeSummary,
      })
      .then((res) => {
        if (this.disposed || this.revisionId !== baselineRevisionId) {
          return res;
        }
        // Always advance lineage to the newly persisted server revision.
        this.revisionId = res.revision.id;
        this.version = res.version;
        if (this.editGeneration === genAtStart) {
          // No mid-flight local edits: adopt server-stamped canonical document without wiping Undo/Redo.
          this.document = res.document;
          this.lastSavedDocument = res.document;
          this.history.markSaved();
          this.playback.setDocument(this.document);
        } else {
          // User edited while save was in flight: preserve newer local edits and keep `isDirty` true!
          this.lastSavedDocument = documentSnapshot;
          this.history.markSavedAt(markerAtStart);
        }
        return res;
      })
      .finally(() => {
        if (this.savePromise === pending) {
          this.savePromise = null;
        }
        if (!this.disposed) {
          this.emit();
        }
      });

    this.savePromise = pending;
    this.emit();
    return pending;
  }

  /**
   * Switches the active visible/editable track in multi-track scores without mutating Music IR.
   */
  setActiveTrack(trackId: string): boolean {
    const exists = this.document.tracks.some((t) => t.track_id === trackId);
    if (!exists || this.store.getSnapshot().activeTrackId === trackId) return false;
    this.drag = null;
    this.store.clearTransientInteraction();
    this.store.setState({
      activeTrackId: trackId,
      selectedNoteIds: new Set(),
      selectedControlEventIds: new Set(),
    });
    this.rebuildSpatialIndex();
    this.rebuildControlIndex();
    this.markAllDirty();
    this.emit();
    return true;
  }

  /**
   * Persists a validated, imported Canonical Music IR document as a new immutable revision using
   * the controller's live optimistic-concurrency lineage (`revisionId` + `version`).
   *
   * On HTTP 409 conflict or any failure, the current in-memory document, unsaved edits, and
   * Undo/Redo history remain completely untouched.
   */
  async importDocumentAsRevision(
    document: MusicIrScoreDocument,
    changeSummary = 'Imported Standard MIDI File',
  ): Promise<SaveRevisionResponse> {
    if (!this.persistence) {
      throw new Error('No ScoreRevisionPersistencePort configured on PianoRollController.');
    }
    if (this.store.getSnapshot().readOnly) {
      throw new Error('Cannot import MIDI in read-only mode.');
    }
    if (!this.revisionId) {
      throw new Error('Cannot import MIDI without an expectedParentRevisionId.');
    }
    if (this.savePromise) {
      throw new Error('Another save operation is already in progress. Wait for it to finish and try again.');
    }

    const baselineRevisionId = this.revisionId;
    const baselineVersion = this.version;
    const targetWorkspaceId = this.document.workspace_id;
    const targetScoreId = this.document.score_id;
    const targetProjectId = this.document.project_id;

    const alignedDoc: MusicIrScoreDocument = {
      ...document,
      workspace_id: targetWorkspaceId,
      project_id: targetProjectId,
      score_id: targetScoreId,
      parent_revision_id: baselineRevisionId,
    };

    const pending = this.persistence
      .saveRevision({
        workspaceId: targetWorkspaceId,
        scoreId: targetScoreId,
        expectedParentRevisionId: baselineRevisionId,
        expectedVersion: baselineVersion,
        document: alignedDoc,
        changeSummary,
      })
      .then((res) => {
        if (this.disposed) return res;
        if (this.playback.isPlaying()) {
          this.playback.stop();
        }
        this.loadPersistedEnvelope({
          scoreId: res.scoreId,
          workspaceId: res.document.workspace_id,
          projectId: res.document.project_id,
          title: res.document.title,
          currentRevisionId: res.revision.id,
          version: res.version,
          currentRevision: res.revision,
          document: res.document,
        });
        return res;
      })
      .finally(() => {
        if (this.savePromise === pending) {
          this.savePromise = null;
        }
        if (!this.disposed) {
          this.emit();
        }
      });

    this.savePromise = pending;
    this.emit();
    return pending;
  }

  /**
   * Returns the baseline Canonical Music IR document of the currently persisted head revision
   * (used for strictly factual diff-based save descriptions without extra network fetches).
   */
  getLastSavedDocument(): MusicIrScoreDocument {
    return this.lastSavedDocument;
  }

  /**
   * Restores a historical immutable revision by creating a NEW immutable head revision
   * via the backend restore endpoint (`expectedParentRevisionId` + `expectedVersion`).
   * On HTTP 409 conflict or any failure, current local edits and Undo/Redo remain untouched.
   */
  async restoreRevision(
    targetRevisionId: string,
    changeSummary?: string,
  ): Promise<SaveRevisionResponse> {
    if (!this.persistence?.restoreRevision) {
      throw new Error('Configured persistence adapter does not support restoreRevision().');
    }
    if (this.store.getSnapshot().readOnly) {
      throw new Error('Cannot restore revision in read-only mode.');
    }
    if (!this.revisionId) {
      throw new Error('Cannot restore revision without an expectedParentRevisionId.');
    }
    if (this.savePromise) {
      throw new Error('Another save operation is already in progress. Wait for it to finish and try again.');
    }

    const baselineRevisionId = this.revisionId;
    const baselineVersion = this.version;
    const pending = this.persistence
      .restoreRevision({
        workspaceId: this.document.workspace_id,
        scoreId: this.document.score_id,
        targetRevisionId,
        expectedParentRevisionId: baselineRevisionId,
        expectedVersion: baselineVersion,
        changeSummary,
      })
      .then((res) => {
        if (this.disposed) return res;
        if (this.playback.isPlaying()) {
          this.playback.stop();
        }
        this.loadPersistedEnvelope({
          scoreId: res.scoreId,
          workspaceId: res.document.workspace_id,
          projectId: res.document.project_id,
          title: res.document.title,
          currentRevisionId: res.revision.id,
          version: res.version,
          currentRevision: res.revision,
          document: res.document,
        });
        return res;
      })
      .finally(() => {
        if (this.savePromise === pending) {
          this.savePromise = null;
        }
        if (!this.disposed) {
          this.emit();
        }
      });

    this.savePromise = pending;
    this.emit();
    return pending;
  }

  // ---------------------------------------------------------------------------
  // Command Execution & History
  // ---------------------------------------------------------------------------

  executeCommand(command: PianoRollCommand): boolean {
    if (this.store.getSnapshot().readOnly) return false;
    const res = this.history.execute(command, this.document);
    if (res.document === this.document) return false;
    this.applyDocumentChange(res);
    return true;
  }

  undo(): boolean {
    if (this.store.getSnapshot().readOnly) return false;
    const res = this.history.undo(this.document);
    if (!res) return false;
    this.applyDocumentChange(res);
    return true;
  }

  redo(): boolean {
    if (this.store.getSnapshot().readOnly) return false;
    const res = this.history.redo(this.document);
    if (!res) return false;
    this.applyDocumentChange(res);
    return true;
  }

  // ---------------------------------------------------------------------------
  // High-Level Editing Helpers
  // ---------------------------------------------------------------------------

  setTool(tool: EditorTool): void {
    this.drag = null;
    this.store.clearTransientInteraction();
    this.store.setState({ tool });
    this.dirtyNotes = true;
    this.dirtyOverlay = true;
    this.emit();
  }

  setSnapDivision(snapDivision: SnapDivision): void {
    this.store.setState({ snapDivision });
    this.dirtyGrid = true;
    this.dirtyRuler = true;
    this.emit();
  }

  setReadOnly(readOnly: boolean): void {
    this.drag = null;
    this.store.clearTransientInteraction();
    this.store.setState({ readOnly });
    this.emit();
  }

  selectAll(): void {
    const ids = this.getActiveTrackNotes().map((n) => n.note_id);
    this.store.setSelection(ids);
    if (this.store.getSnapshot().selectedControlEventIds.size > 0) {
      this.store.clearControlSelection();
      this.dirtyCc64 = true;
    }
    this.dirtyNotes = true;
    this.dirtyVelocity = true;
    this.emit();
  }

  selectVisible(): void {
    const vp = this.store.getSnapshot().viewport;
    const visible = this.spatialIndex.queryVisible(
      Math.max(0, Math.floor(vp.scrollX / vp.pixelsPerTick)),
      Math.ceil((vp.scrollX + vp.width) / vp.pixelsPerTick),
      21,
      108,
    );
    this.store.setSelection(visible.map((n) => n.note_id));
    if (this.store.getSnapshot().selectedControlEventIds.size > 0) {
      this.store.clearControlSelection();
      this.dirtyCc64 = true;
    }
    this.dirtyNotes = true;
    this.dirtyVelocity = true;
    this.emit();
  }

  clearSelection(): void {
    this.store.clearSelection();
    if (this.store.getSnapshot().selectedControlEventIds.size > 0) {
      this.store.clearControlSelection();
      this.dirtyCc64 = true;
    }
    this.dirtyNotes = true;
    this.dirtyVelocity = true;
    this.emit();
  }

  deleteSelected(): boolean {
    const st = this.store.getSnapshot();
    if (!st.activeTrackId || st.selectedNoteIds.size === 0) return false;
    return this.executeCommand(new DeleteNotesCommand(st.activeTrackId, [...st.selectedNoteIds]));
  }

  duplicateSelected(offsetTicks?: number): boolean {
    const st = this.store.getSnapshot();
    if (!st.activeTrackId || st.selectedNoteIds.size === 0) return false;
    return this.executeCommand(
      new DuplicateNotesCommand(st.activeTrackId, [...st.selectedNoteIds], offsetTicks),
    );
  }

  copySelected(): number {
    const st = this.store.getSnapshot();
    if (st.selectedNoteIds.size === 0) return 0;
    const selected = this.getActiveTrackNotes().filter((n) => st.selectedNoteIds.has(n.note_id));
    if (selected.length === 0) return 0;
    const minOnset = Math.min(...selected.map((n) => n.onset_ticks));
    const payload: ClipboardNotePayload[] = selected.map((n) => ({
      relativeOnsetTicks: n.onset_ticks - minOnset,
      durationTicks: n.duration_ticks,
      pitchMidi: n.pitch_midi,
      velocity: n.velocity,
      releaseVelocity: n.release_velocity,
      hand: n.hand,
      staff: n.staff,
      voice: n.voice,
      articulations: n.articulations ? [...n.articulations] : undefined,
      metadata: n.metadata ? { ...n.metadata } : undefined,
    }));
    this.store.setState({ clipboard: payload });
    this.emit();
    return payload.length;
  }

  pasteAtPlayhead(): boolean {
    const st = this.store.getSnapshot();
    if (!st.activeTrackId || st.clipboard.length === 0) return false;
    const targetTick = snapTickToGrid(
      this.playback.getLivePlayheadTick(),
      st.snapDivision,
      this.document.ppq,
      this.document.time_signature_map,
    );
    return this.executeCommand(new PasteNotesCommand(st.activeTrackId, st.clipboard, targetTick));
  }

  // ---------------------------------------------------------------------------
  // Phase 06.2 — Expression Editing Helpers (Velocity, CC64, Lanes, Audition)
  // ---------------------------------------------------------------------------

  setDefaultNewNoteVelocity(velocity: number | null): void {
    validateVelocityValue(velocity);
    if (this.store.getSnapshot().defaultNewNoteVelocity === velocity) return;
    this.store.setState({ defaultNewNoteVelocity: velocity });
    this.emit();
  }

  setNoteVelocities(updates: readonly NoteVelocityUpdate[]): boolean {
    const st = this.store.getSnapshot();
    if (!st.activeTrackId || updates.length === 0) return false;
    return this.executeCommand(new SetNoteVelocitiesCommand(st.activeTrackId, updates));
  }

  setSelectedVelocities(velocity: number | null): boolean {
    const st = this.store.getSnapshot();
    if (!st.activeTrackId || st.selectedNoteIds.size === 0) return false;
    validateVelocityValue(velocity);
    const updates: NoteVelocityUpdate[] = [...st.selectedNoteIds].map((noteId) => ({
      noteId,
      velocity,
    }));
    return this.executeCommand(new SetNoteVelocitiesCommand(st.activeTrackId, updates));
  }

  createCc64Event(tick: number, value: number, eventId?: string): boolean {
    const st = this.store.getSnapshot();
    if (!st.activeTrackId) return false;
    const safeTick = Math.max(0, Math.round(tick));
    const safeVal = Math.max(0, Math.min(127, Math.round(value)));
    validateControlTick(safeTick);
    validateCcValue(safeVal);
    return this.executeCommand(
      new CreateControlEventsCommand(st.activeTrackId, [{ eventId, tick: safeTick, value: safeVal }]),
    );
  }

  moveSelectedCc64Events(deltaTicks: number): boolean {
    const st = this.store.getSnapshot();
    if (!st.activeTrackId || st.selectedControlEventIds.size === 0) return false;
    return this.executeCommand(
      new MoveControlEventsCommand(st.activeTrackId, [...st.selectedControlEventIds], deltaTicks),
    );
  }

  updateSelectedCc64Values(value: number): boolean {
    const st = this.store.getSnapshot();
    if (!st.activeTrackId || st.selectedControlEventIds.size === 0) return false;
    validateCcValue(value);
    const updates = [...st.selectedControlEventIds].map((eventId) => ({ eventId, value }));
    return this.executeCommand(new UpdateControlEventValuesCommand(st.activeTrackId, updates));
  }

  deleteSelectedCc64Events(): boolean {
    const st = this.store.getSnapshot();
    if (!st.activeTrackId || st.selectedControlEventIds.size === 0) return false;
    return this.executeCommand(
      new DeleteControlEventsCommand(st.activeTrackId, [...st.selectedControlEventIds]),
    );
  }

  setLaneConfig(lane: 'velocity' | 'cc64', patch: Partial<LaneConfig>): void {
    const cur = this.store.getSnapshot().lanes;
    const prev = cur[lane];
    const next: LaneConfig = {
      visible: patch.visible ?? prev.visible,
      collapsed: patch.collapsed ?? prev.collapsed,
      heightPx: patch.heightPx !== undefined ? clampLaneHeight(patch.heightPx) : prev.heightPx,
    };
    if (
      next.visible === prev.visible &&
      next.collapsed === prev.collapsed &&
      next.heightPx === prev.heightPx
    ) {
      return;
    }
    this.store.setState({ lanes: { ...cur, [lane]: next } });
    if (lane === 'velocity') this.dirtyVelocity = true;
    else this.dirtyCc64 = true;
    this.lastRenderedLanePlayheadX = Number.NaN;
    this.emit();
  }

  setFocusedKeyboardMidi(midi: number | null): void {
    const next = midi === null ? null : clampPianoMidi(midi);
    if (this.store.getSnapshot().focusedKeyboardMidi === next) return;
    this.store.setState({ focusedKeyboardMidi: next });
    this.dirtyKeyboard = true;
    this.emit();
  }

  auditionKeyDown(midiPitch: number, velocity?: number): void {
    this.audition?.noteOn(midiPitch, velocity);
  }

  auditionKeyUp(midiPitch: number): void {
    this.audition?.noteOff(midiPitch);
  }

  releaseAllAudition(): void {
    this.activeKeyboardPointers.clear();
    this.audition?.releaseAll();
  }

  // ---------------------------------------------------------------------------
  // Viewport Controls
  // ---------------------------------------------------------------------------

  setViewportSize(width: number, height: number): void {
    const cur = this.store.getSnapshot().viewport;
    const next = clampViewport({ ...cur, width, height }, this.getTotalTimelineTicks());
    this.store.setState({ viewport: next });
    this.markAllDirty();
    this.emit();
  }

  zoomHorizontal(factor: number, anchorX?: number): void {
    const cur = this.store.getSnapshot().viewport;
    const next = zoomHorizontalAt(
      cur,
      factor,
      anchorX ?? cur.width / 2,
      this.getTotalTimelineTicks(),
    );
    this.store.setState({ viewport: next });
    this.markAllDirty();
    this.emit();
  }

  zoomVertical(factor: number, anchorY?: number): void {
    const cur = this.store.getSnapshot().viewport;
    const next = zoomVerticalAt(
      cur,
      factor,
      anchorY ?? cur.height / 2,
      this.getTotalTimelineTicks(),
    );
    this.store.setState({ viewport: next });
    this.markAllDirty();
    this.emit();
  }

  scrollBy(deltaX: number, deltaY: number): void {
    const cur = this.store.getSnapshot().viewport;
    const next = scrollViewportBy(cur, deltaX, deltaY, this.getTotalTimelineTicks());
    if (next.scrollX === cur.scrollX && next.scrollY === cur.scrollY) return;
    this.store.setState({ viewport: next });
    this.markAllDirty();
    this.emit();
  }

  /**
   * Pure viewport scroll to center the grid around `(tick, pitchMidi)` for diff navigation.
   * Never mutates Music IR, selection, or Undo/Redo dirty state.
   */
  scrollToPosition(tick: number, pitchMidi?: number | null): void {
    const cur = this.store.getSnapshot().viewport;
    const safeTick = Math.max(0, tick);
    const targetScrollX = Math.max(0, safeTick * cur.pixelsPerTick - cur.width * 0.25);
    const targetScrollY =
      typeof pitchMidi === 'number' && Number.isFinite(pitchMidi)
        ? Math.max(0, midiToRowIndex(clampPianoMidi(pitchMidi)) * cur.rowHeightPx - cur.height * 0.45)
        : cur.scrollY;
    const next = clampViewport(
      { ...cur, scrollX: targetScrollX, scrollY: targetScrollY },
      Math.max(this.getTotalTimelineTicks(), safeTick + this.document.ppq * 4),
    );
    this.store.setState({ viewport: next });
    this.markAllDirty();
    this.emit();
  }

  fitToProject(): void {
    const cur = this.store.getSnapshot().viewport;
    const next = fitViewportToNotes(
      cur,
      this.getActiveTrackNotes(),
      this.document.duration_ticks,
      this.document.ppq,
    );
    this.store.setState({ viewport: next });
    this.markAllDirty();
    this.emit();
  }

  fitToSelection(): void {
    const st = this.store.getSnapshot();
    const selected = this.getActiveTrackNotes().filter((n) => st.selectedNoteIds.has(n.note_id));
    if (selected.length === 0) {
      this.fitToProject();
      return;
    }
    const next = fitViewportToNotes(
      st.viewport,
      selected,
      this.document.duration_ticks,
      this.document.ppq,
    );
    this.store.setState({ viewport: next });
    this.markAllDirty();
    this.emit();
  }

  // ---------------------------------------------------------------------------
  // Unified Pointer / Wheel / Touch / Keyboard Interactions
  // ---------------------------------------------------------------------------

  onGridPointerDown(evt: {
    x: number;
    y: number;
    pointerId?: number;
    pointerType?: string;
    button?: number;
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
  }): void {
    if ((evt.button ?? 0) !== 0) return;

    // Multi-touch pinch tracking (two active touch pointers)
    if (evt.pointerType === 'touch' && evt.pointerId !== undefined) {
      this.activeTouches.set(evt.pointerId, { x: evt.x, y: evt.y });
      if (this.activeTouches.size === 2) {
        const pts = [...this.activeTouches.values()];
        this.lastPinchDistX = Math.max(10, Math.abs(pts[0]!.x - pts[1]!.x));
        this.cancelDrag();
        return;
      }
    }

    const st = this.store.getSnapshot();
    const hit = hitTestNoteAtPoint(this.spatialIndex, evt.x, evt.y, st.viewport);
    const toggleMod = Boolean(evt.ctrlKey || evt.metaKey);

    // ERASE tool
    if (st.tool === 'erase') {
      if (!st.readOnly && hit && st.activeTrackId) {
        this.executeCommand(new DeleteNotesCommand(st.activeTrackId, [hit.note.note_id]));
      }
      return;
    }

    // Hit an existing note
    if (hit && st.tool !== 'draw') {
      if (st.selectedControlEventIds.size > 0) {
        this.store.clearControlSelection();
        this.dirtyCc64 = true;
      }
      if (hit.edge !== null && !st.readOnly) {
        // Ensure hit note is selected
        const targetIds = st.selectedNoteIds.has(hit.note.note_id)
          ? [...st.selectedNoteIds]
          : [hit.note.note_id];
        this.store.setSelection(targetIds);
        const originals = targetIds
          .map((id) => this.spatialIndex.getById(id))
          .filter((n): n is MusicIrNoteEvent => Boolean(n));
        this.drag = {
          kind: 'resize',
          edge: hit.edge,
          anchorOrigTick:
            hit.edge === 'left'
              ? hit.note.onset_ticks
              : hit.note.onset_ticks + hit.note.duration_ticks,
          originals,
          lastDeltaTicks: 0,
        };
        this.dirtyNotes = true;
        this.emit();
        return;
      }

      // Selection toggle vs drag body
      if (toggleMod) {
        this.store.toggleSelection(hit.note.note_id);
        this.dirtyNotes = true;
        this.dirtyVelocity = true;
        this.emit();
        return;
      }

      const targetIds = st.selectedNoteIds.has(hit.note.note_id)
        ? [...st.selectedNoteIds]
        : [hit.note.note_id];
      this.store.setSelection(targetIds);

      if (!st.readOnly) {
        const originals = targetIds
          .map((id) => this.spatialIndex.getById(id))
          .filter((n): n is MusicIrNoteEvent => Boolean(n));
        this.drag = {
          kind: 'move',
          anchorNoteId: hit.note.note_id,
          anchorOrigOnset: hit.note.onset_ticks,
          anchorOrigPitch: hit.note.pitch_midi,
          startTickRaw: xToTick(evt.x, st.viewport),
          startMidi: yToMidi(evt.y, st.viewport),
          originals,
          lastDeltaTicks: 0,
          lastDeltaPitch: 0,
        };
      }
      this.dirtyNotes = true;
      this.dirtyVelocity = true;
      this.emit();
      return;
    }

    // DRAW tool (create note with live drag duration preview)
    if (st.tool === 'draw' && !st.readOnly) {
      const pitchMidi = yToMidi(evt.y, st.viewport);
      const rawTick = xToTick(evt.x, st.viewport);
      const anchorOnsetTick = snapTickToGrid(
        rawTick,
        st.snapDivision,
        this.document.ppq,
        this.document.time_signature_map,
        'floor',
      );
      const step = getSnapStepTicks(st.snapDivision, this.document.ppq);
      const initialDur = Math.max(1, Math.round(step ?? st.defaultNoteDurationTicks));
      this.drag = {
        kind: 'draw',
        pitchMidi,
        anchorOnsetTick,
        currentDurationTicks: initialDur,
      };
      this.store.setState({
        transientGhosts: [
          {
            noteId: '__draw_preview__',
            pitchMidi,
            onsetTicks: anchorOnsetTick,
            durationTicks: initialDur,
            velocity: st.defaultNewNoteVelocity,
            isNew: true,
          },
        ],
      });
      this.dirtyNotes = true;
      return;
    }

    // SELECT tool on empty grid -> Marquee selection box
    if (!toggleMod && !evt.shiftKey) {
      this.store.clearSelection();
      if (st.selectedControlEventIds.size > 0) {
        this.store.clearControlSelection();
        this.dirtyCc64 = true;
      }
      this.dirtyVelocity = true;
    }
    this.drag = {
      kind: 'marquee',
      additive: toggleMod || Boolean(evt.shiftKey),
      baseSelection: new Set(this.store.getSnapshot().selectedNoteIds),
      startX: evt.x,
      startY: evt.y,
    };
    this.store.setState({
      marquee: { startX: evt.x, startY: evt.y, currentX: evt.x, currentY: evt.y },
    });
    this.dirtyNotes = true;
    this.dirtyOverlay = true;
    this.emit();
  }

  onGridPointerMove(evt: { x: number; y: number; pointerId?: number; pointerType?: string }): void {
    // Handle active 2-finger pinch horizontal zoom
    if (evt.pointerType === 'touch' && evt.pointerId !== undefined && this.activeTouches.has(evt.pointerId)) {
      this.activeTouches.set(evt.pointerId, { x: evt.x, y: evt.y });
      if (this.activeTouches.size === 2 && this.lastPinchDistX !== null) {
        const pts = [...this.activeTouches.values()];
        const distX = Math.max(10, Math.abs(pts[0]!.x - pts[1]!.x));
        const factor = distX / this.lastPinchDistX;
        const midX = (pts[0]!.x + pts[1]!.x) / 2;
        this.lastPinchDistX = distX;
        this.zoomHorizontal(factor, midX);
        return;
      }
    }

    const st = this.store.getSnapshot();
    const hoveredMidi = yToMidi(evt.y, st.viewport);
    if (hoveredMidi !== st.hoveredMidiPitch) {
      this.store.setState({ hoveredMidiPitch: hoveredMidi });
      this.dirtyKeyboard = true;
    }

    if (!this.drag) {
      const hit = hitTestNoteAtPoint(this.spatialIndex, evt.x, evt.y, st.viewport);
      const nextHoverId = hit?.note.note_id ?? null;
      const nextEdge = st.tool === 'select' ? (hit?.edge ?? null) : null;
      if (nextHoverId !== st.hoveredNoteId || nextEdge !== st.hoveredResizeEdge) {
        this.store.setState({ hoveredNoteId: nextHoverId, hoveredResizeEdge: nextEdge });
        this.dirtyNotes = true;
      }
      return;
    }

    if (this.drag.kind === 'move') {
      const curTickRaw = xToTick(evt.x, st.viewport);
      const desiredAnchorTick = Math.max(0, this.drag.anchorOrigOnset + (curTickRaw - this.drag.startTickRaw));
      const snappedAnchorTick = snapTickToGrid(
        desiredAnchorTick,
        st.snapDivision,
        this.document.ppq,
        this.document.time_signature_map,
      );
      const rawDeltaTicks = snappedAnchorTick - this.drag.anchorOrigOnset;
      const rawDeltaPitch = hoveredMidi - this.drag.startMidi;

      // Clamp preview delta identically to MoveNotesCommand
      const minOnset = Math.min(...this.drag.originals.map((n) => n.onset_ticks));
      const minPitch = Math.min(...this.drag.originals.map((n) => n.pitch_midi));
      const maxPitch = Math.max(...this.drag.originals.map((n) => n.pitch_midi));
      const deltaTicks = Math.max(-minOnset, rawDeltaTicks);
      const deltaPitch = Math.max(21 - minPitch, Math.min(108 - maxPitch, rawDeltaPitch));

      if (deltaTicks !== this.drag.lastDeltaTicks || deltaPitch !== this.drag.lastDeltaPitch) {
        this.drag.lastDeltaTicks = deltaTicks;
        this.drag.lastDeltaPitch = deltaPitch;
        const ghosts: TransientNoteGhost[] = this.drag.originals.map((n) => ({
          noteId: n.note_id,
          pitchMidi: clampPianoMidi(n.pitch_midi + deltaPitch),
          onsetTicks: Math.max(0, n.onset_ticks + deltaTicks),
          durationTicks: n.duration_ticks,
          velocity: n.velocity,
        }));
        this.store.setState({
          transientGhosts: ghosts,
          suppressedNoteIds: new Set(this.drag.originals.map((n) => n.note_id)),
        });
        this.dirtyNotes = true;
      }
      return;
    }

    if (this.drag.kind === 'resize') {
      const curTickRaw = xToTick(evt.x, st.viewport);
      const snappedTick = snapTickToGrid(
        curTickRaw,
        st.snapDivision,
        this.document.ppq,
        this.document.time_signature_map,
      );
      const deltaTicks = snappedTick - this.drag.anchorOrigTick;
      const minDur = Math.max(1, Math.round(getSnapStepTicks(st.snapDivision, this.document.ppq) ?? 1));

      if (deltaTicks !== this.drag.lastDeltaTicks) {
        this.drag.lastDeltaTicks = deltaTicks;
        const edge = this.drag.edge;
        const ghosts: TransientNoteGhost[] = this.drag.originals.map((n) => {
          const endTick = n.onset_ticks + n.duration_ticks;
          if (edge === 'right') {
            return {
              noteId: n.note_id,
              pitchMidi: n.pitch_midi,
              onsetTicks: n.onset_ticks,
              durationTicks: Math.max(minDur, n.duration_ticks + deltaTicks),
              velocity: n.velocity,
            };
          }
          const nextOnset = Math.max(0, Math.min(endTick - minDur, n.onset_ticks + deltaTicks));
          return {
            noteId: n.note_id,
            pitchMidi: n.pitch_midi,
            onsetTicks: nextOnset,
            durationTicks: endTick - nextOnset,
            velocity: n.velocity,
          };
        });
        this.store.setState({
          transientGhosts: ghosts,
          suppressedNoteIds: new Set(this.drag.originals.map((n) => n.note_id)),
        });
        this.dirtyNotes = true;
      }
      return;
    }

    if (this.drag.kind === 'draw') {
      const curTickRaw = xToTick(evt.x, st.viewport);
      const step = getSnapStepTicks(st.snapDivision, this.document.ppq);
      const minDur = Math.max(1, Math.round(step ?? 1));
      const snappedEnd = snapTickToGrid(
        curTickRaw,
        st.snapDivision,
        this.document.ppq,
        this.document.time_signature_map,
        'ceil',
      );
      const nextDur = Math.max(minDur, snappedEnd - this.drag.anchorOnsetTick);
      if (nextDur !== this.drag.currentDurationTicks) {
        this.drag.currentDurationTicks = nextDur;
        this.store.setState({
          transientGhosts: [
            {
              noteId: '__draw_preview__',
              pitchMidi: this.drag.pitchMidi,
              onsetTicks: this.drag.anchorOnsetTick,
              durationTicks: nextDur,
              velocity: st.defaultNewNoteVelocity,
              isNew: true,
            },
          ],
        });
        this.dirtyNotes = true;
      }
      return;
    }

    if (this.drag.kind === 'marquee') {
      const nextBox = {
        startX: this.drag.startX,
        startY: this.drag.startY,
        currentX: evt.x,
        currentY: evt.y,
      };
      const hitNotes = queryNotesIntersectingMarquee(
        this.spatialIndex,
        normalizeMarquee(nextBox),
        st.viewport,
      );
      const nextSel = new Set(this.drag.additive ? this.drag.baseSelection : []);
      for (const n of hitNotes) nextSel.add(n.note_id);
      this.store.setState({ marquee: nextBox, selectedNoteIds: nextSel });
      this.dirtyNotes = true;
      this.dirtyOverlay = true;
    }
  }

  onGridPointerUp(evt?: { pointerId?: number; pointerType?: string }): void {
    if (evt?.pointerType === 'touch' && evt.pointerId !== undefined) {
      this.activeTouches.delete(evt.pointerId);
      if (this.activeTouches.size < 2) {
        this.lastPinchDistX = null;
      }
    }

    const session = this.drag;
    this.drag = null;
    const st = this.store.getSnapshot();
    this.store.clearTransientInteraction();

    if (!session || !st.activeTrackId) {
      this.dirtyNotes = true;
      this.dirtyOverlay = true;
      return;
    }

    if (session.kind === 'move' && (session.lastDeltaTicks !== 0 || session.lastDeltaPitch !== 0)) {
      this.executeCommand(
        new MoveNotesCommand(
          st.activeTrackId,
          session.originals.map((n) => n.note_id),
          session.lastDeltaTicks,
          session.lastDeltaPitch,
        ),
      );
    } else if (session.kind === 'resize' && session.lastDeltaTicks !== 0) {
      const minDur = Math.max(1, Math.round(getSnapStepTicks(st.snapDivision, this.document.ppq) ?? 1));
      this.executeCommand(
        new ResizeNotesCommand(
          st.activeTrackId,
          session.originals.map((n) => n.note_id),
          session.edge,
          session.lastDeltaTicks,
          minDur,
        ),
      );
    } else if (session.kind === 'draw') {
      this.executeCommand(
        new CreateNotesCommand(st.activeTrackId, [
          {
            pitchMidi: session.pitchMidi,
            onsetTicks: session.anchorOnsetTick,
            durationTicks: session.currentDurationTicks,
            // Applies explicit new-note velocity policy (default null); never alters existing AI notes!
            velocity: st.defaultNewNoteVelocity,
          },
        ]),
      );
    } else if (session.kind === 'marquee') {
      this.dirtyNotes = true;
      this.dirtyOverlay = true;
      this.dirtyVelocity = true;
      this.emit();
    } else {
      this.dirtyNotes = true;
      this.dirtyOverlay = true;
    }
  }

  cancelDrag(): void {
    if (!this.drag) return;
    const prevKind = this.drag.kind;
    this.drag = null;
    this.store.clearTransientInteraction();
    if (prevKind === 'velocity') {
      this.dirtyVelocity = true;
    } else if (prevKind === 'cc64') {
      this.dirtyCc64 = true;
    } else {
      this.dirtyNotes = true;
      this.dirtyOverlay = true;
    }
    this.emit();
  }

  // ---------------------------------------------------------------------------
  // Phase 06.2 — Velocity Lane, CC64 Lane & Piano Keyboard Audition Interactions
  // ---------------------------------------------------------------------------

  onVelocityPointerDown(evt: { x: number; y: number; laneHeight: number; button?: number }): void {
    if ((evt.button ?? 0) !== 0) return;
    const st = this.store.getSnapshot();
    const hit = hitTestVelocityStem(
      evt.x,
      evt.y,
      evt.laneHeight,
      this.spatialIndex,
      st.viewport,
      st.selectedNoteIds,
      8,
      this.scratchVelocityVisible,
    );
    if (!hit) return;

    if (st.selectedControlEventIds.size > 0) {
      this.store.clearControlSelection();
      this.dirtyCc64 = true;
    }

    const pointerVel = laneYToVelocity(evt.y, evt.laneHeight);
    let targets: { noteId: string; origVelocity: number | null }[];
    let mode: 'absolute' | 'relative' = 'absolute';

    if (st.selectedNoteIds.has(hit.note_id) && st.selectedNoteIds.size > 1) {
      const selectedNotes = [...st.selectedNoteIds]
        .map((id) => this.spatialIndex.getById(id))
        .filter((n): n is MusicIrNoteEvent => Boolean(n));
      if (hit.velocity !== null) {
        // Relative multi-note drag preserves velocity relationships; untouched `null` AI notes stay `null`!
        mode = 'relative';
        targets = selectedNotes
          .filter((n) => n.velocity !== null)
          .map((n) => ({ noteId: n.note_id, origVelocity: n.velocity }));
      } else {
        const allNull = selectedNotes.every((n) => n.velocity === null);
        targets = (allNull ? selectedNotes : [hit]).map((n) => ({
          noteId: n.note_id,
          origVelocity: n.velocity,
        }));
      }
    } else {
      this.store.selectSingle(hit.note_id);
      this.dirtyNotes = true;
      targets = [{ noteId: hit.note_id, origVelocity: hit.velocity }];
    }

    if (st.readOnly || targets.length === 0) {
      this.dirtyVelocity = true;
      this.emit();
      return;
    }

    const overrides = computeVelocityOverrides(mode, hit.velocity, pointerVel, targets);
    this.drag = {
      kind: 'velocity',
      laneHeight: evt.laneHeight,
      mode,
      anchorOrigVelocity: hit.velocity,
      targets,
      currentOverrides: overrides,
    };
    this.store.setState({
      hoveredVelocityNoteId: hit.note_id,
      transientVelocityOverrides: overrides,
    });
    // Only Velocity Lane redraws during drag — zero redraw of grid/notes/ruler/keyboard/CC64!
    this.dirtyVelocity = true;
    this.emit();
  }

  onVelocityPointerMove(evt: { x: number; y: number; laneHeight: number }): void {
    const st = this.store.getSnapshot();
    if (this.drag?.kind === 'velocity') {
      const pointerVel = laneYToVelocity(evt.y, this.drag.laneHeight);
      const next = computeVelocityOverrides(
        this.drag.mode,
        this.drag.anchorOrigVelocity,
        pointerVel,
        this.drag.targets,
      );
      let changed = next.size !== this.drag.currentOverrides.size;
      if (!changed) {
        for (const [k, v] of next) {
          if (this.drag.currentOverrides.get(k) !== v) {
            changed = true;
            break;
          }
        }
      }
      if (changed) {
        this.drag.currentOverrides = next;
        this.store.setState({ transientVelocityOverrides: next });
        this.dirtyVelocity = true;
      }
      return;
    }

    const hit = hitTestVelocityStem(
      evt.x,
      evt.y,
      evt.laneHeight,
      this.spatialIndex,
      st.viewport,
      st.selectedNoteIds,
      8,
      this.scratchVelocityVisible,
    );
    const nextHover = hit?.note_id ?? null;
    if (nextHover !== st.hoveredVelocityNoteId) {
      this.store.setState({ hoveredVelocityNoteId: nextHover });
      this.dirtyVelocity = true;
    }
  }

  onVelocityPointerUp(): void {
    if (this.drag?.kind !== 'velocity') return;
    const session = this.drag;
    this.drag = null;
    const st = this.store.getSnapshot();
    this.store.clearTransientInteraction();

    if (st.activeTrackId && !st.readOnly && session.currentOverrides.size > 0) {
      const updates: NoteVelocityUpdate[] = [];
      for (const [noteId, velocity] of session.currentOverrides) {
        updates.push({ noteId, velocity });
      }
      this.executeCommand(new SetNoteVelocitiesCommand(st.activeTrackId, updates));
    }
    this.dirtyVelocity = true;
    this.emit();
  }

  onVelocityPointerLeave(): void {
    if (this.drag?.kind === 'velocity') return;
    if (this.store.getSnapshot().hoveredVelocityNoteId !== null) {
      this.store.setState({ hoveredVelocityNoteId: null });
      this.dirtyVelocity = true;
    }
  }

  onCc64PointerDown(evt: {
    x: number;
    y: number;
    laneHeight: number;
    button?: number;
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
  }): void {
    if ((evt.button ?? 0) !== 0) return;
    const st = this.store.getSnapshot();
    const hit = hitTestCc64Event(
      evt.x,
      evt.y,
      evt.laneHeight,
      this.controlIndex,
      st.viewport,
      st.selectedControlEventIds,
      10,
      this.scratchCc64Visible,
    );
    const toggleMod = Boolean(evt.ctrlKey || evt.metaKey);

    if (st.tool === 'erase') {
      if (!st.readOnly && hit && st.activeTrackId) {
        this.executeCommand(new DeleteControlEventsCommand(st.activeTrackId, [hit.event_id]));
      }
      return;
    }

    if (st.selectedNoteIds.size > 0) {
      this.store.clearSelection();
      this.dirtyNotes = true;
      this.dirtyVelocity = true;
    }

    if (hit) {
      if (toggleMod) {
        this.store.toggleControlSelection(hit.event_id);
        this.dirtyCc64 = true;
        this.emit();
        return;
      }
      const targetIds = st.selectedControlEventIds.has(hit.event_id)
        ? [...st.selectedControlEventIds]
        : [hit.event_id];
      this.store.setControlSelection(targetIds);

      if (!st.readOnly) {
        const originals = targetIds
          .map((id) => this.controlIndex.getById(id))
          .filter((c): c is MusicIrControlEvent => Boolean(c));
        this.drag = {
          kind: 'cc64',
          laneHeight: evt.laneHeight,
          anchorOrigTick: hit.tick,
          anchorOrigValue: hit.value,
          startTickRaw: xToTick(evt.x, st.viewport),
          startY: evt.y,
          originals,
          lastDeltaTicks: 0,
          lastDeltaValue: 0,
        };
      }
      this.dirtyCc64 = true;
      this.emit();
      return;
    }

    // Clicked empty lane space: create snapped CC64 event (Shift = exact 0..127, else 127 ON / 0 OFF)
    if (st.readOnly || !st.activeTrackId) {
      this.store.clearControlSelection();
      this.dirtyCc64 = true;
      this.emit();
      return;
    }

    const snappedTick = snapTickToGrid(
      xToTick(evt.x, st.viewport),
      st.snapDivision,
      this.document.ppq,
      this.document.time_signature_map,
    );
    const rawVal = laneYToCc64(evt.y, evt.laneHeight);
    const value = evt.shiftKey ? rawVal : rawVal >= SUSTAIN_PEDAL_ON_THRESHOLD ? 127 : 0;
    this.executeCommand(
      new CreateControlEventsCommand(st.activeTrackId, [{ tick: snappedTick, value }]),
    );
  }

  onCc64PointerMove(evt: { x: number; y: number; laneHeight: number; shiftKey?: boolean }): void {
    const st = this.store.getSnapshot();
    if (this.drag?.kind === 'cc64') {
      const curTickRaw = xToTick(evt.x, st.viewport);
      const desiredAnchorTick = Math.max(
        0,
        this.drag.anchorOrigTick + (curTickRaw - this.drag.startTickRaw),
      );
      const snappedAnchorTick = snapTickToGrid(
        desiredAnchorTick,
        st.snapDivision,
        this.document.ppq,
        this.document.time_signature_map,
      );
      const minTick = Math.min(...this.drag.originals.map((c) => c.tick));
      const deltaTicks = Math.max(-minTick, snappedAnchorTick - this.drag.anchorOrigTick);

      const movedVertically = Math.abs(evt.y - this.drag.startY) >= 4;
      let deltaValue = 0;
      if (movedVertically) {
        const pointerVal = laneYToCc64(evt.y, this.drag.laneHeight);
        deltaValue = pointerVal - this.drag.anchorOrigValue;
      }

      if (deltaTicks !== this.drag.lastDeltaTicks || deltaValue !== this.drag.lastDeltaValue) {
        this.drag.lastDeltaTicks = deltaTicks;
        this.drag.lastDeltaValue = deltaValue;
        const ghosts: TransientControlGhost[] = this.drag.originals.map((c) => ({
          eventId: c.event_id,
          tick: Math.max(0, c.tick + deltaTicks),
          value: Math.max(0, Math.min(127, c.value + deltaValue)),
        }));
        this.store.setState({
          transientControlGhosts: ghosts,
          suppressedControlEventIds: new Set(this.drag.originals.map((c) => c.event_id)),
        });
        this.dirtyCc64 = true;
      }
      return;
    }

    const hit = hitTestCc64Event(
      evt.x,
      evt.y,
      evt.laneHeight,
      this.controlIndex,
      st.viewport,
      st.selectedControlEventIds,
      10,
      this.scratchCc64Visible,
    );
    const nextHover = hit?.event_id ?? null;
    if (nextHover !== st.hoveredControlEventId) {
      this.store.setState({ hoveredControlEventId: nextHover });
      this.dirtyCc64 = true;
    }
  }

  onCc64PointerUp(): void {
    if (this.drag?.kind !== 'cc64') return;
    const session = this.drag;
    this.drag = null;
    const st = this.store.getSnapshot();
    this.store.clearTransientInteraction();

    if (st.activeTrackId && !st.readOnly && session.originals.length > 0) {
      const ids = session.originals.map((c) => c.event_id);
      const valUpdates = session.originals
        .map((c) => ({
          eventId: c.event_id,
          value: Math.max(0, Math.min(127, c.value + session.lastDeltaValue)),
        }))
        .filter((u, idx) => u.value !== session.originals[idx]!.value);

      if (session.lastDeltaTicks !== 0 && valUpdates.length > 0) {
        this.executeCommand(
          new CompositeCommand('Edit sustain pedal', [
            new MoveControlEventsCommand(st.activeTrackId, ids, session.lastDeltaTicks),
            new UpdateControlEventValuesCommand(st.activeTrackId, valUpdates),
          ]),
        );
      } else if (session.lastDeltaTicks !== 0) {
        this.executeCommand(
          new MoveControlEventsCommand(st.activeTrackId, ids, session.lastDeltaTicks),
        );
      } else if (valUpdates.length > 0) {
        this.executeCommand(new UpdateControlEventValuesCommand(st.activeTrackId, valUpdates));
      }
    }
    this.dirtyCc64 = true;
    this.emit();
  }

  onCc64PointerLeave(): void {
    if (this.drag?.kind === 'cc64') return;
    if (this.store.getSnapshot().hoveredControlEventId !== null) {
      this.store.setState({ hoveredControlEventId: null });
      this.dirtyCc64 = true;
    }
  }

  onCc64DoubleClick(evt: { x: number; y: number; laneHeight: number }): void {
    const st = this.store.getSnapshot();
    if (st.readOnly || !st.activeTrackId) return;
    const hit = hitTestCc64Event(
      evt.x,
      evt.y,
      evt.laneHeight,
      this.controlIndex,
      st.viewport,
      st.selectedControlEventIds,
      10,
      this.scratchCc64Visible,
    );
    if (!hit) return;
    const toggled = hit.value >= SUSTAIN_PEDAL_ON_THRESHOLD ? 0 : 127;
    this.executeCommand(
      new UpdateControlEventValuesCommand(st.activeTrackId, [{ eventId: hit.event_id, value: toggled }]),
    );
  }

  onKeyboardPointerDown(evt: { x: number; y: number; keyboardWidth: number; pointerId?: number; button?: number }): void {
    if ((evt.button ?? 0) !== 0) return;
    const vp = this.store.getSnapshot().viewport;
    const midi = hitTestPianoKeyboard(evt.x, evt.y, evt.keyboardWidth, vp);
    const pid = evt.pointerId ?? 0;
    const prev = this.activeKeyboardPointers.get(pid);
    if (prev !== undefined && prev !== midi) {
      this.activeKeyboardPointers.delete(pid);
      if (!this.isMidiHeldByAnyKeyboardPointer(prev)) {
        this.audition?.noteOff(prev);
      }
    }
    this.activeKeyboardPointers.set(pid, midi);
    this.store.setState({ hoveredMidiPitch: midi });
    this.dirtyKeyboard = true;
    this.audition?.noteOn(midi);
  }

  onKeyboardPointerMove(evt: { x: number; y: number; keyboardWidth: number; pointerId?: number }): void {
    const vp = this.store.getSnapshot().viewport;
    const midi = hitTestPianoKeyboard(evt.x, evt.y, evt.keyboardWidth, vp);
    if (this.store.getSnapshot().hoveredMidiPitch !== midi) {
      this.store.setState({ hoveredMidiPitch: midi });
      this.dirtyKeyboard = true;
    }
    const pid = evt.pointerId ?? 0;
    const prev = this.activeKeyboardPointers.get(pid);
    if (prev !== undefined && prev !== midi) {
      this.activeKeyboardPointers.set(pid, midi);
      if (!this.isMidiHeldByAnyKeyboardPointer(prev)) {
        this.audition?.noteOff(prev);
      }
      this.audition?.noteOn(midi);
    }
  }

  onKeyboardPointerUp(pointerId = 0): void {
    const prev = this.activeKeyboardPointers.get(pointerId);
    if (prev === undefined) return;
    this.activeKeyboardPointers.delete(pointerId);
    if (!this.isMidiHeldByAnyKeyboardPointer(prev)) {
      this.audition?.noteOff(prev);
    }
  }

  onKeyboardPointerLeave(): void {
    if (this.store.getSnapshot().hoveredMidiPitch !== null) {
      this.store.setState({ hoveredMidiPitch: null });
      this.dirtyKeyboard = true;
    }
    this.releaseAllAudition();
  }

  onKeyboardPointerCancel(): void {
    this.releaseAllAudition();
  }

  onGridWheel(evt: {
    deltaX: number;
    deltaY: number;
    x: number;
    y: number;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
  }): void {
    if (evt.ctrlKey || evt.metaKey) {
      const factor = evt.deltaY < 0 ? 1.14 : 1 / 1.14;
      this.zoomHorizontal(factor, evt.x);
      return;
    }
    if (evt.altKey) {
      const factor = evt.deltaY < 0 ? 1.12 : 1 / 1.12;
      this.zoomVertical(factor, evt.y);
      return;
    }
    if (evt.shiftKey && Math.abs(evt.deltaX) < 1) {
      this.scrollBy(evt.deltaY, 0);
      return;
    }
    this.scrollBy(evt.deltaX, evt.deltaY);
  }

  onRulerSeekAtX(x: number): void {
    const st = this.store.getSnapshot();
    const rawTick = xToTick(x, st.viewport);
    const snapped = snapTickToGrid(
      rawTick,
      st.snapDivision,
      this.document.ppq,
      this.document.time_signature_map,
    );
    this.playback.seek(snapped);
    this.dirtyOverlay = true;
    this.dirtyRuler = true;
  }

  onKeyDown(evt: {
    key: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
  }): boolean {
    const mod = Boolean(evt.ctrlKey || evt.metaKey);
    const k = evt.key.toLowerCase();

    if (k === ' ') {
      void this.playback.togglePlayPause();
      return true;
    }
    if (k === 'escape') {
      this.releaseAllAudition();
      if (this.drag) this.cancelDrag();
      else this.clearSelection();
      return true;
    }
    if (!mod && k === 'v') {
      this.setTool('select');
      return true;
    }
    if (!mod && k === 'b') {
      this.setTool('draw');
      return true;
    }
    if (!mod && k === 'e') {
      this.setTool('erase');
      return true;
    }
    if (!mod && k === 'f') {
      if (evt.shiftKey) this.fitToSelection();
      else this.fitToProject();
      return true;
    }
    if (k === 'delete' || k === 'backspace') {
      if (this.store.getSnapshot().selectedNoteIds.size > 0) {
        return this.deleteSelected();
      }
      if (this.store.getSnapshot().selectedControlEventIds.size > 0) {
        return this.deleteSelectedCc64Events();
      }
      return false;
    }
    if (mod && k === 'z') {
      return evt.shiftKey ? this.redo() : this.undo();
    }
    if (mod && k === 'y') {
      return this.redo();
    }
    if (mod && k === 'd') {
      return this.duplicateSelected();
    }
    if (mod && k === 'c') {
      return this.copySelected() > 0;
    }
    if (mod && k === 'v') {
      return this.pasteAtPlayhead();
    }
    if (mod && k === 'a') {
      this.selectAll();
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Canvas Mounting & Dirty-Flagged rAF Loop
  // ---------------------------------------------------------------------------

  mountCanvases(refs: PianoRollCanvasRefs): () => void {
    this.canvases = { ...refs };
    this.lastRenderedDpr = 0;
    this.lastRenderedLanePlayheadX = Number.NaN;
    this.markAllDirty();
    this.renderFrame();

    const loop = () => {
      if (this.disposed || !this.canvases) return;
      this.renderFrame();
      this.rafId = globalThis.requestAnimationFrame(loop);
    };
    if (typeof globalThis.requestAnimationFrame === 'function') {
      this.rafId = globalThis.requestAnimationFrame(loop);
    }

    return () => {
      if (this.rafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      if (this.canvases) {
        this.releaseCanvasBackingStores(this.canvases);
      }
      this.canvases = null;
    };
  }

  /**
   * Attaches or detaches optional expression lane canvas/playhead refs without remounting the main grid.
   */
  setLaneRefs(laneRefs: PianoRollLaneRefs): void {
    if (!this.canvases) return;
    if (
      'velocityCanvas' in laneRefs &&
      this.canvases.velocityCanvas &&
      this.canvases.velocityCanvas !== laneRefs.velocityCanvas
    ) {
      this.canvases.velocityCanvas.width = 0;
      this.canvases.velocityCanvas.height = 0;
    }
    if (
      'cc64Canvas' in laneRefs &&
      this.canvases.cc64Canvas &&
      this.canvases.cc64Canvas !== laneRefs.cc64Canvas
    ) {
      this.canvases.cc64Canvas.width = 0;
      this.canvases.cc64Canvas.height = 0;
    }
    this.canvases = { ...this.canvases, ...laneRefs };
    this.dirtyVelocity = true;
    this.dirtyCc64 = true;
    this.lastRenderedLanePlayheadX = Number.NaN;
    this.renderFrame();
  }

  /**
   * Executes one dirty-flagged render frame across the 5 layered canvases plus optional lane canvases.
   * When only the playhead moves, ONLY `overlayCanvas` (+ `rulerCanvas` & `keyboardCanvas` when
   * active pitches change) redraw — `gridCanvas`, `notesCanvas`, `velocityCanvas`, and `cc64Canvas`
   * stay completely untouched!
   */
  renderFrame(): void {
    const refs = this.canvases;
    if (!refs) return;

    const rawDpr =
      typeof globalThis.devicePixelRatio === 'number' &&
      Number.isFinite(globalThis.devicePixelRatio) &&
      globalThis.devicePixelRatio > 0
        ? globalThis.devicePixelRatio
        : 1;
    if (rawDpr !== this.lastRenderedDpr) {
      this.lastRenderedDpr = rawDpr;
      this.markAllDirty();
    }

    const st = this.store.getSnapshot();
    const vp = st.viewport;
    const isPlaying = this.playback.isPlaying();
    const playheadTick = this.playback.getLivePlayheadTick();

    if (playheadTick !== this.lastRenderedPlayheadTick || isPlaying) {
      this.dirtyOverlay = true;
      this.dirtyRuler = true;
      this.lastRenderedPlayheadTick = playheadTick;
    }

    if (this.dirtyGrid) {
      const ctx = syncCanvasResolution(refs.gridCanvas, vp.width, vp.height);
      if (ctx) {
        this.cachedGrid = renderGridLayer(
          ctx,
          vp,
          this.document.ppq,
          this.document.time_signature_map,
          this.document.tempo_map,
          st.snapDivision,
          this.theme,
        );
        this.renderedGridPasses += 1;
      }
      this.dirtyGrid = false;
      this.dirtyRuler = true;
    }

    if (this.dirtyNotes) {
      const ctx = syncCanvasResolution(refs.notesCanvas, vp.width, vp.height);
      if (ctx) {
        this.lastCulledNoteCount = renderNotesLayer(
          ctx,
          this.spatialIndex,
          st,
          this.scratchVisible,
          this.theme,
        );
        this.renderedNotePasses += 1;
      }
      this.dirtyNotes = false;
    }

    if (this.dirtyOverlay) {
      const ctx = syncCanvasResolution(refs.overlayCanvas, vp.width, vp.height);
      if (ctx) {
        renderOverlayLayer(
          ctx,
          this.spatialIndex,
          vp,
          playheadTick,
          isPlaying,
          st.marquee,
          this.scratchActive,
          this.theme,
        );
        this.renderedOverlayPasses += 1;
      }
      this.dirtyOverlay = false;

      // Update active keyboard pitch set only if changed
      this.scratchActivePitches.clear();
      for (let i = 0; i < this.scratchActive.length; i += 1) {
        this.scratchActivePitches.add(this.scratchActive[i]!.pitch_midi);
      }
      const keySig =
        this.scratchActivePitches.size === 0
          ? ''
          : [...this.scratchActivePitches].sort((a, b) => a - b).join(',');
      if (keySig !== this.lastRenderedActiveKey) {
        this.lastRenderedActiveKey = keySig;
        this.dirtyKeyboard = true;
      }
    }

    if (this.dirtyRuler && this.cachedGrid) {
      const ctx = syncCanvasResolution(refs.rulerCanvas, vp.width, refs.rulerHeightPx);
      if (ctx) {
        renderRulerCanvas(ctx, refs.rulerHeightPx, vp, this.cachedGrid, playheadTick, this.theme);
        this.renderedRulerPasses += 1;
      }
      this.dirtyRuler = false;
    }

    if (this.dirtyKeyboard) {
      const ctx = syncCanvasResolution(refs.keyboardCanvas, refs.keyboardWidthPx, vp.height);
      if (ctx) {
        this.scratchCombinedPitches.clear();
        for (const p of this.scratchActivePitches) this.scratchCombinedPitches.add(p);
        if (this.audition) {
          for (const p of this.audition.getActivePitches()) this.scratchCombinedPitches.add(p);
        }
        renderKeyboardCanvas(
          ctx,
          refs.keyboardWidthPx,
          vp,
          st.hoveredMidiPitch,
          this.scratchCombinedPitches,
          this.theme,
          st.focusedKeyboardMidi,
        );
        this.renderedKeyboardPasses += 1;
      }
      this.dirtyKeyboard = false;
    }

    if (
      this.dirtyVelocity &&
      refs.velocityCanvas &&
      st.lanes.velocity.visible &&
      !st.lanes.velocity.collapsed
    ) {
      const h = st.lanes.velocity.heightPx;
      const ctx = syncCanvasResolution(refs.velocityCanvas, vp.width, h);
      if (ctx) {
        renderVelocityLaneCanvas(
          ctx,
          vp.width,
          h,
          this.spatialIndex,
          this.cachedGrid,
          st,
          this.scratchVelocityVisible,
          this.theme,
        );
        this.renderedVelocityPasses += 1;
      }
      this.dirtyVelocity = false;
    }

    if (this.dirtyCc64 && refs.cc64Canvas && st.lanes.cc64.visible && !st.lanes.cc64.collapsed) {
      const h = st.lanes.cc64.heightPx;
      const ctx = syncCanvasResolution(refs.cc64Canvas, vp.width, h);
      if (ctx) {
        renderCc64LaneCanvas(
          ctx,
          vp.width,
          h,
          this.controlIndex,
          this.cachedGrid,
          st,
          this.scratchCc64Visible,
          this.theme,
        );
        this.renderedCc64Passes += 1;
      }
      this.dirtyCc64 = false;
    }

    // Update GPU-composited lane playhead lines without redrawing velocity/CC64 canvases!
    if (refs.velocityPlayheadEl || refs.cc64PlayheadEl) {
      const px = Math.round(tickToX(playheadTick, vp));
      if (px !== this.lastRenderedLanePlayheadX) {
        this.lastRenderedLanePlayheadX = px;
        const visible = px >= -2 && px <= vp.width + 2;
        if (refs.velocityPlayheadEl) {
          refs.velocityPlayheadEl.style.display = visible ? 'block' : 'none';
          if (visible) refs.velocityPlayheadEl.style.transform = `translate3d(${px}px, 0, 0)`;
        }
        if (refs.cc64PlayheadEl) {
          refs.cc64PlayheadEl.style.display = visible ? 'block' : 'none';
          if (visible) refs.cc64PlayheadEl.style.transform = `translate3d(${px}px, 0, 0)`;
        }
      }
    }
  }

  formatPlayheadReadout(): string {
    const tick = this.playback.getLivePlayheadTick();
    const pos = getBarBeatPosition(
      Math.max(0, Math.round(tick)),
      this.document.ppq,
      this.document.time_signature_map,
    );
    const sub = Math.floor((pos.tickInBeat / Math.max(1, pos.ticksPerBeat)) * 4) + 1;
    return `${pos.bar}:${pos.beat}:${sub}`;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.rafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.canvases) {
      this.releaseCanvasBackingStores(this.canvases);
    }
    this.canvases = null;
    this.releaseAllAudition();
    this.unsubAudition?.();
    if (this.ownsAudition && this.audition) {
      this.audition.dispose();
    }
    this.unsubPlayback();
    this.playback.dispose();
    this.store.dispose();
    this.listeners.clear();
  }

  private applyDocumentChange(res: CommandExecutionResult): void {
    const nextDoc = res.document;
    const durationChanged = nextDoc.duration_ticks !== this.document.duration_ticks;
    const kind = res.changeKind ?? 'notes_geometry';
    this.document = nextDoc;
    this.editGeneration += 1;

    if (kind === 'notes_velocity') {
      // Attribute-only edit: O(K log N) index update, ONLY redraw notes & velocity lane!
      this.spatialIndex.updateNotesInPlace(this.getActiveTrackNotes(), res.affectedNoteIds);
      this.dirtyNotes = true;
      this.dirtyVelocity = true;
    } else if (kind === 'control_events') {
      // CC64-only edit: ONLY redraw CC64 lane (plus grid/ruler if timeline grew)!
      this.rebuildControlIndex();
      this.dirtyCc64 = true;
      if (durationChanged) {
        this.dirtyGrid = true;
        this.dirtyRuler = true;
      }
    } else if (kind === 'notes_geometry') {
      this.rebuildSpatialIndex();
      this.dirtyNotes = true;
      this.dirtyOverlay = true;
      this.dirtyVelocity = true;
      if (durationChanged) {
        this.dirtyGrid = true;
        this.dirtyRuler = true;
      }
    } else {
      this.rebuildSpatialIndex();
      this.rebuildControlIndex();
      this.dirtyNotes = true;
      this.dirtyOverlay = true;
      this.dirtyVelocity = true;
      this.dirtyCc64 = true;
      if (durationChanged) {
        this.dirtyGrid = true;
        this.dirtyRuler = true;
      }
    }

    if (res.nextSelection !== undefined) {
      this.store.setSelection(res.nextSelection);
      this.dirtyVelocity = true;
    }
    if (res.nextControlSelection !== undefined) {
      this.store.setControlSelection(res.nextControlSelection);
      this.dirtyCc64 = true;
    }

    this.playback.setDocument(nextDoc);
    this.emit();
  }

  private rebuildSpatialIndex(): void {
    this.spatialIndex.rebuild(this.getActiveTrackNotes(), true);
  }

  private rebuildControlIndex(): void {
    this.controlIndex.rebuild(this.getActiveTrackControls());
  }

  private isMidiHeldByAnyKeyboardPointer(midi: number): boolean {
    for (const held of this.activeKeyboardPointers.values()) {
      if (held === midi) return true;
    }
    return false;
  }

  private releaseCanvasBackingStores(refs: PianoRollCanvasRefs): void {
    const all = [
      refs.gridCanvas,
      refs.notesCanvas,
      refs.overlayCanvas,
      refs.keyboardCanvas,
      refs.rulerCanvas,
      refs.velocityCanvas ?? null,
      refs.cc64Canvas ?? null,
    ];
    for (const c of all) {
      if (!c) continue;
      c.width = 0;
      c.height = 0;
    }
  }

  private markAllDirty(): void {
    this.dirtyGrid = true;
    this.dirtyNotes = true;
    this.dirtyOverlay = true;
    this.dirtyKeyboard = true;
    this.dirtyRuler = true;
    this.dirtyVelocity = true;
    this.dirtyCc64 = true;
    this.lastRenderedLanePlayheadX = Number.NaN;
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const snap = this.getSnapshot();
    for (const l of [...this.listeners]) {
      l(snap);
    }
  }
}

function clampLaneHeight(heightPx: number): number {
  return Math.max(56, Math.min(280, Math.round(heightPx)));
}

function computeVelocityOverrides(
  mode: 'absolute' | 'relative',
  anchorOrigVelocity: number | null,
  pointerVel: number,
  targets: readonly { readonly noteId: string; readonly origVelocity: number | null }[],
): Map<string, number> {
  const out = new Map<string, number>();
  if (mode === 'relative' && anchorOrigVelocity !== null) {
    const delta = pointerVel - anchorOrigVelocity;
    for (const t of targets) {
      if (t.origVelocity === null) continue;
      out.set(t.noteId, Math.max(1, Math.min(127, t.origVelocity + delta)));
    }
    return out;
  }
  for (const t of targets) {
    out.set(t.noteId, pointerVel);
  }
  return out;
}
