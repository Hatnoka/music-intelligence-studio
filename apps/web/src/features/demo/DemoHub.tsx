'use client';

import {
  CheckCircle2,
  FilePlus2,
  History,
  Info,
  Keyboard,
  Music2,
  Play,
  RotateCcw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useEffect, useMemo, useState } from 'react';
import { DEMO_DEFAULT_SCORE_ID } from '../../lib/demo-mode';
import { getDemoPersistenceAdapter, type DemoScoreCardInfo } from './demo-persistence';

export const DEMO_SHORTCUTS: readonly { readonly keys: string; readonly action: string }[] = [
  { keys: 'V / B / E', action: 'Select / Draw / Erase tool' },
  { keys: 'Space', action: 'Play / Pause Web Audio playback' },
  { keys: 'Drag note / edge', action: 'Move or resize notes (snaps to grid)' },
  { keys: 'Ctrl/Cmd + D', action: 'Duplicate selected notes' },
  { keys: 'Delete / Backspace', action: 'Delete selected notes or CC64 events' },
  { keys: 'Ctrl/Cmd + Z / Y', action: 'Undo / Redo edits' },
  { keys: 'Ctrl/Cmd + S', action: 'Save immutable local revision' },
  { keys: 'Click piano keys', action: 'Audition pitches (A0–C8) without editing' },
  { keys: 'F / Ctrl+Wheel', action: 'Fit score to view / Zoom horizontally' },
];

export function DemoHub() {
  const router = useRouter();
  const adapter = useMemo(() => getDemoPersistenceAdapter(), []);
  const [scores, setScores] = useState<DemoScoreCardInfo[]>(() => adapter.listScores());
  const [newTitle, setNewTitle] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [resetMessage, setResetMessage] = useState<string | null>(null);
  const [confirmResetAll, setConfirmResetAll] = useState(false);

  useEffect(() => {
    adapter.hydrate();
    setScores(adapter.listScores());
    return adapter.subscribe(() => {
      setScores(adapter.listScores());
    });
  }, [adapter]);

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    setCreateError(null);
    setResetMessage(null);
    try {
      const created = adapter.createBlankScore(newTitle);
      setNewTitle('');
      router.push(`/demo/${encodeURIComponent(created.id)}`);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Unable to create demo score.');
    }
  };

  const handleResetAll = () => {
    adapter.resetAllScores();
    setConfirmResetAll(false);
    setCreateError(null);
    setResetMessage('All demo scores and revisions have been reset to their original state.');
  };

  return (
    <div className="space-y-8" data-testid="demo-hub">
      {/* Hero */}
      <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6 sm:p-8">
        <div className="flex flex-wrap items-center gap-2">
          <span
            data-testid="public-demo-badge"
            className="inline-flex items-center rounded-full border border-amber-500/50 bg-amber-950/60 px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-amber-300"
          >
            PUBLIC DEMO
          </span>
          <span className="text-xs font-medium text-zinc-400">
            Browser-Only Interactive Sandbox • No Sign-In Required
          </span>
        </div>

        <h1 className="mt-3 text-3xl font-bold tracking-tight text-white">
          Music Intelligence Studio
        </h1>
        <p className="mt-3 max-w-3xl text-sm leading-relaxed text-zinc-300">
          MIS is a piano score editing and transcription platform built around Canonical Music IR
          v1.0.0. Explore the full browser-side Piano Roll editor below — draw and shape notes, edit
          velocity and CC64 sustain pedal expression, audition on the 88-key keyboard, listen with
          Web Audio synthesis, import/export Standard MIDI Files, and compare or restore immutable
          revisions.
        </p>

        <div className="mt-6 flex flex-wrap items-center gap-3">
          <Link
            href={`/demo/${DEMO_DEFAULT_SCORE_ID}`}
            data-testid="open-piano-roll-cta"
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-indigo-500"
          >
            <Play className="h-4 w-4" />
            <span>Open Piano Roll</span>
          </Link>
          <Link
            href="/demo/blank-canvas"
            className="inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2.5 text-sm font-medium text-zinc-200 transition-colors hover:border-zinc-500 hover:text-white"
          >
            <FilePlus2 className="h-4 w-4" />
            <span>Blank Canvas / Import MIDI</span>
          </Link>
          <Link
            href="/credits"
            className="inline-flex items-center gap-2 rounded-lg border border-zinc-800 px-3.5 py-2.5 text-sm font-medium text-zinc-400 transition-colors hover:border-indigo-500/60 hover:text-zinc-200"
          >
            <span>Audio &amp; Credits</span>
          </Link>
        </div>

        {/* Sandbox & Reset Notice */}
        <div
          data-testid="demo-sandbox-notice"
          className="mt-6 flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-950/30 px-4 py-3 text-xs text-amber-100/90"
        >
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <p className="leading-relaxed">
            <strong className="font-semibold text-amber-200">Local Demo Notice:</strong> This is a
            public client-side preview with no backend API, database, user accounts, or server
            storage connected. Your edits, saved revisions, and MIDI imports stay strictly inside
            this browser (nothing is sent to a server) and may be reset or cleared at any time.{' '}
            <strong className="font-semibold text-amber-200">
              AI audio-to-piano transcription is not enabled
            </strong>{' '}
            in this demo.
          </p>
        </div>
      </section>

      {/* Demo Scores */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
              <Music2 className="h-4 w-4 text-indigo-400" />
              <span>Demo Scores</span>
            </h2>
            <p className="text-xs text-zinc-400">
              Pick a built-in score (seeded with real revision history for diff &amp; restore) or
              create a blank local canvas.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {confirmResetAll ? (
              <>
                <span className="text-xs text-amber-300">Reset all local edits?</span>
                <button
                  type="button"
                  data-testid="confirm-reset-all-btn"
                  onClick={handleResetAll}
                  className="rounded-md border border-amber-500/60 bg-amber-950/70 px-2.5 py-1.5 text-xs font-medium text-amber-100 hover:bg-amber-900/60"
                >
                  Confirm Reset
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmResetAll(false)}
                  className="rounded-md border border-zinc-700 px-2.5 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                data-testid="reset-all-demo-btn"
                onClick={() => setConfirmResetAll(true)}
                className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 transition-colors hover:border-amber-500/60 hover:text-amber-200"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>Reset All Demo Data</span>
              </button>
            )}
          </div>
        </div>

        {resetMessage && (
          <div
            data-testid="demo-reset-banner"
            className="rounded-lg border border-emerald-600/40 bg-emerald-950/40 px-4 py-2 text-xs text-emerald-200"
          >
            {resetMessage}
          </div>
        )}

        <div className="grid gap-4 md:grid-cols-2">
          {scores.map((score) => (
            <div
              key={score.id}
              data-testid={`demo-score-card-${score.id}`}
              className="flex flex-col justify-between rounded-xl border border-zinc-800 bg-zinc-900/45 p-5 transition-colors hover:border-indigo-500/60"
            >
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-base font-semibold text-white">{score.title}</h3>
                  <span className="rounded border border-zinc-700 bg-zinc-950 px-2 py-0.5 font-mono text-[10px] uppercase text-zinc-300">
                    {score.difficulty}
                  </span>
                </div>
                <p className="mt-1 text-xs font-medium text-indigo-300/90">{score.subtitle}</p>
                <p className="mt-2 text-xs leading-relaxed text-zinc-400">{score.description}</p>
              </div>

              <div className="mt-4 space-y-3">
                <div className="flex flex-wrap gap-x-3 gap-y-1 border-t border-zinc-800/80 pt-3 font-mono text-[11px] text-zinc-400">
                  <span>{score.keyLabel}</span>
                  <span>{score.tempoBpm} BPM</span>
                  <span>{score.meterLabel}</span>
                  <span>
                    {score.noteCount} note{score.noteCount === 1 ? '' : 's'}
                  </span>
                  <span>
                    {score.trackCount} track{score.trackCount === 1 ? '' : 's'}
                  </span>
                  <span className="inline-flex items-center gap-1 text-indigo-300">
                    <History className="h-3 w-3" />
                    {score.revisionCount} rev{score.revisionCount === 1 ? '' : 's'}
                  </span>
                </div>
                <Link
                  href={`/demo/${encodeURIComponent(score.id)}`}
                  data-testid={`open-score-${score.id}`}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-100 transition-colors hover:bg-indigo-600 hover:text-white"
                >
                  <Play className="h-3.5 w-3.5" />
                  <span>Open in Piano Roll</span>
                </Link>
              </div>
            </div>
          ))}
        </div>

        {/* Create Blank Score */}
        <form
          onSubmit={handleCreate}
          className="flex flex-wrap items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900/35 p-4"
        >
          <input
            type="text"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="Create a new blank local demo score (e.g. Melody Sketch)..."
            maxLength={120}
            aria-label="New blank demo score title"
            className="min-w-[220px] flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:border-indigo-500"
          />
          <button
            type="submit"
            disabled={!newTitle.trim()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/50 bg-indigo-950/60 px-3.5 py-2 text-xs font-medium text-indigo-200 transition-colors hover:bg-indigo-600 hover:text-white disabled:opacity-40"
          >
            <FilePlus2 className="h-3.5 w-3.5" />
            <span>New Local Score</span>
          </button>
          {createError && <p className="w-full text-xs text-red-300">{createError}</p>}
        </form>
      </section>

      {/* Honest Scope: Working vs Not Active */}
      <section className="grid gap-4 md:grid-cols-2">
        <div className="rounded-xl border border-emerald-900/50 bg-emerald-950/15 p-5">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-emerald-300">
            <CheckCircle2 className="h-4 w-4" />
            <span>Working in This Public Demo</span>
          </h2>
          <ul className="mt-3 space-y-1.5 text-xs text-zinc-300">
            <li>• Canvas Piano Roll: draw, select, move, resize, duplicate, and erase notes</li>
            <li>• Snap grid divisions, horizontal/vertical zoom, fit-to-project, multi-track view</li>
            <li>• Full Undo / Redo command history (Ctrl/Cmd+Z, Ctrl/Cmd+Y)</li>
            <li>• Velocity expression lane &amp; Sustain Pedal (CC64) lane with inspector</li>
            <li>• Built-in Web Audio piano synthesizer playback &amp; 88-key keyboard audition</li>
            <li>• Standard MIDI File (.mid/.midi) import &amp; export with fidelity report</li>
            <li>• Immutable local Revision History, Visual Diff overlay, and non-destructive Restore</li>
          </ul>
        </div>

        <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-200">
            <XCircle className="h-4 w-4 text-zinc-400" />
            <span>Not Active in This Public Demo</span>
          </h2>
          <ul className="mt-3 space-y-1.5 text-xs text-zinc-400">
            <li>• AI audio-to-piano transcription (Python AI service is not deployed here)</li>
            <li>• Audio file uploads &amp; FFmpeg preprocessing</li>
            <li>• User accounts, sign-in, registration, MFA, invitations &amp; email delivery</li>
            <li>• Cloud workspaces, PostgreSQL persistence, Redis queues, and S3 object storage</li>
            <li>• Admin console &amp; billing/credit ledger</li>
            <li>• External acoustic piano CDN samples (demo playback uses Web Audio synthesis)</li>
          </ul>
        </div>
      </section>

      {/* Basic Shortcuts Guide */}
      <section className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
            <Keyboard className="h-4 w-4 text-indigo-400" />
            <span>Basic Controls &amp; Shortcuts</span>
          </h2>
          <span className="inline-flex items-center gap-1 text-[11px] text-zinc-500">
            <ShieldCheck className="h-3.5 w-3.5" />
            Zero server requests during editing
          </span>
        </div>
        <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {DEMO_SHORTCUTS.map((item) => (
            <div
              key={item.keys}
              className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800/80 bg-zinc-950/60 px-3 py-2 text-xs"
            >
              <kbd className="shrink-0 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-indigo-200">
                {item.keys}
              </kbd>
              <span className="text-right text-zinc-400">{item.action}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
