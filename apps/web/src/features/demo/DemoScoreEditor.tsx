'use client';

import type { LoadedScoreEnvelope } from '@mis/piano-roll';
import { ArrowLeft, Info, Keyboard, RotateCcw } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { PianoRollWorkspace } from '../piano-roll/PianoRollWorkspace';
import { DEMO_SHORTCUTS } from './DemoHub';
import {
  getDemoPersistenceAdapter,
  type DemoScoreCardInfo,
} from './demo-persistence';
import { DEMO_WORKSPACE_ID } from './demo-seed';

export function DemoScoreEditor({ scoreId }: { scoreId: string }) {
  const router = useRouter();
  const adapter = useMemo(() => getDemoPersistenceAdapter(), []);

  const [scores, setScores] = useState<DemoScoreCardInfo[]>(() => adapter.listScores());
  const [envelope, setEnvelope] = useState<LoadedScoreEnvelope | null>(null);
  const [headerOverride, setHeaderOverride] = useState<{
    revisionNumber: number;
    sourceType: string | null;
    title: string | null;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [resetNonce, setResetNonce] = useState(0);
  const [confirmReset, setConfirmReset] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);

  const loadScore = useCallback(async () => {
    setLoading(true);
    setError(null);
    setConfirmReset(false);
    try {
      const loaded = await adapter.loadScore(DEMO_WORKSPACE_ID, scoreId);
      setEnvelope(loaded);
      setHeaderOverride(null);
      setStorageWarning(adapter.getStorageWarning());
    } catch (err) {
      setEnvelope(null);
      setError(err instanceof Error ? err.message : 'Unable to load demo score.');
    } finally {
      setLoading(false);
    }
  }, [adapter, scoreId]);

  useEffect(() => {
    adapter.hydrate();
    void loadScore();
    setScores(adapter.listScores());
    return adapter.subscribe(() => {
      setScores(adapter.listScores());
      setStorageWarning(adapter.getStorageWarning());
    });
  }, [adapter, loadScore]);

  const handleResetScore = () => {
    adapter.resetScore(scoreId);
    setConfirmReset(false);
    setResetNonce((n) => n + 1);
    void loadScore();
  };

  const activeTitle = headerOverride?.title ?? envelope?.title ?? 'Piano Roll Demo';
  const activeRevisionNumber =
    headerOverride?.revisionNumber ??
    envelope?.currentRevision?.revisionNumber ??
    envelope?.version ??
    1;
  const activeSourceType = headerOverride
    ? headerOverride.sourceType
    : envelope?.document.source_provenance?.source_type ?? null;

  return (
    <div className="space-y-3" data-testid="demo-score-editor">
      {/* Compact Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/demo"
              className="inline-flex items-center gap-1 text-xs text-indigo-400 hover:underline"
            >
              <ArrowLeft className="h-3 w-3" />
              <span>Demo Scores</span>
            </Link>
            <span
              data-testid="public-demo-badge"
              className="rounded-full border border-amber-500/50 bg-amber-950/60 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-300"
            >
              PUBLIC DEMO
            </span>
          </div>
          <h1 className="text-xl font-semibold tracking-tight text-white">{activeTitle}</h1>
          {envelope && (
            <p className="text-xs text-zinc-400" data-testid="score-header-meta">
              Canonical Music IR v{envelope.document.schema_version} • Revision #
              {activeRevisionNumber}
              {activeSourceType ? ` • Source: ${activeSourceType}` : ''} • Local browser sandbox
            </p>
          )}
        </div>

        {/* Right Controls: Score Switcher, Shortcuts, Reset */}
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-400">
            <span>Score</span>
            <select
              aria-label="Switch demo score"
              data-testid="demo-score-switcher"
              value={scoreId}
              onChange={(e) => router.push(`/demo/${encodeURIComponent(e.target.value)}`)}
              className="max-w-[200px] bg-transparent text-zinc-100 outline-none"
            >
              {scores.map((s) => (
                <option key={s.id} value={s.id} className="bg-zinc-900 text-zinc-100">
                  {s.title}
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            data-testid="toggle-shortcuts-btn"
            onClick={() => setShowShortcuts((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
              showShortcuts
                ? 'border-indigo-500/70 bg-indigo-950/60 text-indigo-200'
                : 'border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800'
            }`}
          >
            <Keyboard className="h-3.5 w-3.5" />
            <span>Shortcuts</span>
          </button>

          {envelope &&
            (confirmReset ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  data-testid="confirm-reset-score-btn"
                  onClick={handleResetScore}
                  className="rounded-md border border-amber-500/60 bg-amber-950/70 px-2.5 py-1.5 text-xs font-medium text-amber-100 hover:bg-amber-900/60"
                >
                  Confirm Reset
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmReset(false)}
                  className="rounded-md border border-zinc-700 px-2 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-testid="reset-score-btn"
                onClick={() => setConfirmReset(true)}
                className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-300 hover:border-amber-500/60 hover:text-amber-200"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>Reset Score</span>
              </button>
            ))}
        </div>
      </div>

      {/* Concise Disclaimer Strip */}
      <div className="flex items-center gap-2 rounded-lg border border-amber-500/25 bg-amber-950/20 px-3 py-1.5 text-[11px] text-amber-200/90">
        <Info className="h-3.5 w-3.5 shrink-0 text-amber-400" />
        <span>
          Browser-only demo: revisions save locally in this browser (no server/API) and may be
          reset. Playback uses Web Audio synthesis; AI transcription is disabled.
        </span>
      </div>

      {storageWarning && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-950/40 px-3 py-1.5 text-xs text-amber-200">
          {storageWarning}
        </div>
      )}

      {showShortcuts && (
        <div
          data-testid="demo-shortcuts-panel"
          className="grid gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 text-[11px] sm:grid-cols-3"
        >
          {DEMO_SHORTCUTS.map((item) => (
            <div key={item.keys} className="flex items-center justify-between gap-2">
              <kbd className="rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] text-indigo-200">
                {item.keys}
              </kbd>
              <span className="text-right text-zinc-400">{item.action}</span>
            </div>
          ))}
        </div>
      )}

      {/* Editor Body */}
      {loading ? (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-12 text-center text-sm text-zinc-400">
          Loading demo score...
        </div>
      ) : error || !envelope ? (
        <div
          data-testid="demo-score-not-found"
          className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/50 p-8 text-center text-sm text-zinc-300"
        >
          <p>{error ?? 'Demo score not found.'}</p>
          <Link
            href="/demo"
            className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-500"
          >
            Back to Demo Scores
          </Link>
        </div>
      ) : (
        <PianoRollWorkspace
          key={`${envelope.scoreId}:${envelope.currentRevisionId}:${resetNonce}`}
          initialDocument={envelope.document}
          revisionId={envelope.currentRevisionId}
          version={envelope.version}
          readOnly={false}
          persistence={adapter}
          onReloadLatest={loadScore}
          onSaved={(info) => {
            setStorageWarning(adapter.getStorageWarning());
            setHeaderOverride((prev) => ({
              revisionNumber: info.revisionNumber,
              sourceType:
                info.sourceType !== undefined
                  ? info.sourceType
                  : (prev?.sourceType ?? envelope.document.source_provenance?.source_type ?? null),
              title: info.title ?? prev?.title ?? envelope.title,
            }));
          }}
        />
      )}
    </div>
  );
}
