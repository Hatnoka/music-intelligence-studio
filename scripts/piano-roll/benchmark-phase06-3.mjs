/**
 * Phase 06.3 — `@mis/midi-io` Performance Benchmark.
 *
 * Run with: `node --expose-gc scripts/piano-roll/benchmark-phase06-3.mjs`
 * Benchmarks: 1,000 | 10,000 | 25,000 | 40,000 notes + Multi-track dense MIDI (8 tracks x 2,000 notes = 16,000 notes + CC64).
 * Measures: parse time, conversion time (including 3-layer Music IR validation), export time,
 * peak RSS & heapUsed (MB), raw SMF byte size, Music IR JSON byte size, event count, and fidelity totals.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  encodeMidi,
  exportMusicIrToMidi,
  importMidiToMusicIr,
  parseMidi,
} from '../../packages/midi-io/dist/index.js';

const CONTEXT = {
  scoreId: '11111111-1111-4111-8111-111111111111',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  projectId: '33333333-3333-4333-8333-333333333333',
  parentRevisionId: '44444444-4444-4444-8444-444444444444',
  nowIso: '2026-12-16T00:00:00.000Z',
};

function generateSingleTrackMidi(noteCount, title) {
  const conductor = [
    { kind: 'track_name', tick: 0, text: title, seq: 1 },
    { kind: 'tempo', tick: 0, microsecondsPerQuarter: 500_000, seq: 2 },
    { kind: 'tempo', tick: 480 * 32, microsecondsPerQuarter: 428_571, seq: 3 },
    { kind: 'time_signature', tick: 0, numerator: 4, denominator: 4, seq: 4 },
  ];
  const track = [
    { kind: 'track_name', tick: 0, text: 'Grand Piano', seq: 10 },
    { kind: 'program_change', tick: 0, channel: 0, program: 0, seq: 11 },
  ];
  let seq = 20;
  for (let i = 0; i < noteCount; i += 1) {
    const onset = i * 30;
    const pitch = 21 + (i % 88);
    const vel = 30 + (i % 90);
    track.push({ kind: 'note_on', tick: onset, channel: 0, pitch, velocity: vel, seq: seq++ });
    track.push({ kind: 'note_off', tick: onset + 60, channel: 0, pitch, releaseVelocity: null, seq: seq++ });
    if (i % 200 === 0) {
      track.push({ kind: 'control_change', tick: onset, channel: 0, controller: 64, value: 0, seq: seq++ });
      track.push({ kind: 'control_change', tick: onset, channel: 0, controller: 64, value: 127, seq: seq++ });
    }
  }
  return encodeMidi({ format: 1, ppq: 480, tracks: [conductor, track] }).bytes;
}

function generateMultiTrackDenseMidi(trackCount, notesPerTrack) {
  const conductor = [
    { kind: 'track_name', tick: 0, text: 'Multi-Track Dense', seq: 1 },
    { kind: 'tempo', tick: 0, microsecondsPerQuarter: 500_000, seq: 2 },
    { kind: 'time_signature', tick: 0, numerator: 4, denominator: 4, seq: 3 },
  ];
  const tracks = [conductor];
  let seq = 10;
  for (let t = 0; t < trackCount; t += 1) {
    const ch = t % 16;
    const trk = [
      { kind: 'track_name', tick: 0, text: `Track ${t + 1}`, seq: seq++ },
      { kind: 'program_change', tick: 0, channel: ch, program: t % 2 === 0 ? 0 : 4, seq: seq++ },
    ];
    for (let i = 0; i < notesPerTrack; i += 1) {
      const onset = i * 40;
      const pitch = 30 + ((i + t * 5) % 66);
      const vel = 45 + (i % 75);
      trk.push({ kind: 'note_on', tick: onset, channel: ch, pitch, velocity: vel, seq: seq++ });
      trk.push({ kind: 'note_off', tick: onset + 80, channel: ch, pitch, releaseVelocity: null, seq: seq++ });
      if (i % 100 === 0) {
        trk.push({ kind: 'control_change', tick: onset, channel: ch, controller: 64, value: 127, seq: seq++ });
        trk.push({ kind: 'control_change', tick: onset + 80, channel: ch, controller: 64, value: 0, seq: seq++ });
      }
    }
    tracks.push(trk);
  }
  return encodeMidi({ format: 1, ppq: 480, tracks }).bytes;
}

function runCase(label, bytes, options) {
  if (typeof global.gc === 'function') global.gc();
  const baseMem = process.memoryUsage();
  let peakRss = baseMem.rss;
  let peakHeap = baseMem.heapUsed;
  const sampleMem = () => {
    const m = process.memoryUsage();
    if (m.rss > peakRss) peakRss = m.rss;
    if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
  };

  // Warm-up single parse
  parseMidi(bytes);
  sampleMem();

  const runs = 3;
  const parseTimes = [];
  const convertTimes = [];
  const exportTimes = [];
  let lastImport = null;
  let lastExport = null;

  for (let r = 0; r < runs; r += 1) {
    const imp = importMidiToMusicIr(bytes, { ...CONTEXT, fileName: `${label}.mid` }, options);
    sampleMem();
    parseTimes.push(imp.stats.parseMs);
    convertTimes.push(imp.stats.convertMs);
    lastImport = imp;

    const exp = exportMusicIrToMidi(imp.document, {
      format: 1,
      targetPpq: 480,
      maxDocumentBytes: options?.limits?.maxMusicIrDocumentBytes,
    });
    sampleMem();
    exportTimes.push(exp.exportMs);
    lastExport = exp;
  }

  const median = (arr) => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };

  return {
    label,
    smfBytes: bytes.byteLength,
    exportedSmfBytes: lastExport.byteLength,
    musicIrBytes: lastImport.preview.estimatedMusicIrBytes,
    tracks: lastImport.preview.trackCount,
    notes: lastImport.preview.totalNotes,
    rawEvents: lastImport.stats.totalRawEvents,
    exportedEvents: lastExport.eventCount,
    parseMsMedian: Number(median(parseTimes).toFixed(2)),
    convertMsMedian: Number(median(convertTimes).toFixed(2)),
    totalImportMsMedian: Number((median(parseTimes) + median(convertTimes)).toFixed(2)),
    exportMsMedian: Number(median(exportTimes).toFixed(2)),
    peakRssMiB: Number((peakRss / (1024 * 1024)).toFixed(2)),
    peakHeapMiB: Number((peakHeap / (1024 * 1024)).toFixed(2)),
    within10MiBCeiling: lastImport.preview.estimatedMusicIrBytes <= 10 * 1024 * 1024,
    importFidelity: lastImport.fidelity.totals,
    exportFidelity: lastExport.fidelity.totals,
  };
}

const scenarios = [
  { label: '1k_notes', bytes: generateSingleTrackMidi(1_000, 'Bench 1k') },
  { label: '10k_notes', bytes: generateSingleTrackMidi(10_000, 'Bench 10k') },
  { label: '25k_notes', bytes: generateSingleTrackMidi(25_000, 'Bench 25k') },
  {
    label: '40k_notes',
    bytes: generateSingleTrackMidi(40_000, 'Bench 40k'),
    // Pass 16 MiB only as diagnostic upper-bound in case 40k slightly crosses 10 MiB; report boolean honestly!
    options: { limits: { maxMusicIrDocumentBytes: 16 * 1024 * 1024 } },
  },
  { label: 'multitrack_8x2k_dense', bytes: generateMultiTrackDenseMidi(8, 2_000) },
];

const results = [];
for (const s of scenarios) {
  const row = runCase(s.label, s.bytes, s.options);
  results.push(row);
  console.log(
    `${row.label.padEnd(22)} | SMF=${String(row.smfBytes).padStart(7)}B | IR=${(row.musicIrBytes / (1024 * 1024)).toFixed(2)}MiB (<=10MiB:${row.within10MiBCeiling}) | notes=${row.notes} | events=${row.rawEvents} | parse=${row.parseMsMedian}ms | convert=${row.convertMsMedian}ms | export=${row.exportMsMedian}ms | heap=${row.peakHeapMiB}MiB | rss=${row.peakRssMiB}MiB`,
  );
}

const outPath = resolve('d:/music/.local-assets/phase06-3-benchmark-report.json');
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(
  outPath,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      nodeVersion: process.version,
      platform: `${process.platform}-${process.arch}`,
      gcExposed: typeof global.gc === 'function',
      results,
    },
    null,
    2,
  ),
  'utf8',
);
console.log(`Saved benchmark report to ${outPath}`);
