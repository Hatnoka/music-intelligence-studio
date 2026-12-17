'use client';

import {
  DEFAULT_EXPORT_NULL_VELOCITY,
  SUPPORTED_EXPORT_PPQ_PRESETS,
  exportMusicIrToMidi,
  type MidiExportResult,
  type SmfFormat,
} from '@mis/midi-io';
import type { MusicIrScoreDocument } from '@mis/music-ir';
import { CheckCircle2, Download, Info, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { FidelityReportPanel } from './MidiImportModal';

export interface MidiExportModalProps {
  open: boolean;
  document: MusicIrScoreDocument;
  activeTrackId: string | null;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function MidiExportModal({ open, document: scoreDoc, activeTrackId, onClose }: MidiExportModalProps) {
  const [scope, setScope] = useState<'all' | 'selected'>('all');
  const [selectedTrackIds, setSelectedTrackIds] = useState<string[]>([]);
  const [format, setFormat] = useState<SmfFormat>(1);
  const [targetPpq, setTargetPpq] = useState<number>(480);
  const [preserveTrackAndChannel, setPreserveTrackAndChannel] = useState(true);
  const [includeTempoMap, setIncludeTempoMap] = useState(true);
  const [includeControlEvents, setIncludeControlEvents] = useState(true);
  const [result, setResult] = useState<MidiExportResult | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setScope('all');
      const fallbackId = activeTrackId ?? scoreDoc.tracks[0]?.track_id ?? null;
      setSelectedTrackIds(fallbackId ? [fallbackId] : []);
      setFormat(1);
      setTargetPpq(SUPPORTED_EXPORT_PPQ_PRESETS.includes(scoreDoc.ppq) ? scoreDoc.ppq : 480);
      setPreserveTrackAndChannel(true);
      setIncludeTempoMap(true);
      setIncludeControlEvents(true);
      setResult(null);
      setExportError(null);
    }
  }, [open, activeTrackId, scoreDoc.ppq, scoreDoc.tracks]);

  const nullVelocityCount = useMemo(() => {
    let count = 0;
    const activeSet = scope === 'selected' ? new Set(selectedTrackIds) : null;
    for (const trk of scoreDoc.tracks) {
      if (activeSet && !activeSet.has(trk.track_id)) continue;
      for (const n of trk.notes) {
        if (n.velocity === null) count += 1;
      }
    }
    return count;
  }, [scope, scoreDoc.tracks, selectedTrackIds]);

  const toggleTrack = (trackId: string) => {
    setSelectedTrackIds((prev) =>
      prev.includes(trackId) ? prev.filter((id) => id !== trackId) : [...prev, trackId],
    );
  };

  const handleExport = () => {
    setExportError(null);
    setResult(null);
    try {
      const exported = exportMusicIrToMidi(scoreDoc, {
        format,
        targetPpq,
        trackIds: scope === 'selected' ? selectedTrackIds : undefined,
        preserveTrackAndChannel,
        includeTempoMap,
        includeControlEvents,
        nullVelocityFallback: DEFAULT_EXPORT_NULL_VELOCITY,
      });

      const blob = new Blob([new Uint8Array(exported.bytes)], { type: 'audio/midi' });
      const url = URL.createObjectURL(blob);
      const anchor = window.document.createElement('a');
      anchor.href = url;
      anchor.download = exported.fileName;
      window.document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);

      setResult(exported);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Failed to export MIDI file.');
    }
  };

  if (!open) return null;

  const canExport = scope === 'all' || selectedTrackIds.length > 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="midi-export-title"
      data-testid="midi-export-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') onClose();
      }}
    >
      <div className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-zinc-800 bg-[#101219] text-zinc-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Download className="h-4 w-4 text-emerald-400" />
            <h2 id="midi-export-title" className="text-sm font-semibold">
              Export Standard MIDI File (.mid)
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Export MIDI dialog"
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
          <p className="text-zinc-400">
            Generated <strong className="text-zinc-200">entirely inside your browser</strong> from the current
            Canonical Music IR document. Exporting does not create a revision, does not mutate your score, and
            never sends data to third-party services.
          </p>

          {/* Track Scope */}
          <div className="space-y-2 rounded-lg border border-zinc-800 bg-zinc-900/50 p-3">
            <div className="text-[11px] font-medium text-zinc-300">Tracks to export</div>
            <div className="flex flex-wrap gap-4">
              <label className="inline-flex items-center gap-1.5 text-zinc-200">
                <input
                  type="radio"
                  name="midi-export-scope"
                  data-testid="midi-export-scope-all"
                  checked={scope === 'all'}
                  onChange={() => setScope('all')}
                />
                <span>All tracks ({scoreDoc.tracks.length})</span>
              </label>
              <label className="inline-flex items-center gap-1.5 text-zinc-200">
                <input
                  type="radio"
                  name="midi-export-scope"
                  data-testid="midi-export-scope-selected"
                  disabled={scoreDoc.tracks.length === 0}
                  checked={scope === 'selected'}
                  onChange={() => setScope('selected')}
                />
                <span>Selected track(s)</span>
              </label>
            </div>
            {scope === 'selected' && (
              <div className="mt-2 max-h-32 space-y-1 overflow-y-auto rounded border border-zinc-800 bg-zinc-950/70 p-2">
                {scoreDoc.tracks.map((trk) => (
                  <label key={trk.track_id} className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="inline-flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={selectedTrackIds.includes(trk.track_id)}
                        onChange={() => toggleTrack(trk.track_id)}
                      />
                      <span className="text-zinc-200">{trk.name}</span>
                    </span>
                    <span className="font-mono text-zinc-500">
                      Ch {trk.channel + 1} • {trk.notes.length} notes
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>

          {/* Format & PPQ */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="text-[11px] text-zinc-400">SMF Format</span>
              <select
                data-testid="midi-export-format-select"
                value={String(format)}
                onChange={(e) => setFormat(Number.parseInt(e.target.value, 10) === 0 ? 0 : 1)}
                className="w-full rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-100 outline-none"
              >
                <option value="1">Format 1 (Multi-track — recommended)</option>
                <option value="0">Format 0 (Single merged track)</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-zinc-400">Target PPQ (ticks/quarter)</span>
              <select
                data-testid="midi-export-ppq-select"
                value={String(targetPpq)}
                onChange={(e) => setTargetPpq(Number.parseInt(e.target.value, 10) || 480)}
                className="w-full rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-100 outline-none"
              >
                {SUPPORTED_EXPORT_PPQ_PRESETS.map((preset) => (
                  <option key={preset} value={String(preset)}>
                    {preset} PPQ{preset === scoreDoc.ppq ? ' (matches score — exact)' : ''}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {/* Toggles */}
          <div className="space-y-1.5 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 text-[11px] text-zinc-200">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={preserveTrackAndChannel}
                onChange={(e) => setPreserveTrackAndChannel(e.target.checked)}
              />
              <span>Preserve MIDI channels &amp; program changes</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={includeTempoMap}
                onChange={(e) => setIncludeTempoMap(e.target.checked)}
              />
              <span>Include tempo, time signature &amp; key signature maps</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={includeControlEvents}
                onChange={(e) => setIncludeControlEvents(e.target.checked)}
              />
              <span>Include control events (sustain pedal CC64, CC, pitch bend)</span>
            </label>
          </div>

          {nullVelocityCount > 0 && (
            <div className="flex items-start gap-2 rounded-lg border border-sky-700/40 bg-sky-950/30 px-3 py-2 text-[11px] text-sky-200">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                {nullVelocityCount} note{nullVelocityCount === 1 ? '' : 's'} have unset (<code>null</code>) AI
                velocity. Because MIDI Note On velocity 0 means Note Off, exported files use fallback velocity{' '}
                <strong>{DEFAULT_EXPORT_NULL_VELOCITY}</strong> without modifying your Music IR score.
              </span>
            </div>
          )}

          {exportError && (
            <div
              data-testid="midi-export-error"
              className="rounded-lg border border-red-600/50 bg-red-950/50 px-3 py-2 text-red-200"
            >
              {exportError}
            </div>
          )}

          {result && (
            <div data-testid="midi-export-result" className="space-y-3">
              <div className="flex items-start gap-2 rounded-lg border border-emerald-700/50 bg-emerald-950/40 px-3 py-2 text-emerald-200">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="space-y-0.5 text-[11px]">
                  <div className="font-medium">
                    Downloaded <span className="font-mono">{result.fileName}</span> ({formatBytes(result.byteLength)})
                  </div>
                  <div className="text-emerald-300/80">
                    SMF Format {result.format} • {result.targetPpq} PPQ • {result.exportedMusicTrackCount} track
                    {result.exportedMusicTrackCount === 1 ? '' : 's'} ({result.smfTrackChunkCount} MTrk chunk
                    {result.smfTrackChunkCount === 1 ? '' : 's'}) • {result.noteCount} note
                    {result.noteCount === 1 ? '' : 's'} • {result.sustainPedalEventCount} CC64 •{' '}
                    {result.eventCount} events • {result.exportMs.toFixed(1)} ms
                  </div>
                </div>
              </div>
              <FidelityReportPanel report={result.fidelity} testId="midi-export-fidelity-report" />
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-zinc-800 bg-zinc-950/80 px-5 py-3">
          <button
            type="button"
            data-testid="midi-export-close-btn"
            onClick={onClose}
            className="rounded-md border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            Close
          </button>
          <button
            type="button"
            data-testid="midi-export-download-btn"
            disabled={!canExport}
            onClick={handleExport}
            className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-40"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Export &amp; Download .mid</span>
          </button>
        </div>
      </div>
    </div>
  );
}
