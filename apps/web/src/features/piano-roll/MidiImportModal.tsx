'use client';

import {
  DEFAULT_MIDI_LIMITS,
  MidiIoError,
  importMidiToMusicIr,
  validateMidiFileMetadata,
  type MidiFidelityCategory,
  type MidiFidelityReport,
  type MidiImportContext,
  type MidiImportOptions,
  type MidiImportResult,
  type UnclosedNotePolicy,
} from '@mis/midi-io';
import type { MusicIrScoreDocument } from '@mis/music-ir';
import { OptimisticConcurrencyConflictError } from '@mis/piano-roll';
import { AlertTriangle, CheckCircle2, FileUp, Loader2, ShieldAlert, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MidiImportWorkerResponse } from './midi-import.worker';

export interface MidiImportModalProps {
  open: boolean;
  workspaceId: string;
  projectId: string;
  scoreId: string;
  currentRevisionId: string | null;
  hasUnsavedEdits: boolean;
  onClose: () => void;
  onConfirmImport: (document: MusicIrScoreDocument, changeSummary: string) => Promise<void>;
  onReloadLatest?: () => Promise<void>;
}

const CATEGORY_BADGE_STYLES: Record<MidiFidelityCategory, string> = {
  preserved: 'border-emerald-700/60 bg-emerald-950/60 text-emerald-300',
  converted: 'border-sky-700/60 bg-sky-950/60 text-sky-300',
  defaulted: 'border-zinc-700 bg-zinc-900 text-zinc-300',
  dropped: 'border-amber-700/60 bg-amber-950/60 text-amber-300',
  unsupported: 'border-red-700/60 bg-red-950/60 text-red-300',
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const rem = seconds - mins * 60;
  return `${mins}:${rem.toFixed(1).padStart(4, '0')}`;
}

async function parseMidiOffThread(
  bytes: Uint8Array,
  context: MidiImportContext,
  options: MidiImportOptions,
): Promise<MidiImportResult> {
  if (typeof Worker !== 'undefined') {
    try {
      const worker = new Worker(new URL('./midi-import.worker.ts', import.meta.url), {
        type: 'module',
      });
      return await new Promise<MidiImportResult>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          worker.terminate();
          reject(new Error('MIDI parsing timed out in background worker.'));
        }, 30_000);

        worker.onmessage = (event: MessageEvent<MidiImportWorkerResponse>) => {
          window.clearTimeout(timer);
          worker.terminate();
          const payload = event.data;
          if (payload.ok) {
            resolve(payload.result);
          } else {
            reject(new MidiIoError(payload.errorCode as MidiIoError['code'], payload.message));
          }
        };

        worker.onerror = () => {
          window.clearTimeout(timer);
          worker.terminate();
          // Fallback to synchronous parse if bundler/browser blocks module worker execution
          try {
            resolve(importMidiToMusicIr(bytes, context, options));
          } catch (syncErr) {
            reject(syncErr);
          }
        };

        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        worker.postMessage({ id: 1, buffer: copy.buffer, context, options }, [copy.buffer]);
      });
    } catch {
      // Fall back to direct parse below
    }
  }
  return importMidiToMusicIr(bytes, context, options);
}

export function FidelityReportPanel({
  report,
  testId,
}: {
  report: MidiFidelityReport;
  testId: string;
}) {
  return (
    <div data-testid={testId} className="space-y-2 rounded-lg border border-zinc-800 bg-zinc-950/80 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-zinc-200">
          Fidelity Report ({report.lossless ? 'No data modified' : 'Not lossless — review details'})
        </span>
        <div className="flex flex-wrap gap-1.5 font-mono text-[10px]">
          <span className={`rounded border px-1.5 py-0.5 ${CATEGORY_BADGE_STYLES.preserved}`}>
            Preserved: {report.totals.preserved}
          </span>
          <span className={`rounded border px-1.5 py-0.5 ${CATEGORY_BADGE_STYLES.converted}`}>
            Converted: {report.totals.converted}
          </span>
          <span className={`rounded border px-1.5 py-0.5 ${CATEGORY_BADGE_STYLES.defaulted}`}>
            Defaulted: {report.totals.defaulted}
          </span>
          <span className={`rounded border px-1.5 py-0.5 ${CATEGORY_BADGE_STYLES.dropped}`}>
            Dropped: {report.totals.dropped}
          </span>
          <span className={`rounded border px-1.5 py-0.5 ${CATEGORY_BADGE_STYLES.unsupported}`}>
            Unsupported: {report.totals.unsupported}
          </span>
        </div>
      </div>
      {report.entries.length > 0 && (
        <div className="max-h-40 space-y-1 overflow-y-auto pr-1 text-[11px]">
          {report.entries.map((entry, idx) => (
            <div
              key={`${entry.category}-${entry.eventType}-${idx}`}
              className="flex items-start gap-2 rounded border border-zinc-800/70 bg-zinc-900/60 px-2 py-1"
            >
              <span
                className={`mt-0.5 shrink-0 rounded border px-1 py-0.2 font-mono text-[9px] uppercase ${CATEGORY_BADGE_STYLES[entry.category]}`}
              >
                {entry.category}
              </span>
              <span className="shrink-0 font-mono text-zinc-200">
                {entry.eventType} ×{entry.count}
              </span>
              <span className="text-zinc-400">{entry.reason}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function MidiImportModal({
  open,
  workspaceId,
  projectId,
  scoreId,
  currentRevisionId,
  hasUnsavedEdits,
  onClose,
  onConfirmImport,
  onReloadLatest,
}: MidiImportModalProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const rawFileRef = useRef<{ bytes: Uint8Array; name: string; type: string } | null>(null);
  const parseSeqRef = useRef(0);

  const [parsing, setParsing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [unclosedPolicy, setUnclosedPolicy] = useState<UnclosedNotePolicy>('close_at_end_of_track');
  const [result, setResult] = useState<MidiImportResult | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [changeSummary, setChangeSummary] = useState('');

  useEffect(() => {
    if (!open) {
      parseSeqRef.current += 1;
      rawFileRef.current = null;
      setParsing(false);
      setSubmitting(false);
      setResult(null);
      setParseError(null);
      setConflictError(null);
      setSaveError(null);
      setChangeSummary('');
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }, [open]);

  const runParse = useCallback(
    async (
      bytes: Uint8Array,
      fileName: string,
      mimeType: string,
      policy: UnclosedNotePolicy,
    ) => {
      const seq = (parseSeqRef.current += 1);
      setParsing(true);
      setParseError(null);
      setConflictError(null);
      setSaveError(null);
      setResult(null);

      try {
        const parsed = await parseMidiOffThread(
          bytes,
          {
            scoreId,
            workspaceId,
            projectId,
            parentRevisionId: currentRevisionId,
            fileName,
            mimeType,
          },
          {
            unclosedNotePolicy: policy,
            validateDocument: true,
          },
        );
        if (parseSeqRef.current !== seq) return;
        setResult(parsed);
        setChangeSummary(`Imported MIDI: ${parsed.preview.fileName}`.slice(0, 120));
      } catch (err) {
        if (parseSeqRef.current !== seq) return;
        if (err instanceof MidiIoError) {
          setParseError(`[${err.code}] ${err.message}`);
        } else {
          setParseError(err instanceof Error ? err.message : 'Unable to parse MIDI file.');
        }
      } finally {
        if (parseSeqRef.current === seq) {
          setParsing(false);
        }
      }
    },
    [currentRevisionId, projectId, scoreId, workspaceId],
  );

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setParseError(null);
    setConflictError(null);
    setSaveError(null);

    const check = validateMidiFileMetadata({
      name: file.name,
      size: file.size,
      type: file.type,
    });
    if (!check.valid) {
      rawFileRef.current = null;
      setResult(null);
      setParseError(`[${check.errorCode ?? 'INVALID_FILE'}] ${check.errorMessage ?? 'Invalid MIDI file.'}`);
      return;
    }

    try {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      rawFileRef.current = { bytes, name: file.name, type: file.type };
      await runParse(bytes, file.name, file.type, unclosedPolicy);
    } catch (err) {
      setParseError(err instanceof Error ? err.message : 'Failed to read selected file.');
    }
  };

  const handlePolicyChange = (next: UnclosedNotePolicy) => {
    setUnclosedPolicy(next);
    const loaded = rawFileRef.current;
    if (loaded) {
      void runParse(loaded.bytes, loaded.name, loaded.type, next);
    }
  };

  const handleConfirm = async () => {
    if (!result || submitting || parsing) return;
    setSubmitting(true);
    setConflictError(null);
    setSaveError(null);
    try {
      const summary = changeSummary.trim() || `Imported MIDI: ${result.preview.fileName}`;
      await onConfirmImport(result.document, summary.slice(0, 120));
      onClose();
    } catch (err) {
      if (err instanceof OptimisticConcurrencyConflictError) {
        setConflictError(
          `Revision conflict (HTTP 409): this score was modified concurrently (latest v${err.currentVersion ?? 'newer'}). Your existing score remains unchanged. Reload the latest revision before importing.`,
        );
      } else {
        setSaveError(err instanceof Error ? err.message : 'Failed to save imported MIDI revision.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="midi-import-title"
      data-testid="midi-import-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape' && !submitting) onClose();
      }}
    >
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-zinc-800 bg-[#101219] text-zinc-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <FileUp className="h-4 w-4 text-indigo-400" />
            <h2 id="midi-import-title" className="text-sm font-semibold">
              Import Standard MIDI File (.mid / .midi)
            </h2>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close Import MIDI dialog"
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
          <p className="text-zinc-400">
            Selecting a file <strong className="text-zinc-200">only parses and previews it locally</strong>{' '}
            in a background worker. No revision is saved until you click <strong className="text-zinc-200">Confirm Import</strong>.
            Supports SMF Format 0 &amp; 1 (PPQ timing). Format 2 and SMPTE are rejected. Max raw file:{' '}
            {formatBytes(DEFAULT_MIDI_LIMITS.maxFileBytes)}; max Music IR JSON:{' '}
            {formatBytes(DEFAULT_MIDI_LIMITS.maxMusicIrDocumentBytes)}.
          </p>

          {hasUnsavedEdits && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-600/40 bg-amber-950/40 px-3 py-2 text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                You currently have unsaved local edits. Confirming import creates a new immutable revision from the
                MIDI file (prior saved revisions stay intact in history).
              </span>
            </div>
          )}

          {/* File Picker & Policy */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed border-zinc-700 bg-zinc-900/50 p-3">
            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".mid,.midi,audio/midi,audio/x-midi"
                data-testid="midi-import-file-input"
                disabled={submitting}
                onChange={(e) => void handleFileChange(e)}
                className="block w-full max-w-xs cursor-pointer text-xs text-zinc-300 file:mr-3 file:rounded-md file:border-0 file:bg-indigo-600 file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-white hover:file:bg-indigo-500"
              />
            </div>
            <label className="inline-flex items-center gap-1.5 text-[11px] text-zinc-400">
              <span>Unclosed notes:</span>
              <select
                data-testid="midi-import-unclosed-policy"
                value={unclosedPolicy}
                disabled={submitting || parsing}
                onChange={(e) => handlePolicyChange(e.target.value as UnclosedNotePolicy)}
                className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-zinc-100 outline-none"
              >
                <option value="close_at_end_of_track">Close at End of Track</option>
                <option value="drop">Drop unclosed notes</option>
              </select>
            </label>
          </div>

          {parsing && (
            <div className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-4 text-zinc-300">
              <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
              <span>Parsing and validating MIDI structure...</span>
            </div>
          )}

          {parseError && (
            <div
              data-testid="midi-import-error"
              className="flex items-start gap-2 rounded-lg border border-red-600/50 bg-red-950/50 px-3 py-2.5 text-red-200"
            >
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="break-words">{parseError}</span>
            </div>
          )}

          {result && (
            <div data-testid="midi-import-preview" className="space-y-3">
              {/* Summary Grid */}
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <div className="rounded-lg border border-zinc-800 bg-zinc-900/70 p-2.5">
                  <div className="text-[10px] uppercase text-zinc-500">Format / PPQ</div>
                  <div className="mt-0.5 font-mono text-zinc-100">
                    SMF {result.preview.format} • {result.preview.sourcePpq} → {result.preview.targetPpq}
                  </div>
                </div>
                <div className="rounded-lg border border-zinc-800 bg-zinc-900/70 p-2.5">
                  <div className="text-[10px] uppercase text-zinc-500">Notes</div>
                  <div data-testid="midi-preview-note-count" className="mt-0.5 font-mono text-zinc-100">
                    {result.preview.totalNotes}
                  </div>
                </div>
                <div className="rounded-lg border border-zinc-800 bg-zinc-900/70 p-2.5">
                  <div className="text-[10px] uppercase text-zinc-500">Sustain (CC64)</div>
                  <div data-testid="midi-preview-cc64-count" className="mt-0.5 font-mono text-emerald-300">
                    {result.preview.sustainPedalEventCount}
                  </div>
                </div>
                <div className="rounded-lg border border-zinc-800 bg-zinc-900/70 p-2.5">
                  <div className="text-[10px] uppercase text-zinc-500">Duration</div>
                  <div className="mt-0.5 font-mono text-zinc-100">
                    {formatDuration(result.preview.durationSeconds)} ({result.preview.durationTicks}t)
                  </div>
                </div>
              </div>

              {/* Tempo / Meter / Size */}
              <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-[11px] text-zinc-300">
                <span>
                  <strong className="text-zinc-400">Tempo:</strong>{' '}
                  {result.preview.tempoSummary.count === 1
                    ? `${result.preview.tempoSummary.initialBpm} BPM`
                    : `${result.preview.tempoSummary.initialBpm} BPM (${result.preview.tempoSummary.count} changes, ${result.preview.tempoSummary.minBpm}–${result.preview.tempoSummary.maxBpm})`}
                </span>
                <span>
                  <strong className="text-zinc-400">Time Sig:</strong>{' '}
                  {result.preview.timeSignatures.join(', ')}
                </span>
                {result.preview.keySignatures.length > 0 && (
                  <span>
                    <strong className="text-zinc-400">Key:</strong>{' '}
                    {result.preview.keySignatures.join(', ')}
                  </span>
                )}
                <span>
                  <strong className="text-zinc-400">File:</strong> {formatBytes(result.preview.fileBytes)} → Music IR{' '}
                  {formatBytes(result.preview.estimatedMusicIrBytes)}
                </span>
              </div>

              {/* Track Summary */}
              <div className="overflow-x-auto rounded-lg border border-zinc-800">
                <table data-testid="midi-preview-tracks" className="w-full text-left text-[11px]">
                  <thead className="border-b border-zinc-800 bg-zinc-950 text-[10px] uppercase text-zinc-500">
                    <tr>
                      <th className="px-2.5 py-1.5">Track</th>
                      <th className="px-2.5 py-1.5">Ch</th>
                      <th className="px-2.5 py-1.5">Program / Type</th>
                      <th className="px-2.5 py-1.5 text-right">Notes</th>
                      <th className="px-2.5 py-1.5 text-right">CC64</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/70 bg-zinc-900/40">
                    {result.preview.tracks.map((trk) => (
                      <tr key={trk.trackId}>
                        <td className="px-2.5 py-1.5 font-medium text-zinc-200">{trk.name}</td>
                        <td className="px-2.5 py-1.5 font-mono text-zinc-400">{trk.channel + 1}</td>
                        <td className="px-2.5 py-1.5 text-zinc-300">
                          {trk.hasExplicitProgramChange
                            ? `GM ${trk.instrumentProgram} (${trk.instrumentType})`
                            : `Unset → ${trk.instrumentType}`}
                        </td>
                        <td className="px-2.5 py-1.5 text-right font-mono text-zinc-200">{trk.noteCount}</td>
                        <td className="px-2.5 py-1.5 text-right font-mono text-emerald-300">
                          {trk.sustainPedalEventCount}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Fidelity Warning Banner */}
              {result.fidelity.hasDataLossRisk ? (
                <div
                  data-testid="midi-import-fidelity-warning"
                  className="flex items-start gap-2 rounded-lg border border-amber-600/40 bg-amber-950/40 px-3 py-2 text-[11px] text-amber-200"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    This MIDI file contains events that were converted, defaulted, dropped, or are unsupported in
                    Music IR v1.0.0. Review the fidelity report below before confirming, or click Cancel to leave
                    the current score untouched.
                  </span>
                </div>
              ) : (
                <div className="flex items-center gap-2 rounded-lg border border-emerald-700/40 bg-emerald-950/30 px-3 py-1.5 text-[11px] text-emerald-300">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  <span>All parsed MIDI events mapped directly to Music IR v1.0.0 without conversions or drops.</span>
                </div>
              )}

              <FidelityReportPanel report={result.fidelity} testId="midi-import-fidelity-report" />

              {/* Revision Summary */}
              <label className="block space-y-1">
                <span className="text-[11px] text-zinc-400">New revision summary</span>
                <input
                  type="text"
                  data-testid="midi-import-summary-input"
                  maxLength={120}
                  disabled={submitting}
                  value={changeSummary}
                  onChange={(e) => setChangeSummary(e.target.value)}
                  className="w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-100 outline-none focus:border-indigo-500"
                />
              </label>
            </div>
          )}

          {conflictError && (
            <div
              data-testid="midi-import-conflict"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/50 bg-amber-950/60 px-3 py-2 text-amber-200"
            >
              <span>{conflictError}</span>
              {onReloadLatest && (
                <button
                  type="button"
                  data-testid="midi-import-reload-btn"
                  onClick={() => {
                    onClose();
                    void onReloadLatest();
                  }}
                  className="rounded border border-amber-400/60 px-2.5 py-1 text-[11px] font-medium text-amber-100 hover:bg-amber-900/50"
                >
                  Reload Latest Revision
                </button>
              )}
            </div>
          )}

          {saveError && (
            <div
              data-testid="midi-import-save-error"
              className="rounded-lg border border-red-600/50 bg-red-950/50 px-3 py-2 text-red-200"
            >
              {saveError}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-zinc-800 bg-zinc-950/80 px-5 py-3">
          <button
            type="button"
            data-testid="midi-import-cancel-btn"
            disabled={submitting}
            onClick={onClose}
            className="rounded-md border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="midi-import-confirm-btn"
            disabled={!result || parsing || submitting}
            onClick={() => void handleConfirm()}
            className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{submitting ? 'Saving Revision...' : 'Confirm Import'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
