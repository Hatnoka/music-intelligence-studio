'use client';

import type {
  DiffEntry,
  MusicDiffResult,
  NoteMatchingMode,
} from '@mis/music-diff';
import { formatMidiPitch } from '@mis/music-diff';
import type { PersistedRevisionSummary } from '@mis/piano-roll';
import {
  AlertTriangle,
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  GitCompareArrows,
  Loader2,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { MAX_DIFF_OVERLAY_RECTS_PER_FRAME } from './ScoreDiffOverlay';

export type DiffCategoryFilter = 'all' | 'note' | 'control' | 'structure';

export interface ScoreDiffPanelProps {
  revisions: readonly PersistedRevisionSummary[];
  baseRevisionId: string;
  compareRevisionId: string;
  matchingMode: NoteMatchingMode;
  diff: MusicDiffResult | null;
  loading: boolean;
  error: string | null;
  focusedChangeId: string | null;
  overlayStats: { rendered: number; truncated: boolean } | null;
  reserveRightDrawer?: boolean;
  onChangeBase: (revisionId: string) => void;
  onChangeCompare: (revisionId: string) => void;
  onSwap: () => void;
  onChangeMatchingMode: (mode: NoteMatchingMode) => void;
  onLoadMoreChanges: () => void;
  onFocusChange: (entry: DiffEntry) => void;
  onClose: () => void;
}

const KIND_STYLES: Record<DiffEntry['kind'], string> = {
  added: 'border-emerald-700/60 bg-emerald-950/50 text-emerald-300',
  removed: 'border-rose-700/60 bg-rose-950/50 text-rose-300',
  modified: 'border-amber-700/60 bg-amber-950/50 text-amber-300',
};

function matchesFilter(entry: DiffEntry, filter: DiffCategoryFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'note') return entry.category === 'note';
  if (filter === 'control') return entry.category === 'control';
  return (
    entry.category === 'track' ||
    entry.category === 'tempo' ||
    entry.category === 'time_signature' ||
    entry.category === 'key_signature' ||
    entry.category === 'metadata'
  );
}

function revisionOptionLabel(rev: PersistedRevisionSummary): string {
  const src =
    rev.source === 'USER_EDIT' && rev.documentSourceType === 'MIDI_IMPORT'
      ? 'MIDI_IMPORT'
      : rev.source;
  const tag = rev.isCurrent ? ' (current)' : '';
  return `#${rev.revisionNumber}${tag} • ${src} • ${rev.noteCount}n`;
}

export function ScoreDiffPanel({
  revisions,
  baseRevisionId,
  compareRevisionId,
  matchingMode,
  diff,
  loading,
  error,
  focusedChangeId,
  overlayStats,
  reserveRightDrawer = false,
  onChangeBase,
  onChangeCompare,
  onSwap,
  onChangeMatchingMode,
  onLoadMoreChanges,
  onFocusChange,
  onClose,
}: ScoreDiffPanelProps) {
  const [filter, setFilter] = useState<DiffCategoryFilter>('all');

  const visibleChanges = useMemo(() => {
    if (!diff) return [];
    return diff.changes.items.filter((e) => matchesFilter(e, filter));
  }, [diff, filter]);

  const focusedIndex = useMemo(() => {
    if (!focusedChangeId) return -1;
    return visibleChanges.findIndex((e) => e.id === focusedChangeId);
  }, [focusedChangeId, visibleChanges]);

  const focusedEntry = focusedIndex >= 0 ? visibleChanges[focusedIndex] ?? null : null;

  const stepChange = (delta: -1 | 1) => {
    if (visibleChanges.length === 0) return;
    const nextIdx =
      focusedIndex < 0
        ? delta > 0
          ? 0
          : visibleChanges.length - 1
        : (focusedIndex + delta + visibleChanges.length) % visibleChanges.length;
    const target = visibleChanges[nextIdx];
    if (target) onFocusChange(target);
  };

  return (
    <div
      data-testid="score-diff-panel"
      className={`flex flex-col border-t border-indigo-500/40 bg-[#0d1018] text-xs text-zinc-200 ${
        reserveRightDrawer ? 'lg:pr-[420px]' : ''
      }`}
    >
      {/* Top Bar: Selectors, Swap, Legend, Close */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-950/90 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 font-semibold text-indigo-300">
            <GitCompareArrows className="h-3.5 w-3.5" />
            Diff Viewer
          </span>

          <label className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
            <span>Base</span>
            <select
              aria-label="Base revision"
              data-testid="diff-base-select"
              value={baseRevisionId}
              onChange={(e) => onChangeBase(e.target.value)}
              className="max-w-[210px] rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-zinc-100 outline-none focus:border-indigo-500"
            >
              {revisions.map((r) => (
                <option key={r.id} value={r.id} className="bg-zinc-900">
                  {revisionOptionLabel(r)}
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            data-testid="diff-swap-btn"
            title="Swap Base and Compare revisions"
            onClick={onSwap}
            className="rounded border border-zinc-700 bg-zinc-900 p-1 text-zinc-300 hover:bg-zinc-800"
          >
            <ArrowLeftRight className="h-3 w-3" />
          </button>

          <label className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
            <span>Compare</span>
            <select
              aria-label="Compare revision"
              data-testid="diff-compare-select"
              value={compareRevisionId}
              onChange={(e) => onChangeCompare(e.target.value)}
              className="max-w-[210px] rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-zinc-100 outline-none focus:border-indigo-500"
            >
              {revisions.map((r) => (
                <option key={r.id} value={r.id} className="bg-zinc-900">
                  {revisionOptionLabel(r)}
                </option>
              ))}
            </select>
          </label>

          <label className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
            <span>Match</span>
            <select
              aria-label="Note matching mode"
              data-testid="diff-matching-mode-select"
              value={matchingMode}
              onChange={(e) => onChangeMatchingMode(e.target.value as NoteMatchingMode)}
              className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-zinc-100 outline-none"
            >
              <option value="auto">Auto (lineage-aware)</option>
              <option value="id_first">ID-first</option>
              <option value="musical_only">Musical attributes only</option>
            </select>
          </label>
        </div>

        {/* Legend & Close */}
        <div className="flex flex-wrap items-center gap-2.5 text-[10px]">
          <span className="inline-flex items-center gap-1 text-emerald-300">
            <span className="h-2.5 w-3.5 rounded-xs border border-emerald-400 bg-emerald-500/45" />
            Added
          </span>
          <span className="inline-flex items-center gap-1 text-rose-300">
            <span className="h-2.5 w-3.5 rounded-xs border border-dashed border-rose-400 bg-rose-500/30" />
            Removed
          </span>
          <span className="inline-flex items-center gap-1 text-amber-300">
            <span className="h-2.5 w-3.5 rounded-xs border border-amber-400 bg-amber-500/45" />
            Modified
          </span>
          <span className="inline-flex items-center gap-1 text-zinc-400">
            <span className="h-2.5 w-3.5 rounded-xs border border-zinc-600 bg-zinc-700/30" />
            Unchanged (dimmed)
          </span>
          <button
            type="button"
            data-testid="diff-close-btn"
            onClick={onClose}
            className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-200 hover:bg-zinc-800"
          >
            <X className="h-3 w-3" />
            Close Diff
          </button>
        </div>
      </div>

      {loading && (
        <div className="flex items-center gap-2 px-4 py-4 text-zinc-400">
          <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
          <span>Computing diff in background worker...</span>
        </div>
      )}

      {error && (
        <div
          data-testid="diff-error-banner"
          className="border-b border-red-700/40 bg-red-950/40 px-4 py-2 text-red-200"
        >
          {error}
        </div>
      )}

      {!loading && diff && (
        <>
          {/* Summary Stats + Filters + Prev/Next */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/50 px-3 py-1.5 text-[11px]">
            <div data-testid="diff-summary-stats" className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
              <span className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-zinc-200">
                Total: {diff.summary.totalChanges}
              </span>
              <span className={`rounded border px-1.5 py-0.5 ${KIND_STYLES.added}`}>
                +{diff.summary.notesAdded} notes
              </span>
              <span className={`rounded border px-1.5 py-0.5 ${KIND_STYLES.removed}`}>
                -{diff.summary.notesRemoved} notes
              </span>
              <span className={`rounded border px-1.5 py-0.5 ${KIND_STYLES.modified}`}>
                ~{diff.summary.notesModified} notes
              </span>
              <span className="rounded border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 text-zinc-400">
                ={diff.summary.notesUnchanged} unchanged
              </span>
              {diff.summary.cc64Changes > 0 && (
                <span className="rounded border border-emerald-800/60 bg-emerald-950/40 px-1.5 py-0.5 text-emerald-300">
                  CC64: {diff.summary.cc64Changes}
                </span>
              )}
              {(diff.summary.tempoChanges > 0 || diff.summary.timeSignatureChanges > 0 || diff.summary.keySignatureChanges > 0) && (
                <span className="rounded border border-sky-800/60 bg-sky-950/40 px-1.5 py-0.5 text-sky-300">
                  Meta: T{diff.summary.tempoChanges}/TS{diff.summary.timeSignatureChanges}/K{diff.summary.keySignatureChanges}
                </span>
              )}
              {(diff.summary.tracksAdded > 0 || diff.summary.tracksRemoved > 0 || diff.summary.tracksModified > 0) && (
                <span className="rounded border border-violet-800/60 bg-violet-950/40 px-1.5 py-0.5 text-violet-300">
                  Tracks: +{diff.summary.tracksAdded}/-{diff.summary.tracksRemoved}/~{diff.summary.tracksModified}
                </span>
              )}
              <span
                className="text-zinc-500"
                title={`ID: ${diff.matchingDiagnostics.matchedById}, Exact: ${diff.matchingDiagnostics.matchedExactMusical}, Same-onset: ${diff.matchingDiagnostics.matchedSameOnset}, Tolerant: ${diff.matchingDiagnostics.matchedTolerant}, Cross-track: ${diff.matchingDiagnostics.matchedCrossTrack}`}
              >
                {diff.matchingDiagnostics.sameLineageDetected ? 'same-lineage' : 'musical-match'} •{' '}
                {diff.durationMs.toFixed(1)} ms
              </span>
            </div>

            <div className="flex items-center gap-2">
              <div className="flex items-center rounded border border-zinc-800 bg-zinc-950 p-0.5 text-[10px]">
                {(
                  [
                    { id: 'all', label: 'All' },
                    { id: 'note', label: 'Notes' },
                    { id: 'control', label: 'Controls' },
                    { id: 'structure', label: 'Structure' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    data-testid={`diff-filter-${tab.id}`}
                    onClick={() => setFilter(tab.id)}
                    className={`rounded px-2 py-0.5 ${
                      filter === tab.id ? 'bg-indigo-600 text-white' : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  data-testid="diff-prev-btn"
                  disabled={visibleChanges.length === 0}
                  onClick={() => stepChange(-1)}
                  title="Previous change"
                  className="rounded border border-zinc-700 bg-zinc-900 p-0.5 text-zinc-300 hover:bg-zinc-800 disabled:opacity-35"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <span className="min-w-[46px] text-center font-mono text-[10px] text-zinc-400">
                  {visibleChanges.length === 0 ? '0/0' : `${focusedIndex + 1}/${visibleChanges.length}`}
                </span>
                <button
                  type="button"
                  data-testid="diff-next-btn"
                  disabled={visibleChanges.length === 0}
                  onClick={() => stepChange(1)}
                  title="Next change"
                  className="rounded border border-zinc-700 bg-zinc-900 p-0.5 text-zinc-300 hover:bg-zinc-800 disabled:opacity-35"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          {(diff.unsupported.length > 0 || overlayStats?.truncated || diff.matchingDiagnostics.lowConfidenceMatches > 0) && (
            <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800 bg-amber-950/25 px-3 py-1 text-[10px] text-amber-200">
              {diff.unsupported.map((u, idx) => (
                <span key={`${u.code}-${idx}`} className="inline-flex items-center gap-1">
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                  {u.message}
                </span>
              ))}
              {diff.matchingDiagnostics.lowConfidenceMatches > 0 && (
                <span>
                  {diff.matchingDiagnostics.lowConfidenceMatches} low-confidence tolerant match(es) (&lt; 0.75).
                </span>
              )}
              {overlayStats?.truncated && (
                <span>
                  Overlay capped at {MAX_DIFF_OVERLAY_RECTS_PER_FRAME} notes/frame — zoom in to inspect all changes.
                </span>
              )}
            </div>
          )}

          {/* Change List */}
          <div data-testid="diff-changes-list" className="max-h-44 overflow-y-auto divide-y divide-zinc-800/60">
            {visibleChanges.length === 0 ? (
              <div className="px-4 py-3 text-center text-[11px] text-zinc-500">
                {diff.summary.hasChanges
                  ? 'No changes in this filter category.'
                  : 'Both revisions are musically identical.'}
              </div>
            ) : (
              visibleChanges.map((entry) => {
                const isFocused = entry.id === focusedChangeId;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    data-testid={`diff-change-${entry.id}`}
                    onClick={() => onFocusChange(entry)}
                    className={`flex w-full items-center justify-between gap-2 px-3 py-1 text-left text-[11px] transition-colors ${
                      isFocused ? 'bg-indigo-950/60 text-white' : 'hover:bg-zinc-900/80 text-zinc-300'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`shrink-0 rounded border px-1 font-mono text-[9px] uppercase ${KIND_STYLES[entry.kind]}`}
                      >
                        {entry.kind === 'added' ? '+' : entry.kind === 'removed' ? '−' : '~'}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-zinc-500">
                        @{entry.tick}
                      </span>
                      <span className="truncate">{entry.summary}</span>
                    </div>
                    <span className="shrink-0 font-mono text-[10px] text-zinc-500">
                      {entry.category}
                      {entry.kind === 'modified' && entry.category === 'note'
                        ? ` • ${Math.round(entry.matchConfidence * 100)}%`
                        : ''}
                    </span>
                  </button>
                );
              })
            )}
            {diff.changes.hasMore && (
              <div className="px-3 py-1.5 text-center">
                <button
                  type="button"
                  data-testid="diff-load-more-btn"
                  onClick={onLoadMoreChanges}
                  className="rounded border border-zinc-700 bg-zinc-900 px-3 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-800"
                >
                  Load more changes ({diff.changes.items.length} of {diff.changes.totalCount})
                </button>
              </div>
            )}
          </div>

          {/* Selected Change Detail Strip */}
          {focusedEntry && focusedEntry.kind === 'modified' && focusedEntry.category === 'note' && (
            <div
              data-testid="diff-focused-detail"
              className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-[10px] text-zinc-300"
            >
              <span>
                <strong className="text-zinc-500">Match:</strong> {focusedEntry.matchMethod} (
                {focusedEntry.matchConfidence.toFixed(2)})
              </span>
              <span>
                <strong className="text-zinc-500">Pitch:</strong>{' '}
                {formatMidiPitch(focusedEntry.baseNote.pitchMidi)} →{' '}
                {formatMidiPitch(focusedEntry.compareNote.pitchMidi)}
              </span>
              <span>
                <strong className="text-zinc-500">Onset:</strong> {focusedEntry.baseNote.onsetTicks} →{' '}
                {focusedEntry.compareNote.onsetTicks}
              </span>
              <span>
                <strong className="text-zinc-500">Dur:</strong> {focusedEntry.baseNote.durationTicks} →{' '}
                {focusedEntry.compareNote.durationTicks}
              </span>
              <span>
                <strong className="text-zinc-500">Vel:</strong> {focusedEntry.baseNote.velocity ?? 'null'} →{' '}
                {focusedEntry.compareNote.velocity ?? 'null'}
              </span>
              <span>
                <strong className="text-zinc-500">Rel:</strong>{' '}
                {focusedEntry.baseNote.releaseVelocity ?? 'null'} →{' '}
                {focusedEntry.compareNote.releaseVelocity ?? 'null'}
              </span>
            </div>
          )}
        </>
      )}
    </div>
  );
}
