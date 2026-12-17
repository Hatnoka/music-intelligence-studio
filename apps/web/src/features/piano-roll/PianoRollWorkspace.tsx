'use client';

import {
  computeDiffSummaryText,
  diffMusicScores,
  type DiffEntry,
  type MusicDiffOptions,
  type MusicDiffResult,
  type NoteMatchingMode,
} from '@mis/music-diff';
import type { MusicIrScoreDocument } from '@mis/music-ir';
import {
  createWebAudioPlaybackEngine,
  type PianoAudioRenderer,
  type PianoPlaybackEngine,
  type WebAudioClockAdapter,
} from '@mis/piano-playback';
import {
  ALL_SNAP_DIVISIONS,
  OptimisticConcurrencyConflictError,
  PianoRollController,
  SNAP_DIVISION_LABELS,
  SUSTAIN_PEDAL_ON_THRESHOLD,
  createDefaultViewport,
  midiToPitchLabel,
  type PersistedRevisionSummary,
  type PianoRollControllerSnapshot,
  type ScoreRevisionPersistencePort,
  type SnapDivision,
} from '@mis/piano-roll';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Eraser,
  EyeOff,
  FileUp,
  History,
  Maximize2,
  MousePointer2,
  Pause,
  Pencil,
  Play,
  Redo2,
  Save,
  Square,
  Trash2,
  Undo2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MidiExportModal } from './MidiExportModal';
import { MidiImportModal } from './MidiImportModal';
import { RestoreRevisionModal } from './RestoreRevisionModal';
import { RevisionHistoryDrawer } from './RevisionHistoryDrawer';
import { ScoreDiffOverlay } from './ScoreDiffOverlay';
import { ScoreDiffPanel } from './ScoreDiffPanel';
import type { MusicDiffWorkerResponse } from './music-diff.worker';

const KEYBOARD_WIDTH_PX = 64;
const RULER_HEIGHT_PX = 32;
const REVISION_CACHE_MAX_ENTRIES = 8;
const REVISION_PAGE_SIZE = 25;
const DIFF_PAGE_STEP = 200;

async function runDiffOffThread(
  base: MusicIrScoreDocument,
  compare: MusicIrScoreDocument,
  options: MusicDiffOptions,
): Promise<MusicDiffResult> {
  if (typeof Worker !== 'undefined') {
    try {
      const worker = new Worker(new URL('./music-diff.worker.ts', import.meta.url), {
        type: 'module',
      });
      return await new Promise<MusicDiffResult>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          worker.terminate();
          reject(new Error('Score diff timed out in background worker.'));
        }, 30_000);

        worker.onmessage = (event: MessageEvent<MusicDiffWorkerResponse>) => {
          window.clearTimeout(timer);
          worker.terminate();
          if (event.data.ok) {
            resolve(event.data.result);
          } else {
            reject(new Error(event.data.message));
          }
        };

        worker.onerror = () => {
          window.clearTimeout(timer);
          worker.terminate();
          try {
            resolve(diffMusicScores(base, compare, options));
          } catch (syncErr) {
            reject(syncErr);
          }
        };

        worker.postMessage({ id: 1, base, compare, options });
      });
    } catch {
      // Fall back to synchronous diff below
    }
  }
  return diffMusicScores(base, compare, options);
}

export interface PianoRollWorkspaceProps {
  initialDocument: MusicIrScoreDocument;
  revisionId: string | null;
  version: number;
  readOnly?: boolean;
  persistence?: ScoreRevisionPersistencePort | null;
  onReloadLatest?: () => Promise<void>;
  onSaved?: (info: {
    revisionId: string;
    version: number;
    revisionNumber: number;
    title?: string;
    sourceType?: string | null;
  }) => void;
}

/**
 * Thin React Presentation Shell for `@mis/piano-roll`.
 *
 * All musical math, snapping, command execution, undo/redo, spatial culling, and `rAF`-driven Canvas
 * rendering run inside `PianoRollController` (zero 60 Hz React state updates for the playhead!).
 */
export function PianoRollWorkspace({
  initialDocument,
  revisionId,
  version,
  readOnly = false,
  persistence = null,
  onReloadLatest,
  onSaved,
}: PianoRollWorkspaceProps) {
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const gridCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const notesCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const keyboardCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rulerCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const velocityCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const cc64CanvasRef = useRef<HTMLCanvasElement | null>(null);
  const velocityPlayheadRef = useRef<HTMLDivElement | null>(null);
  const cc64PlayheadRef = useRef<HTMLDivElement | null>(null);
  const readoutRef = useRef<HTMLSpanElement | null>(null);
  const keyboardAuditionHeldRef = useRef<number | null>(null);

  const controllerRef = useRef<PianoRollController | null>(null);
  const playbackRef = useRef<{ engine: PianoPlaybackEngine; dispose: () => Promise<void> } | null>(null);
  const savingRef = useRef(false);
  const prevDocRef = useRef<MusicIrScoreDocument | null>(null);
  const handleSaveRef = useRef<() => Promise<void>>(async () => undefined);

  const [snapshot, setSnapshot] = useState<PianoRollControllerSnapshot | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);
  const [saveSuccessMsg, setSaveSuccessMsg] = useState<string | null>(null);
  const [changeSummary, setChangeSummary] = useState('');
  const [seekingRuler, setSeekingRuler] = useState(false);
  const [velDraft, setVelDraft] = useState('');
  const [cc64Draft, setCc64Draft] = useState('');
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [revisions, setRevisions] = useState<readonly PersistedRevisionSummary[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [historyNextCursor, setHistoryNextCursor] = useState<number | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [diffBaseId, setDiffBaseId] = useState<string | null>(null);
  const [diffCompareId, setDiffCompareId] = useState<string | null>(null);
  const [diffMatchingMode, setDiffMatchingMode] = useState<NoteMatchingMode>('auto');
  const [diffLimit, setDiffLimit] = useState(DIFF_PAGE_STEP);
  const [diffResult, setDiffResult] = useState<MusicDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [focusedChangeId, setFocusedChangeId] = useState<string | null>(null);
  const [overlayShowAllTracks, setOverlayShowAllTracks] = useState(false);
  const [overlayStats, setOverlayStats] = useState<{ rendered: number; truncated: boolean } | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<PersistedRevisionSummary | null>(null);

  const revisionDocCacheRef = useRef<Map<string, MusicIrScoreDocument>>(new Map());
  const diffSeqRef = useRef(0);
  const modalOpenRef = useRef(false);
  modalOpenRef.current = importModalOpen || exportModalOpen || restoreTarget !== null;

  // Initialize controller & browser Web Audio playback engine once per mounted score
  // Shares the exact same AudioContext (clock) and PianoAudioRenderer for both playback and audition.
  useEffect(() => {
    let pbEngine: PianoPlaybackEngine | null = null;
    let pbClock: WebAudioClockAdapter | null = null;
    let pbRenderer: PianoAudioRenderer | null = null;
    if (typeof window !== 'undefined' && typeof window.AudioContext !== 'undefined') {
      try {
        // Allow playback preview of imported MIDI tracks whose honest instrument_type is 'other'
        // or 'drums' via the existing piano synthesizer without adding new instruments (ADR-016).
        const wired = createWebAudioPlaybackEngine({ engineOptions: { enforcePianoOnly: false } });
        pbEngine = wired.engine;
        pbClock = wired.clock;
        pbRenderer = wired.renderer;
        playbackRef.current = {
          engine: wired.engine,
          dispose: () => wired.engine.dispose(),
        };
      } catch {
        pbEngine = null;
        pbClock = null;
        pbRenderer = null;
      }
    }

    const ctrl = new PianoRollController({
      initialDocument,
      revisionId,
      version,
      readOnly,
      playbackEngine: pbEngine,
      audioClock: pbClock,
      audioRenderer: pbRenderer,
      persistence,
      initialViewport: createDefaultViewport(920, 520, initialDocument.ppq),
    });
    controllerRef.current = ctrl;
    prevDocRef.current = ctrl.getDocument();
    savingRef.current = false;
    revisionDocCacheRef.current.clear();
    diffSeqRef.current += 1;
    setDiffBaseId(null);
    setDiffCompareId(null);
    setDiffResult(null);
    setDiffError(null);
    setFocusedChangeId(null);
    setRestoreTarget(null);
    setSnapshot(ctrl.getSnapshot());
    if (readoutRef.current) {
      readoutRef.current.textContent = ctrl.formatPlayheadReadout();
    }

    const unsub = ctrl.subscribe((next) => {
      const docChanged = prevDocRef.current !== next.document;
      prevDocRef.current = next.document;
      if (docChanged && next.history.isDirty) {
        setSaveSuccessMsg(null);
        setSaveError(null);
      }
      setSnapshot(next);
      if (readoutRef.current) {
        readoutRef.current.textContent = ctrl.formatPlayheadReadout();
      }
    });

    let unmountCanvases: (() => void) | null = null;
    if (
      gridCanvasRef.current &&
      notesCanvasRef.current &&
      overlayCanvasRef.current &&
      keyboardCanvasRef.current &&
      rulerCanvasRef.current
    ) {
      unmountCanvases = ctrl.mountCanvases({
        gridCanvas: gridCanvasRef.current,
        notesCanvas: notesCanvasRef.current,
        overlayCanvas: overlayCanvasRef.current,
        keyboardCanvas: keyboardCanvasRef.current,
        rulerCanvas: rulerCanvasRef.current,
        velocityCanvas: velocityCanvasRef.current,
        cc64Canvas: cc64CanvasRef.current,
        velocityPlayheadEl: velocityPlayheadRef.current,
        cc64PlayheadEl: cc64PlayheadRef.current,
        keyboardWidthPx: KEYBOARD_WIDTH_PX,
        rulerHeightPx: RULER_HEIGHT_PX,
      });
    }

    // Low-frequency DOM-ref readout update ONLY while playing (zero React re-renders!)
    const readoutInterval = window.setInterval(() => {
      if (ctrl.playback.isPlaying() && readoutRef.current) {
        readoutRef.current.textContent = ctrl.formatPlayheadReadout();
      }
    }, 80);

    // Responsive ResizeObserver syncing viewport cleanly
    const syncSize = () => {
      const el = containerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const gridW = Math.max(240, Math.floor(rect.width - KEYBOARD_WIDTH_PX));
      const gridH = Math.max(260, Math.floor(rect.height - RULER_HEIGHT_PX));
      ctrl.setViewportSize(gridW, gridH);
    };
    syncSize();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncSize) : null;
    if (ro && containerRef.current) ro.observe(containerRef.current);
    window.addEventListener('resize', syncSize);

    // Release any held keyboard audition keys on AudioContext interruption, tab blur, or hide
    const releaseAudition = () => {
      keyboardAuditionHeldRef.current = null;
      ctrl.releaseAllAudition();
    };
    const onVisibilityChange = () => {
      if (document.hidden) releaseAudition();
    };
    const onAudioStateChange = () => {
      if (pbClock) {
        ctrl.audition?.handleAudioStateChange(pbClock.state);
      }
    };
    window.addEventListener('blur', releaseAudition);
    document.addEventListener('visibilitychange', onVisibilityChange);
    pbClock?.audioContext.addEventListener('statechange', onAudioStateChange);

    return () => {
      window.removeEventListener('blur', releaseAudition);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      pbClock?.audioContext.removeEventListener('statechange', onAudioStateChange);
      window.removeEventListener('resize', syncSize);
      window.clearInterval(readoutInterval);
      ro?.disconnect();
      unmountCanvases?.();
      unsub();
      ctrl.dispose();
      controllerRef.current = null;
      const pb = playbackRef.current;
      playbackRef.current = null;
      if (pb) void pb.dispose();
    };
    // Intentionally keyed on mounted score identity; reloadLatest remounts via React `key`
  }, [initialDocument.score_id, revisionId]);

  useEffect(() => {
    controllerRef.current?.setReadOnly(readOnly);
  }, [readOnly]);

  // Global keyboard shortcuts when editor container has focus
  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (modalOpenRef.current) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
      return;
    }
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      return;
    }
    const handled = ctrl.onKeyDown({
      key: e.key,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
    });
    if (handled) {
      e.preventDefault();
    }
  }, []);

  // Native non-passive wheel listener so Ctrl/Cmd+wheel zoom does not trigger browser page zoom
  useEffect(() => {
    const overlay = overlayCanvasRef.current;
    if (!overlay) return;
    const onWheel = (e: WheelEvent) => {
      const ctrl = controllerRef.current;
      if (!ctrl) return;
      e.preventDefault();
      const rect = overlay.getBoundingClientRect();
      ctrl.onGridWheel({
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
      });
    };
    overlay.addEventListener('wheel', onWheel, { passive: false });
    return () => overlay.removeEventListener('wheel', onWheel);
  }, []);

  const handleSave = useCallback(async () => {
    const ctrl = controllerRef.current;
    if (!ctrl || !persistence || readOnly || savingRef.current || ctrl.isSaving()) return;
    if (!ctrl.getSnapshot().history.isDirty) return;

    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    setConflictMsg(null);
    setSaveSuccessMsg(null);
    try {
      let effectiveSummary = changeSummary.trim() || undefined;
      if (!effectiveSummary) {
        const baselineDoc = ctrl.getLastSavedDocument();
        const editedDoc = ctrl.getDocument();
        const totalNotes = editedDoc.tracks.reduce((sum, t) => sum + t.notes.length, 0);
        if (totalNotes <= 20_000) {
          const quickDiff = diffMusicScores(baselineDoc, editedDoc, {
            includeOverlay: false,
            limit: 1,
          });
          if (quickDiff.summary.hasChanges) {
            effectiveSummary = computeDiffSummaryText(quickDiff.summary, 200);
          }
        }
      }
      const res = await ctrl.saveRevision(effectiveSummary);
      setChangeSummary('');
      const stillDirty = ctrl.getSnapshot().history.isDirty;
      setSaveSuccessMsg(
        stillDirty
          ? `Saved immutable revision #${res.revision.revisionNumber} (v${res.version}) — newer local edits still unsaved.`
          : `Saved immutable revision #${res.revision.revisionNumber} (v${res.version}).`,
      );
      revisionDocCacheRef.current.set(res.revision.id, res.document);
      onSaved?.({
        revisionId: res.revision.id,
        version: res.version,
        revisionNumber: res.revision.revisionNumber,
      });
      if (historyOpen) {
        void loadRevisionHistoryRef.current(false);
      }
    } catch (err) {
      if (err instanceof OptimisticConcurrencyConflictError) {
        setConflictMsg(
          `Revision conflict: another edit updated this score to version ${err.currentVersion ?? 'newer'}. Your local edits remain intact below — reload the latest revision to merge safely.`,
        );
      } else {
        setSaveError(err instanceof Error ? err.message : 'Failed to save revision.');
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [changeSummary, historyOpen, onSaved, persistence, readOnly]);

  handleSaveRef.current = handleSave;

  const handleConfirmMidiImport = useCallback(
    async (importedDoc: MusicIrScoreDocument, summary: string) => {
      const ctrl = controllerRef.current;
      if (!ctrl || !persistence || readOnly) {
        throw new Error('Cannot import MIDI in read-only mode.');
      }
      setSaveError(null);
      setConflictMsg(null);
      setSaveSuccessMsg(null);
      const res = await ctrl.importDocumentAsRevision(importedDoc, summary);
      ctrl.fitToProject();
      revisionDocCacheRef.current.set(res.revision.id, res.document);
      setSaveSuccessMsg(
        `Imported MIDI into immutable revision #${res.revision.revisionNumber} (v${res.version}) — ${res.revision.noteCount} note${res.revision.noteCount === 1 ? '' : 's'}.`,
      );
      onSaved?.({
        revisionId: res.revision.id,
        version: res.version,
        revisionNumber: res.revision.revisionNumber,
        title: res.document.title,
        sourceType: res.document.source_provenance?.source_type ?? null,
      });
      if (historyOpen) {
        void loadRevisionHistoryRef.current(false);
      }
    },
    [historyOpen, onSaved, persistence, readOnly],
  );

  const loadRevisionHistory = useCallback(
    async (append: boolean) => {
      if (!persistence?.listRevisions) return;
      const doc = controllerRef.current?.getDocument() ?? initialDocument;
      if (append) {
        if (!historyHasMore || historyNextCursor === null || historyLoadingMore) return;
        setHistoryLoadingMore(true);
      } else {
        setHistoryLoading(true);
        setHistoryError(null);
      }
      try {
        const page = await persistence.listRevisions(doc.workspace_id, doc.score_id, {
          limit: REVISION_PAGE_SIZE,
          beforeRevisionNumber: append ? (historyNextCursor ?? undefined) : undefined,
          order: 'desc',
        });
        setHistoryTotal(page.totalCount);
        setHistoryHasMore(page.hasMore);
        setHistoryNextCursor(page.nextCursor);
        setRevisions((prev) => {
          if (!append) return page.revisions;
          const seen = new Set(prev.map((r) => r.id));
          return [...prev, ...page.revisions.filter((r) => !seen.has(r.id))];
        });
      } catch (err) {
        setHistoryError(err instanceof Error ? err.message : 'Failed to load revision history.');
      } finally {
        setHistoryLoading(false);
        setHistoryLoadingMore(false);
      }
    },
    [historyHasMore, historyLoadingMore, historyNextCursor, initialDocument, persistence],
  );
  const loadRevisionHistoryRef = useRef(loadRevisionHistory);
  loadRevisionHistoryRef.current = loadRevisionHistory;

  const getCachedRevisionDoc = useCallback(
    async (revId: string): Promise<MusicIrScoreDocument> => {
      const ctrl = controllerRef.current;
      const curRevId = ctrl?.getSnapshot().revisionId ?? revisionId;
      if (ctrl && curRevId === revId) {
        const saved = ctrl.getLastSavedDocument();
        revisionDocCacheRef.current.set(revId, saved);
        return saved;
      }
      const cache = revisionDocCacheRef.current;
      const cached = cache.get(revId);
      if (cached) {
        // Refresh LRU order
        cache.delete(revId);
        cache.set(revId, cached);
        return cached;
      }
      if (!persistence?.getRevision) {
        throw new Error('Revision loading is unavailable in this environment.');
      }
      const doc = ctrl?.getDocument() ?? initialDocument;
      const loaded = await persistence.getRevision(doc.workspace_id, doc.score_id, revId);
      if (cache.size >= REVISION_CACHE_MAX_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
      cache.set(revId, loaded.document);
      return loaded.document;
    },
    [initialDocument, persistence, revisionId],
  );

  // Compute Visual Score Diff off-thread in Web Worker whenever base/compare/mode/limit change
  useEffect(() => {
    if (!diffBaseId || !diffCompareId) {
      diffSeqRef.current += 1;
      setDiffResult(null);
      setDiffError(null);
      setDiffLoading(false);
      return;
    }
    const seq = (diffSeqRef.current += 1);
    setDiffLoading(true);
    setDiffError(null);

    void (async () => {
      try {
        const [baseDoc, compareDoc] = await Promise.all([
          getCachedRevisionDoc(diffBaseId),
          getCachedRevisionDoc(diffCompareId),
        ]);
        if (diffSeqRef.current !== seq) return;
        const computed = await runDiffOffThread(baseDoc, compareDoc, {
          matchingMode: diffMatchingMode,
          offset: 0,
          limit: diffLimit,
          includeOverlay: true,
        });
        if (diffSeqRef.current !== seq) return;
        setDiffResult(computed);
      } catch (err) {
        if (diffSeqRef.current !== seq) return;
        setDiffError(err instanceof Error ? err.message : 'Failed to compare revisions.');
      } finally {
        if (diffSeqRef.current === seq) {
          setDiffLoading(false);
        }
      }
    })();
  }, [diffBaseId, diffCompareId, diffMatchingMode, diffLimit, getCachedRevisionDoc]);

  const handleOpenCompare = useCallback((baseId: string, compareId: string) => {
    setDiffLimit(DIFF_PAGE_STEP);
    setFocusedChangeId(null);
    setOverlayShowAllTracks(false);
    setDiffBaseId(baseId);
    setDiffCompareId(compareId);
  }, []);

  const handleCloseDiff = useCallback(() => {
    diffSeqRef.current += 1;
    setDiffBaseId(null);
    setDiffCompareId(null);
    setDiffResult(null);
    setDiffError(null);
    setFocusedChangeId(null);
    setOverlayStats(null);
  }, []);

  const handleFocusDiffChange = useCallback((entry: DiffEntry) => {
    setFocusedChangeId(entry.id);
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    if (entry.trackId) {
      const switched = ctrl.setActiveTrack(entry.trackId);
      const existsInCurrent = ctrl.getDocument().tracks.some((t) => t.track_id === entry.trackId);
      setOverlayShowAllTracks(!switched && !existsInCurrent);
    } else {
      setOverlayShowAllTracks(false);
    }
    ctrl.scrollToPosition(entry.tick, entry.pitchMidi);
  }, []);

  const handleConfirmRestore = useCallback(
    async (targetRevisionId: string, summary: string) => {
      const ctrl = controllerRef.current;
      if (!ctrl || !persistence?.restoreRevision || readOnly) {
        throw new Error('Cannot restore revision in read-only mode.');
      }
      setSaveError(null);
      setConflictMsg(null);
      setSaveSuccessMsg(null);
      const res = await ctrl.restoreRevision(targetRevisionId, summary);
      ctrl.fitToProject();
      revisionDocCacheRef.current.set(res.revision.id, res.document);
      handleCloseDiff();
      setSaveSuccessMsg(
        `Restored into new immutable revision #${res.revision.revisionNumber} (v${res.version}).`,
      );
      onSaved?.({
        revisionId: res.revision.id,
        version: res.version,
        revisionNumber: res.revision.revisionNumber,
        title: res.document.title,
        sourceType: res.document.source_provenance?.source_type ?? null,
      });
      await loadRevisionHistoryRef.current(false);
    },
    [handleCloseDiff, onSaved, persistence, readOnly],
  );

  // Capture Ctrl+S (Windows/Linux) and Cmd+S (macOS) anywhere on the page while editor is mounted,
  // including inside the revision note input or when clean, to block browser Save Page reliably.
  useEffect(() => {
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (e.repeat || modalOpenRef.current) return;
        const ctrl = controllerRef.current;
        if (!ctrl || !persistence || readOnly || savingRef.current || ctrl.isSaving()) return;
        if (!ctrl.getSnapshot().history.isDirty) return;
        void handleSaveRef.current();
      }
    };
    window.addEventListener('keydown', onWindowKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onWindowKeyDown, { capture: true });
  }, [persistence, readOnly]);

  const velVisible = snapshot?.editor.lanes.velocity.visible ?? true;
  const velCollapsed = snapshot?.editor.lanes.velocity.collapsed ?? false;
  const velHeightPx = snapshot?.editor.lanes.velocity.heightPx ?? 108;
  const cc64Visible = snapshot?.editor.lanes.cc64.visible ?? true;
  const cc64Collapsed = snapshot?.editor.lanes.cc64.collapsed ?? false;
  const cc64HeightPx = snapshot?.editor.lanes.cc64.heightPx ?? 84;

  // Keep expression lane canvas refs & non-passive wheel listeners synced when lanes toggle/collapse
  useEffect(() => {
    const ctrl = controllerRef.current;
    const velCanvas = velVisible && !velCollapsed ? velocityCanvasRef.current : null;
    const ccCanvas = cc64Visible && !cc64Collapsed ? cc64CanvasRef.current : null;
    if (ctrl) {
      ctrl.setLaneRefs({
        velocityCanvas: velCanvas,
        cc64Canvas: ccCanvas,
        velocityPlayheadEl: velVisible && !velCollapsed ? velocityPlayheadRef.current : null,
        cc64PlayheadEl: cc64Visible && !cc64Collapsed ? cc64PlayheadRef.current : null,
      });
    }

    const bindWheel = (el: HTMLCanvasElement | null) => {
      if (!el) return null;
      const onWheel = (e: WheelEvent) => {
        const c = controllerRef.current;
        if (!c) return;
        e.preventDefault();
        const rect = el.getBoundingClientRect();
        c.onGridWheel({
          deltaX: e.deltaX,
          deltaY: e.deltaY,
          x: e.clientX - rect.left,
          y: 0,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
        });
      };
      el.addEventListener('wheel', onWheel, { passive: false });
      return () => el.removeEventListener('wheel', onWheel);
    };

    const unbindVel = bindWheel(velCanvas);
    const unbindCc = bindWheel(ccCanvas);
    return () => {
      unbindVel?.();
      unbindCc?.();
    };
  }, [velVisible, velCollapsed, cc64Visible, cc64Collapsed]);

  const startLaneResize = useCallback(
    (lane: 'velocity' | 'cc64', startClientY: number, startHeight: number) => {
      const onMove = (ev: PointerEvent) => {
        const delta = ev.clientY - startClientY;
        controllerRef.current?.setLaneConfig(lane, { heightPx: startHeight + delta });
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [],
  );

  const selectedNoteIds = snapshot?.editor.selectedNoteIds;
  const selectedControlEventIds = snapshot?.editor.selectedControlEventIds;
  const docRef = snapshot?.document;

  const velocitySummary = useMemo(() => {
    const c = controllerRef.current;
    if (!c || !selectedNoteIds || selectedNoteIds.size === 0 || !docRef) return null;
    let min = Infinity;
    let max = -Infinity;
    let nullCount = 0;
    let numericCount = 0;
    let scanned = 0;
    for (const id of selectedNoteIds) {
      const n = c.spatialIndex.getById(id);
      if (!n) continue;
      if (n.velocity === null) {
        nullCount += 1;
      } else {
        numericCount += 1;
        if (n.velocity < min) min = n.velocity;
        if (n.velocity > max) max = n.velocity;
      }
      scanned += 1;
      if (scanned >= 2000) break;
    }
    const truncated = selectedNoteIds.size > 2000;
    if (numericCount === 0 && nullCount > 0) {
      return { label: 'Unset (null)', singleValue: '' };
    }
    if (nullCount === 0 && numericCount > 0 && min === max && !truncated) {
      return { label: String(min), singleValue: String(min) };
    }
    if (numericCount > 0 && nullCount > 0) {
      return {
        label: min === max ? `${min} + ${nullCount} unset` : `${min}–${max} + ${nullCount} unset`,
        singleValue: '',
      };
    }
    if (numericCount > 0) {
      return { label: `Mixed (${min}–${max}${truncated ? '…' : ''})`, singleValue: '' };
    }
    return null;
  }, [selectedNoteIds, docRef]);

  const cc64Summary = useMemo(() => {
    const c = controllerRef.current;
    if (!c || !selectedControlEventIds || selectedControlEventIds.size === 0 || !docRef) return null;
    let min = Infinity;
    let max = -Infinity;
    let count = 0;
    for (const id of selectedControlEventIds) {
      const ev = c.controlIndex.getById(id);
      if (!ev) continue;
      count += 1;
      if (ev.value < min) min = ev.value;
      if (ev.value > max) max = ev.value;
      if (count >= 2000) break;
    }
    if (count === 0) return null;
    if (min === max && selectedControlEventIds.size <= 2000) {
      const stateText = min >= SUSTAIN_PEDAL_ON_THRESHOLD ? 'ON' : 'OFF';
      return { label: `${stateText} (${min})`, singleValue: String(min) };
    }
    return { label: `Mixed (${min}–${max})`, singleValue: '' };
  }, [selectedControlEventIds, docRef]);

  const velSummarySingle = velocitySummary?.singleValue ?? '';
  const cc64SummarySingle = cc64Summary?.singleValue ?? '';
  useEffect(() => {
    setVelDraft(velSummarySingle);
  }, [velSummarySingle, selectedNoteIds]);
  useEffect(() => {
    setCc64Draft(cc64SummarySingle);
  }, [cc64SummarySingle, selectedControlEventIds]);

  const commitVelocityDraft = useCallback(() => {
    if (readOnly) return;
    const trimmed = velDraft.trim();
    if (trimmed === '') return;
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed)) return;
    const clamped = Math.max(1, Math.min(127, parsed));
    setVelDraft(String(clamped));
    controllerRef.current?.setSelectedVelocities(clamped);
  }, [readOnly, velDraft]);

  const commitCc64Draft = useCallback(() => {
    if (readOnly) return;
    const trimmed = cc64Draft.trim();
    if (trimmed === '') return;
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed)) return;
    const clamped = Math.max(0, Math.min(127, parsed));
    setCc64Draft(String(clamped));
    controllerRef.current?.updateSelectedCc64Values(clamped);
  }, [readOnly, cc64Draft]);

  const ctrl = controllerRef.current;
  const tool = snapshot?.editor.tool ?? 'select';
  const snap = snapshot?.editor.snapDivision ?? 'sixteenth';
  const defaultNewNoteVelocity = snapshot?.editor.defaultNewNoteVelocity ?? null;
  const isPlaying = snapshot?.playback.isPlaying ?? false;
  const isDirty = snapshot?.history.isDirty ?? false;
  const noteCount = snapshot?.noteCount ?? 0;
  const selectedCount = snapshot?.selectedCount ?? 0;
  const controlEventCount = snapshot?.controlEventCount ?? 0;
  const selectedControlCount = snapshot?.selectedControlCount ?? 0;
  const activeAuditionPitches = snapshot?.activeAuditionPitches ?? [];
  const focusedKeyboardMidi = snapshot?.editor.focusedKeyboardMidi ?? null;
  const hoverEdge = snapshot?.editor.hoveredResizeEdge ?? null;
  const currentDoc = snapshot?.document ?? initialDocument;
  const activeTrackId = snapshot?.editor.activeTrackId ?? currentDoc.tracks[0]?.track_id ?? null;
  const currentRevisionIdLive = snapshot?.revisionId ?? revisionId;
  const diffActive = diffResult !== null;
  const overlayTrackFilter =
    overlayShowAllTracks ||
    (currentDoc.tracks.length <= 1 && (diffResult?.matchingDiagnostics.trackMappings.length ?? 0) <= 1)
      ? null
      : activeTrackId;

  const gridCursor =
    tool === 'draw'
      ? 'crosshair'
      : tool === 'erase'
        ? 'not-allowed'
        : hoverEdge !== null
          ? 'ew-resize'
          : 'default';

  const isSavingNow = saving || Boolean(snapshot?.isSaving);
  const derivedSaveStatus: 'saving' | 'conflict' | 'failed' | 'dirty' | 'saved' = isSavingNow
    ? 'saving'
    : conflictMsg
      ? 'conflict'
      : saveError
        ? 'failed'
        : isDirty
          ? 'dirty'
          : 'saved';
  const saveStatusLabel =
    derivedSaveStatus === 'saving'
      ? 'Saving...'
      : derivedSaveStatus === 'conflict'
        ? 'Conflict'
        : derivedSaveStatus === 'failed'
          ? 'Save Failed'
          : derivedSaveStatus === 'dirty'
            ? 'Dirty'
            : 'Saved';
  const saveStatusClass =
    derivedSaveStatus === 'saving'
      ? 'text-sky-300'
      : derivedSaveStatus === 'conflict'
        ? 'text-amber-300'
        : derivedSaveStatus === 'failed'
          ? 'text-red-300'
          : derivedSaveStatus === 'dirty'
            ? 'text-amber-400'
            : 'text-emerald-400';

  return (
    <div
      ref={workspaceRef}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      className="flex flex-col rounded-xl border border-zinc-800 bg-[#0d0e13] text-zinc-100 outline-none focus-visible:ring-1 focus-visible:ring-indigo-500"
      data-testid="piano-roll-workspace"
    >
      {/* Top DAW Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-950/90 px-3 py-2 text-xs">
        {/* Editing Tools */}
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center rounded-md border border-zinc-800 bg-zinc-900 p-0.5">
            {(
              [
                { id: 'select', label: 'Select (V)', icon: MousePointer2 },
                { id: 'draw', label: 'Draw (B)', icon: Pencil },
                { id: 'erase', label: 'Erase (E)', icon: Eraser },
              ] as const
            ).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                title={label}
                data-testid={`tool-${id}`}
                disabled={readOnly && id !== 'select'}
                onClick={() => ctrl?.setTool(id)}
                className={`inline-flex items-center gap-1 rounded px-2 py-1 transition-colors disabled:opacity-40 ${
                  tool === id
                    ? 'bg-indigo-600 text-white'
                    : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span className="hidden sm:inline capitalize">{id}</span>
              </button>
            ))}
          </div>

          {/* Snap Selector */}
          <label className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-zinc-400">
            <span>Snap</span>
            <select
              aria-label="Snap division"
              data-testid="snap-select"
              value={snap}
              onChange={(e) => ctrl?.setSnapDivision(e.target.value as SnapDivision)}
              className="bg-transparent text-zinc-100 outline-none"
            >
              {ALL_SNAP_DIVISIONS.map((d) => (
                <option key={d} value={d} className="bg-zinc-900 text-zinc-100">
                  {SNAP_DIVISION_LABELS[d]}
                </option>
              ))}
            </select>
          </label>

          {/* Undo / Redo / Edit Actions */}
          <div className="flex items-center gap-0.5 border-l border-zinc-800 pl-1.5">
            <button
              type="button"
              title="Undo (Ctrl/Cmd+Z)"
              disabled={readOnly || !snapshot?.history.canUndo}
              onClick={() => ctrl?.undo()}
              className="rounded p-1.5 text-zinc-300 hover:bg-zinc-800 disabled:opacity-35"
            >
              <Undo2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="Redo (Ctrl/Cmd+Y)"
              disabled={readOnly || !snapshot?.history.canRedo}
              onClick={() => ctrl?.redo()}
              className="rounded p-1.5 text-zinc-300 hover:bg-zinc-800 disabled:opacity-35"
            >
              <Redo2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="Duplicate Selected (Ctrl/Cmd+D)"
              disabled={readOnly || selectedCount === 0}
              onClick={() => ctrl?.duplicateSelected()}
              className="rounded p-1.5 text-zinc-300 hover:bg-zinc-800 disabled:opacity-35"
            >
              <Copy className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="Delete Selected (Delete)"
              disabled={readOnly || (selectedCount === 0 && selectedControlCount === 0)}
              onClick={() => {
                if (selectedCount > 0) ctrl?.deleteSelected();
                else ctrl?.deleteSelectedCc64Events();
                workspaceRef.current?.focus({ preventScroll: true });
              }}
              className="rounded p-1.5 text-zinc-300 hover:bg-zinc-800 disabled:opacity-35"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Transport & Playhead Readout */}
        <div className="flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900 px-1.5 py-0.5">
          <button
            type="button"
            title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
            disabled={!ctrl?.playback.hasEngine}
            onClick={() => void ctrl?.playback.togglePlayPause()}
            className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2.5 py-1 font-medium text-white hover:bg-emerald-500 disabled:opacity-40"
          >
            {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
            <span>{isPlaying ? 'Pause' : 'Play'}</span>
          </button>
          <button
            type="button"
            title="Stop"
            disabled={!ctrl?.playback.hasEngine}
            onClick={() => ctrl?.playback.stop()}
            className="rounded p-1.5 text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
          >
            <Square className="h-3.5 w-3.5" />
          </button>
          <span
            ref={readoutRef}
            className="min-w-[54px] px-1.5 text-center font-mono text-xs text-amber-300"
            data-testid="playhead-readout"
          >
            1:1:1
          </span>
        </div>

        {/* Zoom & Save Revision */}
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center gap-0.5 rounded-md border border-zinc-800 bg-zinc-900 p-0.5">
            <button
              type="button"
              title="Zoom Out Horizontally"
              onClick={() => ctrl?.zoomHorizontal(1 / 1.25)}
              className="rounded p-1 text-zinc-300 hover:bg-zinc-800"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="Zoom In Horizontally"
              onClick={() => ctrl?.zoomHorizontal(1.25)}
              className="rounded p-1 text-zinc-300 hover:bg-zinc-800"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="Fit to Project (F)"
              onClick={() => ctrl?.fitToProject()}
              className="rounded p-1 text-zinc-300 hover:bg-zinc-800"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          </div>

          {persistence && (
            <div className="flex items-center gap-1.5 border-l border-zinc-800 pl-1.5">
              <input
                type="text"
                placeholder="Revision note..."
                data-testid="revision-summary-input"
                value={changeSummary}
                disabled={readOnly || isSavingNow}
                onChange={(e) => setChangeSummary(e.target.value)}
                maxLength={120}
                className="hidden w-36 rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-200 placeholder:text-zinc-500 outline-none focus:border-indigo-500 lg:block"
              />
              <button
                type="button"
                data-testid="save-revision-btn"
                title="Save Revision (Ctrl/Cmd+S)"
                disabled={readOnly || isSavingNow || !isDirty}
                onClick={() => void handleSave()}
                className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
              >
                <Save className="h-3.5 w-3.5" />
                <span>
                  {isSavingNow
                    ? 'Saving...'
                    : derivedSaveStatus === 'failed'
                      ? 'Retry Save'
                      : isDirty
                        ? 'Save Revision'
                        : 'Saved'}
                </span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Status / Conflict / Read-Only Banners */}
      {readOnly && (
        <div
          data-testid="read-only-banner"
          className="border-b border-zinc-800 bg-zinc-900/80 px-4 py-1.5 text-xs text-zinc-400"
        >
          Read-only view — you do not have edit permission (<code className="text-zinc-300">project.update</code>) for this score.
        </div>
      )}
      {conflictMsg && (
        <div
          data-testid="conflict-banner"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-950/60 px-4 py-2 text-xs text-amber-200"
        >
          <span>{conflictMsg}</span>
          {onReloadLatest && (
            <button
              type="button"
              data-testid="reload-latest-btn"
              onClick={() => void onReloadLatest()}
              className="rounded border border-amber-400/60 px-2.5 py-1 font-medium text-amber-100 hover:bg-amber-900/50"
            >
              Reload Latest Revision
            </button>
          )}
        </div>
      )}
      {saveError && (
        <div
          data-testid="save-error-banner"
          className="border-b border-red-500/40 bg-red-950/60 px-4 py-2 text-xs text-red-200"
        >
          {saveError}
        </div>
      )}
      {saveSuccessMsg && (
        <div
          data-testid="save-success-banner"
          className="border-b border-emerald-500/40 bg-emerald-950/50 px-4 py-1.5 text-xs text-emerald-200"
        >
          {saveSuccessMsg}
        </div>
      )}

      {/* Main 5-Canvas Synchronized Piano Roll Surface */}
      <div
        ref={containerRef}
        className="relative h-[540px] w-full select-none overflow-hidden touch-none"
      >
        {/* Top-left corner cap (PPQ & octave standard badge) */}
        <div
          style={{ width: KEYBOARD_WIDTH_PX, height: RULER_HEIGHT_PX }}
          className="absolute left-0 top-0 z-20 flex items-center justify-center border-b border-r border-zinc-800 bg-zinc-950 font-mono text-[10px] text-zinc-500"
          title={`PPQ: ${initialDocument.ppq} • SPN: C4 = MIDI 60`}
        >
          {initialDocument.ppq}
        </div>

        {/* Musical Timeline Ruler (clickable/draggable seek) */}
        <canvas
          ref={rulerCanvasRef}
          data-testid="piano-roll-ruler-canvas"
          style={{ left: KEYBOARD_WIDTH_PX, height: RULER_HEIGHT_PX }}
          className="absolute top-0 z-10 cursor-pointer"
          onPointerDown={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            e.currentTarget.setPointerCapture(e.pointerId);
            setSeekingRuler(true);
            controllerRef.current?.onRulerSeekAtX(e.clientX - rect.left);
          }}
          onPointerMove={(e) => {
            if (!seekingRuler) return;
            const rect = e.currentTarget.getBoundingClientRect();
            controllerRef.current?.onRulerSeekAtX(e.clientX - rect.left);
          }}
          onPointerUp={() => setSeekingRuler(false)}
          onPointerCancel={() => setSeekingRuler(false)}
        />

        {/* 88-Key Standard Piano Keyboard (A0..C8) — clickable/draggable/keyboard-accessible audition */}
        <canvas
          ref={keyboardCanvasRef}
          data-testid="piano-roll-keyboard-canvas"
          data-active-audition={activeAuditionPitches.join(',')}
          data-focused-midi={focusedKeyboardMidi ?? ''}
          tabIndex={0}
          role="application"
          aria-label={
            focusedKeyboardMidi !== null
              ? `88-key piano keyboard, focused ${midiToPitchLabel(focusedKeyboardMidi)} (MIDI ${focusedKeyboardMidi}). Use Up/Down arrows and Enter or Space to audition.`
              : '88-key piano keyboard (A0 to C8). Click keys or press Enter/Space to audition without editing the score.'
          }
          title={
            focusedKeyboardMidi !== null
              ? `${midiToPitchLabel(focusedKeyboardMidi)} (MIDI ${focusedKeyboardMidi})`
              : 'Click or drag keys to audition (does not modify score)'
          }
          style={{ width: KEYBOARD_WIDTH_PX, top: RULER_HEIGHT_PX }}
          className="absolute left-0 z-10 cursor-pointer border-r border-zinc-800 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-indigo-400"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            const rect = e.currentTarget.getBoundingClientRect();
            e.currentTarget.setPointerCapture(e.pointerId);
            controllerRef.current?.onKeyboardPointerDown({
              x: e.clientX - rect.left,
              y: e.clientY - rect.top,
              keyboardWidth: rect.width,
              pointerId: e.pointerId,
              button: e.button,
            });
          }}
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            controllerRef.current?.onKeyboardPointerMove({
              x: e.clientX - rect.left,
              y: e.clientY - rect.top,
              keyboardWidth: rect.width,
              pointerId: e.pointerId,
            });
          }}
          onPointerUp={(e) => {
            controllerRef.current?.onKeyboardPointerUp(e.pointerId);
          }}
          onLostPointerCapture={(e) => {
            controllerRef.current?.onKeyboardPointerUp(e.pointerId);
          }}
          onPointerLeave={(e) => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) {
              controllerRef.current?.onKeyboardPointerLeave();
            }
          }}
          onPointerCancel={() => {
            controllerRef.current?.onKeyboardPointerCancel();
          }}
          onFocus={() => {
            const c = controllerRef.current;
            if (c && c.store.getSnapshot().focusedKeyboardMidi === null) {
              c.setFocusedKeyboardMidi(60);
            }
          }}
          onBlur={() => {
            keyboardAuditionHeldRef.current = null;
            controllerRef.current?.setFocusedKeyboardMidi(null);
            controllerRef.current?.releaseAllAudition();
          }}
          onKeyDown={(e) => {
            const c = controllerRef.current;
            if (!c) return;
            const cur = c.store.getSnapshot().focusedKeyboardMidi ?? 60;
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              e.stopPropagation();
              c.setFocusedKeyboardMidi(cur + 1);
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              e.stopPropagation();
              c.setFocusedKeyboardMidi(cur - 1);
            } else if (e.key === 'Home') {
              e.preventDefault();
              e.stopPropagation();
              c.setFocusedKeyboardMidi(21);
            } else if (e.key === 'End') {
              e.preventDefault();
              e.stopPropagation();
              c.setFocusedKeyboardMidi(108);
            } else if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              e.stopPropagation();
              if (!e.repeat) {
                keyboardAuditionHeldRef.current = cur;
                c.auditionKeyDown(cur);
              }
            } else if (e.key === 'Escape') {
              keyboardAuditionHeldRef.current = null;
              c.releaseAllAudition();
            }
          }}
          onKeyUp={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              e.stopPropagation();
              const held = keyboardAuditionHeldRef.current;
              keyboardAuditionHeldRef.current = null;
              if (held !== null) {
                controllerRef.current?.auditionKeyUp(held);
              } else {
                controllerRef.current?.releaseAllAudition();
              }
            }
          }}
        />

        {/* Layered Note Grid: Layer 0 (Grid) + Layer 1 (Notes) + Layer 2 (Playhead/Overlay) */}
        <div
          style={{ left: KEYBOARD_WIDTH_PX, top: RULER_HEIGHT_PX, cursor: gridCursor }}
          className="absolute bottom-0 right-0"
        >
          <canvas
            ref={gridCanvasRef}
            data-testid="piano-roll-grid-layer"
            className="pointer-events-none absolute inset-0"
          />
          <canvas
            ref={notesCanvasRef}
            data-testid="piano-roll-notes-canvas"
            className={`pointer-events-none absolute inset-0 transition-opacity ${diffActive ? 'opacity-30' : 'opacity-100'}`}
          />
          {diffResult && snapshot && (
            <ScoreDiffOverlay
              overlay={diffResult.overlay}
              viewport={snapshot.editor.viewport}
              activeTrackId={overlayTrackFilter}
              focusedChangeId={focusedChangeId}
              onRenderStats={setOverlayStats}
            />
          )}
          <canvas
            ref={overlayCanvasRef}
            className="absolute inset-0 touch-none"
            data-testid="piano-roll-grid-canvas"
            data-scroll-x={snapshot?.editor.viewport.scrollX ?? 0}
            data-scroll-y={snapshot?.editor.viewport.scrollY ?? 0}
            data-pixels-per-tick={snapshot?.editor.viewport.pixelsPerTick ?? 0.2}
            data-row-height={snapshot?.editor.viewport.rowHeightPx ?? 16}
            onPointerDown={(e) => {
              workspaceRef.current?.focus({ preventScroll: true });
              const rect = e.currentTarget.getBoundingClientRect();
              e.currentTarget.setPointerCapture(e.pointerId);
              controllerRef.current?.onGridPointerDown({
                x: e.clientX - rect.left,
                y: e.clientY - rect.top,
                pointerId: e.pointerId,
                pointerType: e.pointerType,
                button: e.button,
                ctrlKey: e.ctrlKey,
                metaKey: e.metaKey,
                shiftKey: e.shiftKey,
              });
            }}
            onPointerMove={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              controllerRef.current?.onGridPointerMove({
                x: e.clientX - rect.left,
                y: e.clientY - rect.top,
                pointerId: e.pointerId,
                pointerType: e.pointerType,
              });
            }}
            onPointerUp={(e) => {
              controllerRef.current?.onGridPointerUp({
                pointerId: e.pointerId,
                pointerType: e.pointerType,
              });
            }}
            onPointerCancel={() => controllerRef.current?.cancelDrag()}
          />

          {noteCount === 0 && !readOnly && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <p className="rounded-lg border border-zinc-800/80 bg-zinc-950/75 px-4 py-2 text-xs text-zinc-400">
                Empty piano track — switch to <strong className="text-zinc-200">Draw (B)</strong> and click or drag on the grid to add notes.
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Fixed-Height Expression Controls & Inspector Strip (strictly h-9 -> zero mid-drag lane layout shift!) */}
      <div
        data-testid="expression-inspector-bar"
        className="flex h-9 flex-nowrap items-center justify-between gap-2 overflow-x-auto border-t border-zinc-800 bg-zinc-950/95 px-3 text-[11px] text-zinc-300"
      >
        <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
          <div className="flex items-center rounded border border-zinc-800 bg-zinc-900 p-0.5">
            <button
              type="button"
              data-testid="toggle-velocity-lane"
              aria-pressed={velVisible}
              title="Toggle Velocity Lane"
              onClick={() => ctrl?.setLaneConfig('velocity', { visible: !velVisible })}
              className={`rounded px-2 py-0.5 font-medium transition-colors ${
                velVisible
                  ? 'bg-indigo-600/80 text-white'
                  : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'
              }`}
            >
              Velocity
            </button>
            <button
              type="button"
              data-testid="toggle-cc64-lane"
              aria-pressed={cc64Visible}
              title="Toggle Sustain Pedal (CC64) Lane"
              onClick={() => ctrl?.setLaneConfig('cc64', { visible: !cc64Visible })}
              className={`rounded px-2 py-0.5 font-medium transition-colors ${
                cc64Visible
                  ? 'bg-emerald-600/80 text-white'
                  : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'
              }`}
            >
              Sustain CC64
            </button>
          </div>

          <label
            className="inline-flex items-center gap-1.5 rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-zinc-400"
            title="Default velocity applied ONLY when drawing new manual notes. Existing AI notes with velocity null are never altered."
          >
            <span>New note vel</span>
            <select
              aria-label="Default velocity for new manual notes"
              data-testid="default-velocity-select"
              disabled={readOnly}
              value={defaultNewNoteVelocity === null ? '' : String(defaultNewNoteVelocity)}
              onChange={(e) => {
                const v = e.target.value;
                ctrl?.setDefaultNewNoteVelocity(v === '' ? null : Number.parseInt(v, 10));
              }}
              className="bg-transparent text-zinc-100 outline-none disabled:opacity-50"
            >
              <option value="" className="bg-zinc-900 text-zinc-100">
                Unset (null)
              </option>
              <option value="64" className="bg-zinc-900 text-zinc-100">
                64 (mp)
              </option>
              <option value="80" className="bg-zinc-900 text-zinc-100">
                80 (mf)
              </option>
              <option value="96" className="bg-zinc-900 text-zinc-100">
                96 (f)
              </option>
              <option value="112" className="bg-zinc-900 text-zinc-100">
                112 (ff)
              </option>
            </select>
          </label>

          {currentDoc.tracks.length > 1 && (
            <label
              className="inline-flex items-center gap-1.5 rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-zinc-400"
              title="Switch active track in the Piano Roll editor"
            >
              <span>Track</span>
              <select
                aria-label="Active track"
                data-testid="active-track-select"
                value={activeTrackId ?? ''}
                onChange={(e) => ctrl?.setActiveTrack(e.target.value)}
                className="max-w-[160px] truncate bg-transparent text-zinc-100 outline-none"
              >
                {currentDoc.tracks.map((trk, idx) => (
                  <option key={trk.track_id} value={trk.track_id} className="bg-zinc-900 text-zinc-100">
                    {idx + 1}. {trk.name} ({trk.notes.length})
                  </option>
                ))}
              </select>
            </label>
          )}

          {/* MIDI Interoperability (SMF 0/1 Import & Export — ADR-016) */}
          <div className="flex items-center gap-1 border-l border-zinc-800 pl-2">
            {persistence && !readOnly && (
              <button
                type="button"
                data-testid="midi-import-btn"
                title="Import Standard MIDI File (.mid / .midi) with preview & fidelity report"
                onClick={() => setImportModalOpen(true)}
                className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-medium text-zinc-200 transition-colors hover:border-indigo-500/60 hover:bg-zinc-800"
              >
                <FileUp className="h-3 w-3 text-indigo-400" />
                <span>Import MIDI</span>
              </button>
            )}
            <button
              type="button"
              data-testid="midi-export-btn"
              title="Export current Music IR score to Standard MIDI File (.mid) locally"
              onClick={() => setExportModalOpen(true)}
              className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-medium text-zinc-200 transition-colors hover:border-emerald-500/60 hover:bg-zinc-800"
            >
              <Download className="h-3 w-3 text-emerald-400" />
              <span>Export MIDI</span>
            </button>
            {persistence?.listRevisions && (
              <button
                type="button"
                data-testid="revision-history-btn"
                title="Open Revision History, Diff Viewer & Restore"
                onClick={() => {
                  const next = !historyOpen;
                  setHistoryOpen(next);
                  if (next) void loadRevisionHistory(false);
                }}
                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-medium transition-colors ${
                  historyOpen || diffActive
                    ? 'border-indigo-500/70 bg-indigo-950/60 text-indigo-200'
                    : 'border-zinc-700 bg-zinc-900 text-zinc-200 hover:border-indigo-500/60 hover:bg-zinc-800'
                }`}
              >
                <History className="h-3 w-3 text-indigo-400" />
                <span>History</span>
              </button>
            )}
          </div>
        </div>

        {/* Selected Note / CC64 Precision Inspector */}
        <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
          {selectedCount > 0 && velocitySummary ? (
            <div className="flex items-center gap-1.5" data-testid="velocity-inspector">
              <span className="text-zinc-400">
                {selectedCount} note{selectedCount === 1 ? '' : 's'} vel:
              </span>
              <span data-testid="selected-velocity-readout" className="font-mono text-zinc-100">
                {velocitySummary.label}
              </span>
              <input
                type="number"
                min={1}
                max={127}
                step={1}
                placeholder="1–127"
                aria-label="Selected note velocity"
                data-testid="selected-velocity-input"
                disabled={readOnly}
                value={velDraft}
                onChange={(e) => setVelDraft(e.target.value)}
                onBlur={commitVelocityDraft}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitVelocityDraft();
                  }
                }}
                className="w-16 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 font-mono text-zinc-100 outline-none focus:border-indigo-500 disabled:opacity-40"
              />
              <button
                type="button"
                data-testid="selected-velocity-apply"
                disabled={readOnly || velDraft.trim() === ''}
                onClick={commitVelocityDraft}
                className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
              >
                Set
              </button>
              <button
                type="button"
                data-testid="selected-velocity-clear"
                title="Clear velocity back to null (unset)"
                disabled={readOnly}
                onClick={() => {
                  ctrl?.setSelectedVelocities(null);
                  workspaceRef.current?.focus({ preventScroll: true });
                }}
                className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-40"
              >
                Set null
              </button>
            </div>
          ) : selectedControlCount > 0 && cc64Summary ? (
            <div className="flex items-center gap-1.5" data-testid="cc64-inspector">
              <span className="text-zinc-400">
                {selectedControlCount} CC64:
              </span>
              <span data-testid="selected-cc64-readout" className="font-mono text-emerald-300">
                {cc64Summary.label}
              </span>
              <button
                type="button"
                data-testid="cc64-set-on-btn"
                disabled={readOnly}
                onClick={() => ctrl?.updateSelectedCc64Values(127)}
                className="rounded border border-emerald-700/70 bg-emerald-950/60 px-1.5 py-0.5 text-emerald-200 hover:bg-emerald-900/60 disabled:opacity-40"
              >
                ON (127)
              </button>
              <button
                type="button"
                data-testid="cc64-set-off-btn"
                disabled={readOnly}
                onClick={() => ctrl?.updateSelectedCc64Values(0)}
                className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
              >
                OFF (0)
              </button>
              <input
                type="number"
                min={0}
                max={127}
                step={1}
                placeholder="0–127"
                aria-label="Selected CC64 value"
                data-testid="selected-cc64-input"
                disabled={readOnly}
                value={cc64Draft}
                onChange={(e) => setCc64Draft(e.target.value)}
                onBlur={commitCc64Draft}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitCc64Draft();
                  }
                }}
                className="w-16 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 font-mono text-zinc-100 outline-none focus:border-emerald-500 disabled:opacity-40"
              />
              <button
                type="button"
                data-testid="delete-cc64-btn"
                disabled={readOnly}
                onClick={() => {
                  ctrl?.deleteSelectedCc64Events();
                  workspaceRef.current?.focus({ preventScroll: true });
                }}
                className="rounded border border-red-800/70 bg-red-950/50 px-1.5 py-0.5 text-red-200 hover:bg-red-900/50 disabled:opacity-40"
              >
                Delete
              </button>
            </div>
          ) : (
            <span className="hidden text-zinc-500 2xl:inline">
              Dashed ◇ = unset (null) AI velocity • Click CC64 lane to toggle ON/OFF (Shift for exact 0–127)
            </span>
          )}
        </div>
      </div>

      {/* Docked Collapsible & Resizable Velocity Lane */}
      {velVisible && (
        <div
          data-testid="velocity-lane"
          className="relative flex w-full select-none flex-col border-t border-zinc-800 bg-[#0b0c10]"
        >
          <div
            className="relative flex w-full"
            style={{ height: velCollapsed ? 24 : velHeightPx }}
          >
            {/* Left 64px Axis Gutter (aligned with piano keyboard) */}
            <div
              style={{ width: KEYBOARD_WIDTH_PX }}
              className="flex shrink-0 flex-col justify-between border-r border-zinc-800 bg-zinc-950 px-1 py-0.5 font-mono text-[9px] text-zinc-500"
            >
              <div className="flex items-center justify-between gap-0.5 text-zinc-300">
                <button
                  type="button"
                  data-testid="collapse-velocity-lane"
                  title={velCollapsed ? 'Expand Velocity Lane' : 'Collapse Velocity Lane'}
                  onClick={() => ctrl?.setLaneConfig('velocity', { collapsed: !velCollapsed })}
                  className="inline-flex items-center hover:text-white"
                >
                  {velCollapsed ? (
                    <ChevronRight className="h-3 w-3" />
                  ) : (
                    <ChevronDown className="h-3 w-3" />
                  )}
                  <span className="font-semibold">VEL</span>
                </button>
                <button
                  type="button"
                  title="Hide Velocity Lane"
                  onClick={() => ctrl?.setLaneConfig('velocity', { visible: false })}
                  className="text-zinc-500 hover:text-zinc-200"
                >
                  <EyeOff className="h-2.5 w-2.5" />
                </button>
              </div>
              {!velCollapsed && (
                <>
                  <span className="self-end leading-none">127</span>
                  <span className="self-end leading-none">64</span>
                  <span className="self-end leading-none">1</span>
                </>
              )}
            </div>

            {velCollapsed ? (
              <div className="flex flex-1 items-center px-3 text-[10px] text-zinc-500">
                Velocity Lane collapsed ({noteCount} note{noteCount === 1 ? '' : 's'})
              </div>
            ) : (
              <div className="relative flex-1 overflow-hidden">
                <canvas
                  ref={velocityCanvasRef}
                  data-testid="velocity-lane-canvas"
                  className={`block touch-none ${readOnly ? 'cursor-default' : 'cursor-ns-resize'}`}
                  onPointerDown={(e) => {
                    workspaceRef.current?.focus({ preventScroll: true });
                    const rect = e.currentTarget.getBoundingClientRect();
                    e.currentTarget.setPointerCapture(e.pointerId);
                    controllerRef.current?.onVelocityPointerDown({
                      x: e.clientX - rect.left,
                      y: e.clientY - rect.top,
                      laneHeight: rect.height,
                      button: e.button,
                    });
                  }}
                  onPointerMove={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    controllerRef.current?.onVelocityPointerMove({
                      x: e.clientX - rect.left,
                      y: e.clientY - rect.top,
                      laneHeight: rect.height,
                    });
                  }}
                  onPointerUp={() => controllerRef.current?.onVelocityPointerUp()}
                  onPointerCancel={() => controllerRef.current?.cancelDrag()}
                  onPointerLeave={() => controllerRef.current?.onVelocityPointerLeave()}
                />
                <div
                  ref={velocityPlayheadRef}
                  data-testid="velocity-lane-playhead"
                  className="pointer-events-none absolute bottom-0 left-0 top-0 w-[1.5px] bg-amber-400/90 will-change-transform"
                  style={{ display: 'none' }}
                />
              </div>
            )}
          </div>
          {!velCollapsed && (
            <div
              data-testid="velocity-lane-resize"
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize Velocity Lane"
              onPointerDown={(e) => {
                e.preventDefault();
                startLaneResize('velocity', e.clientY, velHeightPx);
              }}
              className="h-1.5 w-full cursor-ns-resize bg-transparent transition-colors hover:bg-indigo-500/40"
            />
          )}
        </div>
      )}

      {/* Docked Collapsible & Resizable Sustain Pedal (CC64) Lane */}
      {cc64Visible && (
        <div
          data-testid="cc64-lane"
          className="relative flex w-full select-none flex-col border-t border-zinc-800 bg-[#0b0c10]"
        >
          <div
            className="relative flex w-full"
            style={{ height: cc64Collapsed ? 24 : cc64HeightPx }}
          >
            {/* Left 64px Axis Gutter */}
            <div
              style={{ width: KEYBOARD_WIDTH_PX }}
              className="flex shrink-0 flex-col justify-between border-r border-zinc-800 bg-zinc-950 px-1 py-0.5 font-mono text-[9px] text-zinc-500"
            >
              <div className="flex items-center justify-between gap-0.5 text-zinc-300">
                <button
                  type="button"
                  data-testid="collapse-cc64-lane"
                  title={cc64Collapsed ? 'Expand CC64 Lane' : 'Collapse CC64 Lane'}
                  onClick={() => ctrl?.setLaneConfig('cc64', { collapsed: !cc64Collapsed })}
                  className="inline-flex items-center hover:text-white"
                >
                  {cc64Collapsed ? (
                    <ChevronRight className="h-3 w-3" />
                  ) : (
                    <ChevronDown className="h-3 w-3" />
                  )}
                  <span className="font-semibold">CC64</span>
                </button>
                <button
                  type="button"
                  title="Hide CC64 Lane"
                  onClick={() => ctrl?.setLaneConfig('cc64', { visible: false })}
                  className="text-zinc-500 hover:text-zinc-200"
                >
                  <EyeOff className="h-2.5 w-2.5" />
                </button>
              </div>
              {!cc64Collapsed && (
                <>
                  <span className="self-end leading-none text-emerald-400/80">ON</span>
                  <span className="self-end leading-none">64</span>
                  <span className="self-end leading-none">OFF</span>
                </>
              )}
            </div>

            {cc64Collapsed ? (
              <div className="flex flex-1 items-center px-3 text-[10px] text-zinc-500">
                Sustain Pedal (CC64) Lane collapsed ({controlEventCount} event{controlEventCount === 1 ? '' : 's'})
              </div>
            ) : (
              <div className="relative flex-1 overflow-hidden">
                <canvas
                  ref={cc64CanvasRef}
                  data-testid="cc64-lane-canvas"
                  className={`block touch-none ${readOnly ? 'cursor-default' : 'cursor-crosshair'}`}
                  onPointerDown={(e) => {
                    workspaceRef.current?.focus({ preventScroll: true });
                    const rect = e.currentTarget.getBoundingClientRect();
                    e.currentTarget.setPointerCapture(e.pointerId);
                    controllerRef.current?.onCc64PointerDown({
                      x: e.clientX - rect.left,
                      y: e.clientY - rect.top,
                      laneHeight: rect.height,
                      button: e.button,
                      ctrlKey: e.ctrlKey,
                      metaKey: e.metaKey,
                      shiftKey: e.shiftKey,
                    });
                  }}
                  onPointerMove={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    controllerRef.current?.onCc64PointerMove({
                      x: e.clientX - rect.left,
                      y: e.clientY - rect.top,
                      laneHeight: rect.height,
                      shiftKey: e.shiftKey,
                    });
                  }}
                  onPointerUp={() => controllerRef.current?.onCc64PointerUp()}
                  onPointerCancel={() => controllerRef.current?.cancelDrag()}
                  onPointerLeave={() => controllerRef.current?.onCc64PointerLeave()}
                  onDoubleClick={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    controllerRef.current?.onCc64DoubleClick({
                      x: e.clientX - rect.left,
                      y: e.clientY - rect.top,
                      laneHeight: rect.height,
                    });
                  }}
                />
                <div
                  ref={cc64PlayheadRef}
                  data-testid="cc64-lane-playhead"
                  className="pointer-events-none absolute bottom-0 left-0 top-0 w-[1.5px] bg-amber-400/90 will-change-transform"
                  style={{ display: 'none' }}
                />
              </div>
            )}
          </div>
          {!cc64Collapsed && (
            <div
              data-testid="cc64-lane-resize"
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize Sustain Pedal CC64 Lane"
              onPointerDown={(e) => {
                e.preventDefault();
                startLaneResize('cc64', e.clientY, cc64HeightPx);
              }}
              className="h-1.5 w-full cursor-ns-resize bg-transparent transition-colors hover:bg-emerald-500/40"
            />
          )}
        </div>
      )}

      {/* Bottom Status Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800 bg-zinc-950/90 px-3 py-1.5 font-mono text-[11px] text-zinc-400">
        <div className="flex items-center gap-3">
          <span data-testid="note-count">{noteCount} note{noteCount === 1 ? '' : 's'}</span>
          {currentDoc.tracks.length > 1 && (
            <span data-testid="track-count" className="text-zinc-500">
              ({currentDoc.tracks.length} tracks)
            </span>
          )}
          <span data-testid="cc64-count">{controlEventCount} CC64</span>
          <span data-testid="selected-count">{selectedCount} selected</span>
          <span data-testid="score-version">v{snapshot?.version ?? version}</span>
          <span
            data-testid="save-status"
            data-save-status={derivedSaveStatus}
            className={saveStatusClass}
          >
            ● {saveStatusLabel}
          </span>
        </div>
        <div className="flex items-center gap-3">
          <span>A0–C8 (C4 = MIDI 60)</span>
          <span>Ctrl+Wheel: Zoom H • Alt+Wheel: Zoom V</span>
        </div>
      </div>

      {/* Docked Visual Score Diff Panel (below status bar -> zero grid/lane layout shift!) */}
      {diffBaseId && diffCompareId && (
        <ScoreDiffPanel
          revisions={revisions}
          baseRevisionId={diffBaseId}
          compareRevisionId={diffCompareId}
          matchingMode={diffMatchingMode}
          diff={diffResult}
          loading={diffLoading}
          error={diffError}
          focusedChangeId={focusedChangeId}
          overlayStats={overlayStats}
          reserveRightDrawer={historyOpen}
          onChangeBase={(id) => {
            setDiffLimit(DIFF_PAGE_STEP);
            setFocusedChangeId(null);
            setDiffBaseId(id);
          }}
          onChangeCompare={(id) => {
            setDiffLimit(DIFF_PAGE_STEP);
            setFocusedChangeId(null);
            setDiffCompareId(id);
          }}
          onSwap={() => {
            const b = diffBaseId;
            const c = diffCompareId;
            setFocusedChangeId(null);
            setDiffBaseId(c);
            setDiffCompareId(b);
          }}
          onChangeMatchingMode={(mode) => {
            setDiffLimit(DIFF_PAGE_STEP);
            setFocusedChangeId(null);
            setDiffMatchingMode(mode);
          }}
          onLoadMoreChanges={() => setDiffLimit((prev) => Math.min(10_000, prev + DIFF_PAGE_STEP))}
          onFocusChange={handleFocusDiffChange}
          onClose={handleCloseDiff}
        />
      )}

      {/* Non-Blocking Revision History Slide-Over Drawer (ADR-017) */}
      <RevisionHistoryDrawer
        open={historyOpen}
        revisions={revisions}
        totalCount={historyTotal}
        currentRevisionId={currentRevisionIdLive}
        hasMore={historyHasMore}
        loading={historyLoading}
        loadingMore={historyLoadingMore}
        error={historyError}
        readOnly={readOnly}
        activeDiffBaseId={diffBaseId}
        activeDiffCompareId={diffCompareId}
        onRefresh={() => void loadRevisionHistory(false)}
        onLoadMore={() => void loadRevisionHistory(true)}
        onCompare={handleOpenCompare}
        onRequestRestore={(rev) => setRestoreTarget(rev)}
        onClose={() => setHistoryOpen(false)}
      />

      {/* Safe Restore Confirmation Modal */}
      <RestoreRevisionModal
        revision={restoreTarget}
        hasUnsavedEdits={isDirty}
        onClose={() => setRestoreTarget(null)}
        onConfirmRestore={handleConfirmRestore}
        onReloadLatest={onReloadLatest}
      />

      {/* MIDI Import / Export Modals (ADR-016) */}
      <MidiImportModal
        open={importModalOpen}
        workspaceId={currentDoc.workspace_id}
        projectId={currentDoc.project_id}
        scoreId={currentDoc.score_id}
        currentRevisionId={snapshot?.revisionId ?? revisionId}
        hasUnsavedEdits={isDirty}
        onClose={() => setImportModalOpen(false)}
        onConfirmImport={handleConfirmMidiImport}
        onReloadLatest={onReloadLatest}
      />
      <MidiExportModal
        open={exportModalOpen}
        document={currentDoc}
        activeTrackId={activeTrackId}
        onClose={() => setExportModalOpen(false)}
      />
    </div>
  );
}
