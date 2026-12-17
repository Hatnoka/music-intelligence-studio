'use client';

import type { PersistedRevisionSummary } from '@mis/piano-roll';
import {
  GitCompareArrows,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  X,
} from 'lucide-react';

export interface RevisionHistoryDrawerProps {
  open: boolean;
  revisions: readonly PersistedRevisionSummary[];
  totalCount: number;
  currentRevisionId: string | null;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  readOnly: boolean;
  activeDiffBaseId: string | null;
  activeDiffCompareId: string | null;
  onRefresh: () => void;
  onLoadMore: () => void;
  onCompare: (baseRevisionId: string, compareRevisionId: string) => void;
  onRequestRestore: (revision: PersistedRevisionSummary) => void;
  onClose: () => void;
}

function getSourceBadge(rev: PersistedRevisionSummary): {
  readonly label: string;
  readonly className: string;
  readonly title: string;
} {
  if (rev.source === 'RESTORE') {
    return {
      label: 'RESTORE',
      className: 'border-violet-700/60 bg-violet-950/60 text-violet-300',
      title: 'Created by restoring a previous immutable revision',
    };
  }
  if (rev.source === 'AI_TRANSCRIPTION') {
    return {
      label: 'AI_TRANSCRIPTION',
      className: 'border-cyan-700/60 bg-cyan-950/60 text-cyan-300',
      title: 'Generated from an AI transcription job',
    };
  }
  if (rev.source === 'AI_ASSISTANT') {
    return {
      label: 'AI_ASSISTANT',
      className: 'border-purple-700/60 bg-purple-950/60 text-purple-300',
      title: 'Created by AI assistant operation',
    };
  }
  if (rev.source === 'USER_EDIT' && rev.documentSourceType === 'MIDI_IMPORT') {
    return {
      label: 'MIDI_IMPORT',
      className: 'border-sky-700/60 bg-sky-950/60 text-sky-300',
      title: 'DB source: USER_EDIT • document source_provenance.source_type: MIDI_IMPORT',
    };
  }
  return {
    label: rev.source,
    className: 'border-zinc-700 bg-zinc-900 text-zinc-300',
    title: rev.documentSourceType
      ? `DB source: ${rev.source} • document provenance: ${rev.documentSourceType}`
      : `DB source: ${rev.source}`,
  };
}

function formatTempo(bpm: number | null | undefined): string {
  if (bpm === null || bpm === undefined || !Number.isFinite(bpm)) return '—';
  return Number.isInteger(bpm) ? `${bpm} BPM` : `${bpm.toFixed(1)} BPM`;
}

export function RevisionHistoryDrawer({
  open,
  revisions,
  totalCount,
  currentRevisionId,
  hasMore,
  loading,
  loadingMore,
  error,
  readOnly,
  activeDiffBaseId,
  activeDiffCompareId,
  onRefresh,
  onLoadMore,
  onCompare,
  onRequestRestore,
  onClose,
}: RevisionHistoryDrawerProps) {
  if (!open) return null;

  return (
    <aside
      aria-label="Revision History"
      data-testid="revision-history-drawer"
      className="fixed bottom-0 right-0 top-0 z-40 flex w-full max-w-[420px] flex-col border-l border-zinc-800 bg-[#0f1118] text-zinc-100 shadow-2xl"
    >
      {/* Header */}
      <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-950 px-4 py-3">
        <div className="flex items-center gap-2">
          <History className="h-4 w-4 text-indigo-400" />
          <h2 className="text-sm font-semibold">
            Revision History{' '}
            <span data-testid="revision-total-count" className="font-mono text-xs text-zinc-400">
              ({totalCount})
            </span>
          </h2>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title="Refresh revision history"
            disabled={loading}
            onClick={onRefresh}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            data-testid="revision-history-close-btn"
            aria-label="Close Revision History"
            onClick={onClose}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Info Notice */}
      <div className="border-b border-zinc-800/80 bg-zinc-900/40 px-4 py-1.5 text-[10px] text-zinc-400">
        Newest first • Immutable snapshots loaded only when comparing or restoring.
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-3">
        {loading && revisions.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-12 text-xs text-zinc-400">
            <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
            <span>Loading revision metadata...</span>
          </div>
        ) : error ? (
          <div
            data-testid="revision-history-error"
            className="space-y-2 rounded-lg border border-red-700/50 bg-red-950/40 p-3 text-xs text-red-200"
          >
            <p>{error}</p>
            <button
              type="button"
              onClick={onRefresh}
              className="rounded border border-red-500/50 px-2.5 py-1 text-[11px] hover:bg-red-900/40"
            >
              Retry
            </button>
          </div>
        ) : revisions.length === 0 ? (
          <div className="py-12 text-center text-xs text-zinc-500">
            No revisions found for this score.
          </div>
        ) : (
          <ol className="space-y-2.5">
            {revisions.map((rev) => {
              const isCurrent = rev.id === currentRevisionId || Boolean(rev.isCurrent);
              const badge = getSourceBadge(rev);
              const isDiffBase = rev.id === activeDiffBaseId;
              const isDiffCompare = rev.id === activeDiffCompareId;
              const compareTargetId =
                currentRevisionId && currentRevisionId !== rev.id
                  ? currentRevisionId
                  : rev.parentRevisionId;

              return (
                <li
                  key={rev.id}
                  data-testid={`revision-item-${rev.revisionNumber}`}
                  data-revision-id={rev.id}
                  data-is-current={isCurrent ? 'true' : 'false'}
                  className={`rounded-lg border p-3 text-xs transition-colors ${
                    isCurrent
                      ? 'border-emerald-600/60 bg-emerald-950/20'
                      : 'border-zinc-800 bg-zinc-900/50 hover:border-zinc-700'
                  }`}
                >
                  {/* Top row */}
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono font-semibold text-zinc-100">
                        #{rev.revisionNumber}
                      </span>
                      {isCurrent && (
                        <span className="rounded border border-emerald-600/60 bg-emerald-950/80 px-1.5 py-0.2 text-[9px] font-semibold uppercase text-emerald-300">
                          Current
                        </span>
                      )}
                      <span
                        title={badge.title}
                        data-testid={`revision-source-${rev.revisionNumber}`}
                        className={`rounded border px-1.5 py-0.2 font-mono text-[9px] uppercase ${badge.className}`}
                      >
                        {badge.label}
                      </span>
                      {rev.source === 'RESTORE' && rev.restoredFromRevisionNumber != null && (
                        <span className="font-mono text-[10px] text-violet-300">
                          from #{rev.restoredFromRevisionNumber}
                        </span>
                      )}
                    </div>
                    <span className="font-mono text-[10px] text-zinc-500" title={rev.id}>
                      {rev.id.slice(0, 8)}
                    </span>
                  </div>

                  {/* Author & Time */}
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-1 text-[10px] text-zinc-400">
                    <span>
                      {rev.authorDisplayName ??
                        (rev.authorUserId ? `User ${rev.authorUserId.slice(0, 8)}` : 'System / Unknown')}
                    </span>
                    <time dateTime={rev.createdAt} title={rev.createdAt}>
                      {new Date(rev.createdAt).toLocaleString()}
                    </time>
                  </div>

                  {/* Description */}
                  {rev.changeSummary && (
                    <p
                      data-testid={`revision-summary-${rev.revisionNumber}`}
                      className="mt-1.5 break-words rounded border border-zinc-800/70 bg-zinc-950/60 px-2 py-1 text-[11px] text-zinc-200"
                    >
                      {rev.changeSummary}
                    </p>
                  )}

                  {/* Musical Metadata */}
                  <div className="mt-2 flex flex-wrap gap-x-2.5 gap-y-0.5 font-mono text-[10px] text-zinc-400">
                    <span>
                      {rev.noteCount} note{rev.noteCount === 1 ? '' : 's'}
                    </span>
                    <span>
                      {rev.trackCount ?? '—'} track{rev.trackCount === 1 ? '' : 's'}
                    </span>
                    <span>{formatTempo(rev.initialTempoBpm)}</span>
                    <span>
                      {rev.initialTimeSignature
                        ? `${rev.initialTimeSignature.numerator}/${rev.initialTimeSignature.denominator}`
                        : '—'}
                    </span>
                    <span>
                      {rev.parentRevisionNumber != null
                        ? `parent #${rev.parentRevisionNumber}`
                        : rev.parentRevisionId
                          ? `parent ${rev.parentRevisionId.slice(0, 8)}`
                          : 'initial'}
                    </span>
                  </div>

                  {/* Active diff indicator */}
                  {(isDiffBase || isDiffCompare) && (
                    <div className="mt-1.5 flex gap-1.5 font-mono text-[9px] uppercase">
                      {isDiffBase && (
                        <span className="rounded bg-indigo-900/70 px-1.5 py-0.5 text-indigo-200">
                          Diff Base
                        </span>
                      )}
                      {isDiffCompare && (
                        <span className="rounded bg-indigo-600/80 px-1.5 py-0.5 text-white">
                          Diff Compare
                        </span>
                      )}
                    </div>
                  )}

                  {/* Actions */}
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {compareTargetId && (
                      <button
                        type="button"
                        data-testid={`compare-rev-${rev.revisionNumber}`}
                        onClick={() =>
                          isCurrent && rev.parentRevisionId
                            ? onCompare(rev.parentRevisionId, rev.id)
                            : onCompare(rev.id, compareTargetId)
                        }
                        className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[10px] font-medium text-zinc-200 hover:border-indigo-500/60 hover:bg-zinc-800"
                      >
                        <GitCompareArrows className="h-3 w-3 text-indigo-400" />
                        <span>{isCurrent ? 'Compare vs Parent' : 'Compare vs Current'}</span>
                      </button>
                    )}
                    {!isCurrent && !readOnly && (
                      <button
                        type="button"
                        data-testid={`restore-rev-${rev.revisionNumber}`}
                        onClick={() => onRequestRestore(rev)}
                        className="inline-flex items-center gap-1 rounded border border-violet-700/60 bg-violet-950/40 px-2 py-0.5 text-[10px] font-medium text-violet-200 hover:bg-violet-900/50"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>Restore</span>
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        )}

        {hasMore && (
          <div className="mt-3 text-center">
            <button
              type="button"
              data-testid="revision-load-more-btn"
              disabled={loadingMore}
              onClick={onLoadMore}
              className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
            >
              {loadingMore && <Loader2 className="h-3 w-3 animate-spin" />}
              <span>{loadingMore ? 'Loading...' : 'Load older revisions'}</span>
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
