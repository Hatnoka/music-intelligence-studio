'use client';

import {
  OptimisticConcurrencyConflictError,
  type PersistedRevisionSummary,
} from '@mis/piano-roll';
import { AlertTriangle, History, Loader2, RotateCcw, X } from 'lucide-react';
import { useEffect, useState } from 'react';

export interface RestoreRevisionModalProps {
  revision: PersistedRevisionSummary | null;
  hasUnsavedEdits: boolean;
  onClose: () => void;
  onConfirmRestore: (targetRevisionId: string, changeSummary: string) => Promise<void>;
  onReloadLatest?: () => Promise<void>;
}

function formatSourceLabel(rev: PersistedRevisionSummary): string {
  if (rev.source === 'USER_EDIT' && rev.documentSourceType === 'MIDI_IMPORT') {
    return 'MIDI_IMPORT (DB: USER_EDIT)';
  }
  return rev.source;
}

export function RestoreRevisionModal({
  revision,
  hasUnsavedEdits,
  onClose,
  onConfirmRestore,
  onReloadLatest,
}: RestoreRevisionModalProps) {
  const [summary, setSummary] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (revision) {
      setSummary(`Restored from revision #${revision.revisionNumber}`);
      setSubmitting(false);
      setConflictMsg(null);
      setErrorMsg(null);
    }
  }, [revision]);

  if (!revision) return null;

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    setConflictMsg(null);
    setErrorMsg(null);
    try {
      await onConfirmRestore(
        revision.id,
        summary.trim() || `Restored from revision #${revision.revisionNumber}`,
      );
      onClose();
    } catch (err) {
      if (err instanceof OptimisticConcurrencyConflictError) {
        setConflictMsg(
          `Revision conflict (HTTP 409): another edit moved this score to version ${err.currentVersion ?? 'newer'}. Your current state is unchanged — reload the latest revision and retry.`,
        );
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to restore revision.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="restore-revision-title"
      data-testid="restore-revision-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape' && !submitting) onClose();
      }}
    >
      <div className="w-full max-w-md overflow-hidden rounded-xl border border-zinc-800 bg-[#101219] text-zinc-100 shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <RotateCcw className="h-4 w-4 text-violet-400" />
            <h2 id="restore-revision-title" className="text-sm font-semibold">
              Restore Revision #{revision.revisionNumber}
            </h2>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close Restore dialog"
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3.5 px-5 py-4 text-xs">
          <p className="text-zinc-300">
            Restoring creates a <strong className="text-white">new immutable revision</strong> copied from{' '}
            <strong className="text-violet-300">revision #{revision.revisionNumber}</strong>. Existing
            revisions are <strong className="text-white">never</strong> overwritten or deleted.
          </p>

          <div className="space-y-1.5 rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1 font-mono font-semibold text-zinc-100">
                <History className="h-3.5 w-3.5 text-zinc-400" />
                Revision #{revision.revisionNumber}
              </span>
              <span className="font-mono text-zinc-500" title={revision.id}>
                {revision.id.slice(0, 8)}
              </span>
            </div>
            <div className="text-zinc-400">
              <strong className="text-zinc-300">Created:</strong>{' '}
              {new Date(revision.createdAt).toLocaleString()}
            </div>
            <div className="text-zinc-400">
              <strong className="text-zinc-300">Author:</strong>{' '}
              {revision.authorDisplayName ?? (revision.authorUserId ? revision.authorUserId.slice(0, 8) : 'Unknown')}
            </div>
            <div className="text-zinc-400">
              <strong className="text-zinc-300">Source:</strong> {formatSourceLabel(revision)}
            </div>
            <div className="text-zinc-400">
              <strong className="text-zinc-300">Content:</strong> {revision.noteCount} note
              {revision.noteCount === 1 ? '' : 's'}
              {revision.trackCount !== undefined
                ? ` • ${revision.trackCount} track${revision.trackCount === 1 ? '' : 's'}`
                : ''}
            </div>
            {revision.changeSummary && (
              <div className="rounded border border-zinc-800/80 bg-zinc-950/60 px-2 py-1 text-zinc-300">
                {revision.changeSummary}
              </div>
            )}
          </div>

          {hasUnsavedEdits && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-600/40 bg-amber-950/40 px-3 py-2 text-[11px] text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                You have unsaved local edits in the editor. Restoring will replace your active canvas with the
                newly created revision.
              </span>
            </div>
          )}

          <label className="block space-y-1">
            <span className="text-[11px] text-zinc-400">Revision description</span>
            <input
              type="text"
              data-testid="restore-summary-input"
              maxLength={200}
              disabled={submitting}
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              className="w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-100 outline-none focus:border-violet-500"
            />
          </label>

          {conflictMsg && (
            <div
              data-testid="restore-conflict-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/50 bg-amber-950/60 px-3 py-2 text-amber-200"
            >
              <span>{conflictMsg}</span>
              {onReloadLatest && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    void onReloadLatest();
                  }}
                  className="rounded border border-amber-400/60 px-2.5 py-1 text-[11px] font-medium text-amber-100 hover:bg-amber-900/50"
                >
                  Reload Latest
                </button>
              )}
            </div>
          )}

          {errorMsg && (
            <div
              data-testid="restore-error-banner"
              className="rounded-lg border border-red-600/50 bg-red-950/50 px-3 py-2 text-red-200"
            >
              {errorMsg}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-zinc-800 bg-zinc-950/80 px-5 py-3">
          <button
            type="button"
            data-testid="restore-cancel-btn"
            disabled={submitting}
            onClick={onClose}
            className="rounded-md border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="restore-confirm-btn"
            disabled={submitting}
            onClick={() => void handleConfirm()}
            className="inline-flex items-center gap-1.5 rounded-md bg-violet-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-violet-500 disabled:opacity-40"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{submitting ? 'Restoring...' : 'Confirm Restore'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
