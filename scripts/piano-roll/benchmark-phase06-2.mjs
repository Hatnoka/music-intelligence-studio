/**
 * Phase 06.2 — Musical Expression & Performance Benchmark Suite.
 *
 * Benchmarks across 1,000 / 10,000 / 25,000 / 40,000 notes (staying strictly inside the
 * ADR-013 10 MiB MAX_MUSIC_IR_DOCUMENT_BYTES ceiling) plus large CC64 sustain event counts,
 * dense 10-note chords, and same-timestamp re-pedaling:
 *
 * 1. Event compilation (`compileScoreEvents`) & playback scheduling overhead (`LookAheadScheduler`
 *    stepping 500 x 20 ms = 10 s on `FakeAudioClock` + `RecordingPianoRenderer`).
 * 2. Interaction & Undo/Redo latency: `SetNoteVelocitiesCommand` + `updateNotesInPlace` vs full
 *    `NoteSpatialIndex.rebuild`, CC64 create/move/update/delete, and undo/redo.
 * 3. Real Chromium Canvas 2D rendering latency (via `playwright-core` + local ESM importmap)
 *    with all 7 canvases (`grid`, `notes`, `overlay`, `keyboard`, `ruler`, `velocity`, `cc64`)
 *    plus GPU-composited playhead overlays:
 *    - 60 playback frames (verifies 0 velocity, 0 CC64, 0 note, 0 grid canvas redraws!)
 *    - 30 velocity drag-move frames (verifies 0 non-velocity canvas redraws!)
 *    - 30 CC64 edit frames (verifies 0 note/velocity/keyboard redraws!)
 *    - 30 continuous horizontal pan/zoom frames across all 7 canvases.
 * 4. Live HTTP + PostgreSQL 17 + RustFS S3 save & reload latency with velocity & CC64 payloads.
 * 5. Repeated editing (500 velocity/CC64/undo/redo ops) & continuous zoom/scroll (200 ops)
 *    stability and heap delta (`--expose-gc`).
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright-core';

import {
  MAX_MUSIC_IR_DOCUMENT_BYTES,
  createEmptyPianoScore,
  validateMusicIr,
} from '../../packages/music-ir/dist/index.js';
import {
  PianoPlaybackEngine,
  PlaybackTimeline,
  compileScoreEvents,
} from '../../packages/piano-playback/dist/index.js';
import {
  FakeAudioClock,
  RecordingPianoRenderer,
} from '../../packages/piano-playback/dist/testing/index.js';
import {
  CreateControlEventsCommand,
  MoveControlEventsCommand,
  NoteSpatialIndex,
  PianoRollController,
  SetNoteVelocitiesCommand,
  UpdateControlEventValuesCommand,
  createDefaultViewport,
} from '../../packages/piano-roll/dist/index.js';
import { createConfiguredApp } from '../../apps/api/dist/bootstrap-app.js';
import { loadAiIntegrationConfig } from '../../apps/api/dist/common/config/ai-integration.config.js';
import { loadAuthConfig } from '../../apps/api/dist/common/config/auth.config.js';
import { loadMediaConfig } from '../../apps/api/dist/common/config/media.config.js';
import { loadQueueConfig } from '../../apps/api/dist/common/config/queue.config.js';
import { PrismaService } from '../../apps/api/dist/infrastructure/database/prisma.service.js';
import { S3ObjectStorageAdapter } from '../../apps/api/dist/infrastructure/storage/s3-object-storage.adapter.js';
import { InMemoryEmailDeliveryAdapter } from '../../apps/api/dist/modules/identity-access/email-delivery.port.js';

const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public&connect_timeout=2';
const S3_BUCKET = 'mis-media-private-dev';

const REPO_ROOT = resolve('d:/music');
const MUSIC_IR_DIST = join(REPO_ROOT, 'packages/music-ir/dist');
const PLAYBACK_DIST = join(REPO_ROOT, 'packages/piano-playback/dist');
const ROLL_DIST = join(REPO_ROOT, 'packages/piano-roll/dist');

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error('No Chrome/Chromium executable found.');
}

function round(n, digits = 3) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function avg(arr) {
  return arr.length === 0 ? 0 : arr.reduce((a, b) => a + b, 0) / arr.length;
}

function p95(arr) {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)];
}

function memMb() {
  const m = process.memoryUsage();
  return {
    rssMb: round(m.rss / (1024 * 1024), 1),
    heapUsedMb: round(m.heapUsed / (1024 * 1024), 1),
  };
}

function extractCookie(headers, name) {
  const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  for (const raw of list) {
    const first = raw.split(';')[0] ?? '';
    const idx = first.indexOf('=');
    if (idx > 0 && first.slice(0, idx).trim() === name) {
      return first.slice(idx + 1).trim();
    }
  }
  return null;
}

function makeDoc(noteCount, ccCount, ids = {}, denseChords = false) {
  const doc = createEmptyPianoScore({
    scoreId: ids.scoreId ?? '11111111-1111-4111-8111-111111111111',
    workspaceId: ids.workspaceId ?? '22222222-2222-4222-8222-222222222222',
    projectId: ids.projectId ?? '33333333-3333-4333-8333-333333333333',
    title: `P06.2 Bench ${noteCount}n/${ccCount}cc`,
    revisionId: ids.revisionId ?? '44444444-4444-4444-8444-444444444444',
    ppq: 480,
    tempoBpm: 120,
    timeSignature: { numerator: 4, denominator: 4 },
  });

  const notes = new Array(noteCount);
  let maxTick = 480 * 16;
  for (let i = 0; i < noteCount; i += 1) {
    const chordIdx = denseChords ? Math.floor(i / 10) : i;
    const voiceIdx = denseChords ? i % 10 : 0;
    const onset = denseChords ? chordIdx * 480 : i * 120;
    const pitch = denseChords ? 36 + voiceIdx * 5 : 36 + (i % 48);
    const dur = denseChords ? 420 : 110;
    if (onset + dur > maxTick) maxTick = onset + dur;
    notes[i] = {
      note_id: `bn_${i}`,
      pitch_midi: pitch,
      onset_ticks: onset,
      duration_ticks: dur,
      onset_seconds: round(onset * (0.5 / 480), 6),
      duration_seconds: round(dur * (0.5 / 480), 6),
      velocity: i % 4 === 0 ? null : 40 + (i % 80),
      release_velocity: null,
      confidence: null,
      source_note_id: null,
      source_segment_id: null,
    };
  }

  const controls = new Array(ccCount);
  if (denseChords) {
    // Same-timestamp OFF-before-ON re-pedaling pairs every beat
    for (let i = 0; i < ccCount; i += 1) {
      const beat = Math.floor(i / 2);
      const isOn = i % 2 === 1;
      const tick = beat * 480;
      if (tick > maxTick) maxTick = tick;
      controls[i] = {
        event_id: `cc_${i}`,
        type: 'sustain_pedal',
        controller_number: 64,
        tick,
        time_seconds: round(tick * (0.5 / 480), 6),
        value: isOn ? 127 : 0,
      };
    }
  } else {
    const step = Math.max(120, Math.floor(maxTick / Math.max(1, ccCount)));
    for (let i = 0; i < ccCount; i += 1) {
      const tick = i * step;
      if (tick > maxTick) maxTick = tick;
      controls[i] = {
        event_id: `cc_${i}`,
        type: 'sustain_pedal',
        controller_number: 64,
        tick,
        time_seconds: round(tick * (0.5 / 480), 6),
        value: i % 2 === 0 ? 127 : 0,
      };
    }
  }

  doc.tracks[0].notes = notes;
  doc.tracks[0].control_events = controls;
  doc.duration_ticks = maxTick + 240;
  doc.duration_seconds = round(doc.duration_ticks * (0.5 / 480), 6);
  return doc;
}

const CHROME_HARNESS = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>MIS Phase 06.2 Canvas Benchmark</title>
  <script type="importmap">
    {
      "imports": {
        "@mis/music-ir": "/music-ir/index.js",
        "@mis/piano-playback": "/piano-playback/index.js",
        "@mis/piano-playback/testing": "/piano-playback/testing/index.js",
        "@mis/piano-roll": "/piano-roll/index.js"
      }
    }
  </script>
</head>
<body style="margin:0;background:#0d0e13;">
  <canvas id="cGrid"></canvas>
  <canvas id="cNotes"></canvas>
  <canvas id="cOverlay"></canvas>
  <canvas id="cKeys"></canvas>
  <canvas id="cRuler"></canvas>
  <canvas id="cVel"></canvas>
  <canvas id="cCc64"></canvas>
  <div id="pVel" style="position:absolute;"></div>
  <div id="pCc64" style="position:absolute;"></div>
  <script type="module">
    import { createEmptyPianoScore } from '@mis/music-ir';
    import { PianoPlaybackEngine } from '@mis/piano-playback';
    import { FakeAudioClock, RecordingPianoRenderer } from '@mis/piano-playback/testing';
    import {
      PianoRollController,
      createDefaultViewport,
      tickToX,
      velocityToLaneY,
    } from '@mis/piano-roll';

    function makeDoc(noteCount, ccCount, dense) {
      const doc = createEmptyPianoScore({
        scoreId: '11111111-1111-4111-8111-111111111111',
        workspaceId: '22222222-2222-4222-8222-222222222222',
        projectId: '33333333-3333-4333-8333-333333333333',
        title: 'Bench',
        ppq: 480,
      });
      const notes = new Array(noteCount);
      let maxTick = 480 * 16;
      for (let i = 0; i < noteCount; i += 1) {
        const onset = dense ? Math.floor(i / 10) * 480 : i * 120;
        const pitch = dense ? 36 + (i % 10) * 5 : 36 + (i % 48);
        const dur = dense ? 420 : 110;
        if (onset + dur > maxTick) maxTick = onset + dur;
        notes[i] = {
          note_id: 'bn_' + i,
          pitch_midi: pitch,
          onset_ticks: onset,
          duration_ticks: dur,
          onset_seconds: onset * (0.5 / 480),
          duration_seconds: dur * (0.5 / 480),
          velocity: i % 4 === 0 ? null : 40 + (i % 80),
          release_velocity: null,
          confidence: null,
          source_note_id: null,
          source_segment_id: null,
        };
      }
      const controls = new Array(ccCount);
      const step = Math.max(120, Math.floor(maxTick / Math.max(1, ccCount)));
      for (let i = 0; i < ccCount; i += 1) {
        const tick = dense ? Math.floor(i / 2) * 480 : i * step;
        if (tick > maxTick) maxTick = tick;
        controls[i] = {
          event_id: 'cc_' + i,
          type: 'sustain_pedal',
          controller_number: 64,
          tick,
          time_seconds: tick * (0.5 / 480),
          value: (dense ? i % 2 === 1 : i % 2 === 0) ? 127 : 0,
        };
      }
      doc.tracks[0].notes = notes;
      doc.tracks[0].control_events = controls;
      doc.duration_ticks = maxTick + 240;
      doc.duration_seconds = doc.duration_ticks * (0.5 / 480);
      return doc;
    }

    const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    const p95 = (a) => {
      const s = [...a].sort((x, y) => x - y);
      return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)];
    };
    const r3 = (n) => Math.round(n * 1000) / 1000;

    window.__runBench = async (cases) => {
      const refs = {
        gridCanvas: document.getElementById('cGrid'),
        notesCanvas: document.getElementById('cNotes'),
        overlayCanvas: document.getElementById('cOverlay'),
        keyboardCanvas: document.getElementById('cKeys'),
        rulerCanvas: document.getElementById('cRuler'),
        velocityCanvas: document.getElementById('cVel'),
        cc64Canvas: document.getElementById('cCc64'),
        velocityPlayheadEl: document.getElementById('pVel'),
        cc64PlayheadEl: document.getElementById('pCc64'),
        keyboardWidthPx: 64,
        rulerHeightPx: 32,
      };
      const out = [];
      for (const c of cases) {
        const doc = makeDoc(c.notes, c.cc64, Boolean(c.dense));
        const clock = new FakeAudioClock(0);
        const pb = new PianoPlaybackEngine(clock, new RecordingPianoRenderer());
        await pb.load(doc);
        const ctrl = new PianoRollController({
          initialDocument: doc,
          playbackEngine: pb,
          initialViewport: createDefaultViewport(1200, 508, 480),
        });
        const unmount = ctrl.mountCanvases(refs);
        ctrl.store.selectSingle('bn_1');
        ctrl.renderFrame();

        // A. 60 playback frames
        await ctrl.playback.play();
        ctrl.renderFrame();
        const pbBefore = {
          g: ctrl.renderedGridPasses,
          n: ctrl.renderedNotePasses,
          v: ctrl.renderedVelocityPasses,
          c: ctrl.renderedCc64Passes,
        };
        const playTimes = [];
        for (let f = 0; f < 60; f += 1) {
          clock.advanceBy(1 / 60);
          const t0 = performance.now();
          ctrl.renderFrame();
          playTimes.push(performance.now() - t0);
        }
        const playRedraws = {
          grid: ctrl.renderedGridPasses - pbBefore.g,
          notes: ctrl.renderedNotePasses - pbBefore.n,
          velocity: ctrl.renderedVelocityPasses - pbBefore.v,
          cc64: ctrl.renderedCc64Passes - pbBefore.c,
        };
        ctrl.playback.stop();
        ctrl.renderFrame();

        // B. 30 velocity drag-move frames on already-selected bn_1
        const vp = ctrl.store.getSnapshot().viewport;
        const x1 = tickToX(ctrl.spatialIndex.getById('bn_1').onset_ticks, vp);
        ctrl.onVelocityPointerDown({ x: x1, y: velocityToLaneY(60, 108), laneHeight: 108 });
        ctrl.renderFrame();
        const vdBefore = {
          g: ctrl.renderedGridPasses,
          n: ctrl.renderedNotePasses,
          o: ctrl.renderedOverlayPasses,
          k: ctrl.renderedKeyboardPasses,
          r: ctrl.renderedRulerPasses,
          v: ctrl.renderedVelocityPasses,
          c: ctrl.renderedCc64Passes,
        };
        const velDragTimes = [];
        for (let f = 0; f < 30; f += 1) {
          const targetVel = 20 + f * 3;
          const t0 = performance.now();
          ctrl.onVelocityPointerMove({ x: x1, y: velocityToLaneY(targetVel, 108), laneHeight: 108 });
          ctrl.renderFrame();
          velDragTimes.push(performance.now() - t0);
        }
        const velDragRedraws = {
          grid: ctrl.renderedGridPasses - vdBefore.g,
          notes: ctrl.renderedNotePasses - vdBefore.n,
          overlay: ctrl.renderedOverlayPasses - vdBefore.o,
          keyboard: ctrl.renderedKeyboardPasses - vdBefore.k,
          ruler: ctrl.renderedRulerPasses - vdBefore.r,
          velocity: ctrl.renderedVelocityPasses - vdBefore.v,
          cc64: ctrl.renderedCc64Passes - vdBefore.c,
        };
        ctrl.onVelocityPointerUp();
        ctrl.renderFrame();

        // C. 30 CC64 value updates
        const ccId = 'cc_0';
        const ccBefore = {
          n: ctrl.renderedNotePasses,
          v: ctrl.renderedVelocityPasses,
          k: ctrl.renderedKeyboardPasses,
          c: ctrl.renderedCc64Passes,
        };
        const ccTimes = [];
        for (let f = 0; f < 30; f += 1) {
          ctrl.store.setControlSelection([ccId]);
          const t0 = performance.now();
          ctrl.updateSelectedCc64Values(f % 2 === 0 ? 127 : 0);
          ctrl.renderFrame();
          ccTimes.push(performance.now() - t0);
        }
        const ccRedraws = {
          notes: ctrl.renderedNotePasses - ccBefore.n,
          velocity: ctrl.renderedVelocityPasses - ccBefore.v,
          keyboard: ctrl.renderedKeyboardPasses - ccBefore.k,
          cc64: ctrl.renderedCc64Passes - ccBefore.c,
        };

        // D. 30 continuous pan/zoom frames across all 7 canvases
        const panTimes = [];
        for (let f = 0; f < 30; f += 1) {
          const t0 = performance.now();
          if (f % 3 === 0) ctrl.zoomHorizontal(f % 6 === 0 ? 1.08 : 1 / 1.08, 500);
          ctrl.scrollBy(140, 0);
          ctrl.renderFrame();
          panTimes.push(performance.now() - t0);
        }

        const heapMb = performance.memory ? r3(performance.memory.usedJSHeapSize / (1024 * 1024)) : null;
        out.push({
          label: c.label,
          notes: c.notes,
          cc64: c.cc64,
          culledVisibleNotes: ctrl.lastCulledNoteCount,
          playFrameAvgMs: r3(avg(playTimes)),
          playFrameP95Ms: r3(p95(playTimes)),
          playRedraws,
          velDragAvgMs: r3(avg(velDragTimes)),
          velDragP95Ms: r3(p95(velDragTimes)),
          velDragRedraws,
          ccEditAvgMs: r3(avg(ccTimes)),
          ccEditP95Ms: r3(p95(ccTimes)),
          ccRedraws,
          panZoomAvgMs: r3(avg(panTimes)),
          panZoomP95Ms: r3(p95(panTimes)),
          jsHeapUsedMb: heapMb,
        });

        unmount();
        ctrl.dispose();
        await pb.dispose();
      }
      return out;
    };
    window.__ready = true;
  </script>
</body>
</html>`;

const CASES = [
  { label: '1k_notes_100_cc64', notes: 1_000, cc64: 100, dense: false },
  { label: '10k_notes_500_cc64', notes: 10_000, cc64: 500, dense: false },
  { label: '10k_dense_chords_1k_repedal', notes: 10_000, cc64: 1_000, dense: true },
  { label: '25k_notes_2k_cc64', notes: 25_000, cc64: 2_000, dense: false },
  { label: '40k_notes_4k_cc64', notes: 40_000, cc64: 4_000, dense: false },
];

const report = {
  generatedAt: new Date().toISOString(),
  nodeVersion: process.version,
  maxMusicIrDocumentBytes: MAX_MUSIC_IR_DOCUMENT_BYTES,
  nodeBenchmarks: [],
  browserCanvasBenchmarks: [],
  livePersistence: [],
  stability: null,
};

// 1 & 2. Node.js compilation, scheduling, index & undo/redo benchmarks
for (const c of CASES) {
  const doc = makeDoc(c.notes, c.cc64, {}, c.dense);
  const rawBytes = Buffer.byteLength(JSON.stringify(doc), 'utf8');
  const under10MiB = rawBytes <= MAX_MUSIC_IR_DOCUMENT_BYTES;
  const valOpts = under10MiB ? undefined : { maxDocumentBytes: 32 * 1024 * 1024 };

  const tv0 = performance.now();
  validateMusicIr(doc, valOpts);
  const validateMs = performance.now() - tv0;

  // Event compilation (3 runs)
  const timeline = new PlaybackTimeline({
    ppq: doc.ppq,
    durationTicks: doc.duration_ticks,
    tempoMap: doc.tempo_map,
    timeSignatureMap: doc.time_signature_map,
  });
  const compTimes = [];
  let compiledEventCount = 0;
  for (let i = 0; i < 3; i += 1) {
    const t0 = performance.now();
    const compiled = compileScoreEvents(doc, timeline, {
      maxNotes: 100_000,
      maxCompiledEvents: 300_000,
    });
    compTimes.push(performance.now() - t0);
    compiledEventCount = compiled.events.length;
  }

  // Playback scheduling overhead: 500 x 20 ms ticks (10 seconds of audio)
  const clock = new FakeAudioClock(0);
  const renderer = new RecordingPianoRenderer();
  const engine = new PianoPlaybackEngine(
    clock,
    renderer,
    under10MiB ? undefined : { limits: { maxDocumentBytes: 32 * 1024 * 1024 } },
  );
  await engine.load(doc);
  await engine.play();
  const tickTimes = [];
  for (let t = 0; t < 500; t += 1) {
    const t0 = performance.now();
    clock.advanceBy(0.02);
    tickTimes.push(performance.now() - t0);
  }
  engine.stop();
  const dispatched = {
    noteOns: renderer.noteOns.length,
    noteOffs: renderer.noteOffs.length,
    controlChanges: renderer.controlChanges.length,
    pedalDownAfterStop: renderer.getDiagnostics().pedalDown,
  };
  assert.equal(dispatched.pedalDownAfterStop, false);
  await engine.dispose();

  // Spatial index rebuild vs updateNotesInPlace
  const idx = new NoteSpatialIndex();
  const tr0 = performance.now();
  idx.rebuild(doc.tracks[0].notes, true);
  const fullRebuildMs = performance.now() - tr0;

  const trackId = doc.tracks[0].track_id;
  const ctrl = new PianoRollController({ initialDocument: doc });

  // Single velocity edit + undo/redo (20 iterations)
  const vel1Times = [];
  const undoTimes = [];
  const redoTimes = [];
  for (let i = 0; i < 20; i += 1) {
    const t0 = performance.now();
    ctrl.setNoteVelocities([{ noteId: `bn_${(i * 13) % c.notes}`, velocity: 40 + (i % 80) }]);
    vel1Times.push(performance.now() - t0);
    const tu0 = performance.now();
    ctrl.undo();
    undoTimes.push(performance.now() - tu0);
    const tred0 = performance.now();
    ctrl.redo();
    redoTimes.push(performance.now() - tred0);
  }

  // 100-note batch velocity edit
  const batchUpdates = Array.from({ length: 100 }, (_, i) => ({
    noteId: `bn_${i}`,
    velocity: 75 + (i % 40),
  }));
  const tb0 = performance.now();
  ctrl.executeCommand(new SetNoteVelocitiesCommand(trackId, batchUpdates));
  const vel100Ms = performance.now() - tb0;

  // CC64 create / move / update / undo
  const tc0 = performance.now();
  ctrl.executeCommand(new CreateControlEventsCommand(trackId, [{ eventId: 'bench_cc', tick: 720, value: 127 }]));
  const ccCreateMs = performance.now() - tc0;
  const tm0 = performance.now();
  ctrl.executeCommand(new MoveControlEventsCommand(trackId, ['bench_cc'], 240));
  const ccMoveMs = performance.now() - tm0;
  const tuv0 = performance.now();
  ctrl.executeCommand(new UpdateControlEventValuesCommand(trackId, [{ eventId: 'bench_cc', value: 0 }]));
  const ccUpdateMs = performance.now() - tuv0;
  const tcu0 = performance.now();
  ctrl.undo();
  const ccUndoMs = performance.now() - tcu0;

  ctrl.dispose();

  const row = {
    label: c.label,
    notes: c.notes,
    cc64: c.cc64,
    dense: c.dense,
    rawJsonBytes: rawBytes,
    rawJsonMiB: round(rawBytes / (1024 * 1024), 3),
    under10MiB,
    validateMs: round(validateMs),
    compiledEventCount,
    compileAvgMs: round(avg(compTimes)),
    schedulerTickAvgMs: round(avg(tickTimes)),
    schedulerTickP95Ms: round(p95(tickTimes)),
    dispatchedIn10s: dispatched,
    fullIndexRebuildMs: round(fullRebuildMs),
    vel1EditAvgMs: round(avg(vel1Times)),
    vel1EditP95Ms: round(p95(vel1Times)),
    vel100EditMs: round(vel100Ms),
    velUndoAvgMs: round(avg(undoTimes)),
    velRedoAvgMs: round(avg(redoTimes)),
    ccCreateMs: round(ccCreateMs),
    ccMoveMs: round(ccMoveMs),
    ccUpdateMs: round(ccUpdateMs),
    ccUndoMs: round(ccUndoMs),
    ...memMb(),
  };
  report.nodeBenchmarks.push(row);
  console.log('[NODE_BENCH]', JSON.stringify(row));
}

// 3. Real Chromium Canvas 2D Benchmark
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8' };
const staticServer = createServer((req, res) => {
  const urlPath = (req.url ?? '/').split('?')[0];
  if (urlPath === '/' || urlPath === '/bench.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(CHROME_HARNESS);
    return;
  }
  let fp = null;
  if (urlPath.startsWith('/music-ir/')) fp = join(MUSIC_IR_DIST, urlPath.slice('/music-ir/'.length));
  else if (urlPath.startsWith('/piano-playback/')) fp = join(PLAYBACK_DIST, urlPath.slice('/piano-playback/'.length));
  else if (urlPath.startsWith('/piano-roll/')) fp = join(ROLL_DIST, urlPath.slice('/piano-roll/'.length));
  if (!fp || !existsSync(fp)) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(fp)] ?? 'application/octet-stream' });
  res.end(readFileSync(fp));
});
await new Promise((r) => staticServer.listen(0, '127.0.0.1', r));
const staticUrl = `http://127.0.0.1:${staticServer.address().port}`;
const browser = await chromium.launch({
  executablePath: findChrome(),
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--js-flags=--expose-gc'],
});
try {
  report.browserVersion = browser.version();
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  await page.goto(`${staticUrl}/bench.html`);
  await page.waitForFunction(() => window.__ready === true);
  const browserCases = CASES.filter((c) => c.notes < 40_000 || Buffer.byteLength(JSON.stringify(makeDoc(c.notes, c.cc64)), 'utf8') <= MAX_MUSIC_IR_DOCUMENT_BYTES);
  const browserOut = await page.evaluate((cs) => window.__runBench(cs), browserCases);
  for (const r of browserOut) {
    assert.equal(r.playRedraws.velocity, 0, `${r.label}: velocity lane redrew during playback!`);
    assert.equal(r.playRedraws.cc64, 0, `${r.label}: CC64 lane redrew during playback!`);
    assert.equal(r.playRedraws.notes, 0, `${r.label}: notes redrew during playback!`);
    assert.equal(r.playRedraws.grid, 0, `${r.label}: grid redrew during playback!`);
    assert.equal(r.velDragRedraws.grid, 0);
    assert.equal(r.velDragRedraws.notes, 0);
    assert.equal(r.velDragRedraws.overlay, 0);
    assert.equal(r.velDragRedraws.keyboard, 0);
    assert.equal(r.velDragRedraws.ruler, 0);
    assert.equal(r.velDragRedraws.cc64, 0);
    assert.equal(r.ccRedraws.notes, 0);
    assert.equal(r.ccRedraws.velocity, 0);
    assert.equal(r.ccRedraws.keyboard, 0);
    console.log('[CHROME_BENCH]', JSON.stringify(r));
  }
  report.browserCanvasBenchmarks = browserOut;
} finally {
  await browser.close();
  staticServer.close();
}

// 4. Live HTTP + PostgreSQL 17 + RustFS S3 save & reload latency
const runId = randomUUID().slice(0, 8);
const prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 12 });
const mediaConfig = loadMediaConfig({
  NODE_ENV: 'test',
  S3_ENDPOINT: 'http://127.0.0.1:9000',
  S3_BUCKET_MEDIA: S3_BUCKET,
  S3_ACCESS_KEY_ID: 'CHANGE_ME_LOCAL_DEV_ONLY',
  S3_SECRET_ACCESS_KEY: 'CHANGE_ME_LOCAL_DEV_ONLY',
  S3_FORCE_PATH_STYLE: 'true',
});
const s3 = new S3ObjectStorageAdapter(mediaConfig);
const s3KeysToDelete = [];
const app = await createConfiguredApp({
  config: loadAuthConfig({
    NODE_ENV: 'test',
    COOKIE_SECURE: 'false',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
  }),
  mediaConfig,
  queueConfig: loadQueueConfig({
    NODE_ENV: 'test',
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: '6379',
    REDIS_PASSWORD: 'CHANGE_ME_LOCAL_DEV_ONLY',
    OUTBOX_RELAY_AUTO_START: 'false',
  }),
  aiConfig: loadAiIntegrationConfig({ NODE_ENV: 'test' }),
  prisma,
  objectStorage: s3,
  emailDelivery: new InMemoryEmailDeliveryAdapter(),
});
await app.listen(0, '127.0.0.1');
const baseUrl = await app.getUrl();

try {
  const { csrfToken } = await (await fetch(`${baseUrl}/api/v1/auth/csrf`)).json();
  const email = `bench062.${runId}@example.com`;
  const password = 'Bench!StrongPass2026';
  const reg = await fetch(`${baseUrl}/api/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `mis_csrf=${csrfToken}`, 'x-csrf-token': csrfToken },
    body: JSON.stringify({ email, password, displayName: 'Bench 06.2' }),
  });
  assert.equal(reg.status, 201, `register: ${reg.status} ${await reg.clone().text()}`);
  const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `mis_csrf=${csrfToken}`, 'x-csrf-token': csrfToken },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200, `login: ${login.status} ${await login.clone().text()}`);
  const access = extractCookie(login.headers, 'mis_web_access');
  assert.ok(access, 'missing mis_web_access');
  const hdr = {
    'Content-Type': 'application/json',
    Cookie: `mis_csrf=${csrfToken}; mis_web_access=${access}`,
    'x-csrf-token': csrfToken,
  };
  const wsRes = await fetch(`${baseUrl}/api/v1/workspaces`, {
    method: 'POST',
    headers: hdr,
    body: JSON.stringify({ name: `B062 ${runId}` }),
  });
  assert.equal(wsRes.status, 201, `workspace: ${wsRes.status} ${await wsRes.clone().text()}`);
  const { workspace } = await wsRes.json();
  const projRes = await fetch(`${baseUrl}/api/v1/workspaces/${workspace.id}/projects`, {
    method: 'POST',
    headers: hdr,
    body: JSON.stringify({ name: `B062 Proj ${runId}`, projectType: 'PIANO_TRANSCRIPTION' }),
  });
  assert.equal(projRes.status, 201, `project: ${projRes.status} ${await projRes.clone().text()}`);
  const { project } = await projRes.json();

  for (const c of CASES) {
    const created = await (
      await fetch(`${baseUrl}/api/v1/workspaces/${workspace.id}/scores`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ projectId: project.id, title: c.label }),
      })
    ).json();
    const doc = makeDoc(
      c.notes,
      c.cc64,
      {
        scoreId: created.score.id,
        workspaceId: workspace.id,
        projectId: project.id,
        revisionId: created.revision.id,
      },
      c.dense,
    );
    const payload = JSON.stringify({
      expectedParentRevisionId: created.revision.id,
      expectedVersion: created.score.version,
      document: doc,
      source: 'USER_EDIT',
      changeSummary: `Bench ${c.label}`,
    });
    const ts0 = performance.now();
    const saveRes = await fetch(
      `${baseUrl}/api/v1/workspaces/${workspace.id}/scores/${created.score.id}/revisions`,
      { method: 'POST', headers: hdr, body: payload },
    );
    const saveMs = performance.now() - ts0;
    if (saveRes.status !== 201) {
      const errBody = await saveRes.text();
      report.livePersistence.push({
        label: c.label,
        httpStatus: saveRes.status,
        httpPayloadBytes: Buffer.byteLength(payload, 'utf8'),
        error: errBody.slice(0, 300),
      });
      console.log('[LIVE_PERSIST_ERR]', c.label, saveRes.status, errBody.slice(0, 200));
      continue;
    }
    const saved = await saveRes.json();
    if (saved.revision.storageMode === 'OBJECT_STORAGE') {
      s3KeysToDelete.push(
        `workspaces/${workspace.id}/scores/${created.score.id}/revisions/${saved.revision.id}.music-ir.v1.json`,
      );
    }
    const tl0 = performance.now();
    const loadRes = await fetch(
      `${baseUrl}/api/v1/workspaces/${workspace.id}/scores/${created.score.id}`,
      { headers: hdr },
    );
    const loadMs = performance.now() - tl0;
    assert.equal(loadRes.status, 200);
    const loaded = await loadRes.json();
    assert.equal(loaded.document.tracks[0].notes.length, c.notes);
    assert.equal(loaded.document.tracks[0].control_events.length, c.cc64);
    assert.equal(loaded.document.tracks[0].notes[0].velocity, null);

    const row = {
      label: c.label,
      notes: c.notes,
      cc64: c.cc64,
      httpPayloadBytes: Buffer.byteLength(payload, 'utf8'),
      storageMode: saved.revision.storageMode,
      snapshotByteSize: saved.revision.snapshotByteSize,
      httpSaveMs: round(saveMs, 2),
      httpReloadMs: round(loadMs, 2),
    };
    report.livePersistence.push(row);
    console.log('[LIVE_PERSIST]', JSON.stringify(row));
  }

  // 5. 500 repeated expression edits + 200 zoom/scroll ops on 10k notes + 500 CC64
  const sDoc = makeDoc(10_000, 500);
  const sCtrl = new PianoRollController({
    initialDocument: sDoc,
    initialViewport: createDefaultViewport(1200, 508, 480),
  });
  if (typeof globalThis.gc === 'function') globalThis.gc();
  const heapBefore = process.memoryUsage().heapUsed;
  const te0 = performance.now();
  for (let i = 0; i < 500; i += 1) {
    const r = i % 5;
    if (r === 0 || r === 1) {
      sCtrl.setNoteVelocities([{ noteId: `bn_${(i * 7) % 10_000}`, velocity: (i % 100) + 20 }]);
    } else if (r === 2) {
      sCtrl.createCc64Event(i * 60, i % 2 === 0 ? 127 : 0, `st_cc_${i}`);
    } else if (r === 3) {
      sCtrl.undo();
    } else {
      sCtrl.redo();
    }
  }
  const editMs = performance.now() - te0;
  if (typeof globalThis.gc === 'function') globalThis.gc();
  const heapAfterEdit = process.memoryUsage().heapUsed;

  const tz0 = performance.now();
  for (let i = 0; i < 200; i += 1) {
    sCtrl.zoomHorizontal(i % 2 === 0 ? 1.12 : 1 / 1.12, 480);
    sCtrl.scrollBy(i % 2 === 0 ? 90 : -90, 0);
  }
  const zoomMs = performance.now() - tz0;
  if (typeof globalThis.gc === 'function') globalThis.gc();
  const heapAfterZoom = process.memoryUsage().heapUsed;
  assert.ok(sCtrl.getSnapshot().history.undoDepth <= 200);
  sCtrl.dispose();

  report.stability = {
    edits500On10k: {
      totalMs: round(editMs, 2),
      avgOpMs: round(editMs / 500, 3),
      heapDeltaMb: round((heapAfterEdit - heapBefore) / (1024 * 1024), 2),
    },
    zoomScroll200On10k: {
      totalMs: round(zoomMs, 2),
      avgOpMs: round(zoomMs / 200, 3),
      heapDeltaMb: round((heapAfterZoom - heapAfterEdit) / (1024 * 1024), 2),
    },
    gcExposed: typeof globalThis.gc === 'function',
    ...memMb(),
  };
  console.log('[STABILITY]', JSON.stringify(report.stability));

  writeFileSync(
    'd:/music/.local-assets/phase06-2-benchmark-report.json',
    JSON.stringify(report, null, 2),
  );
  console.log('[BENCHMARK_06_2_DONE] Saved to d:/music/.local-assets/phase06-2-benchmark-report.json');
} finally {
  for (const key of s3KeysToDelete) {
    try {
      await s3.deleteObject(S3_BUCKET, key);
    } catch {
      // ignore
    }
  }
  await app.close();
  await prisma.$disconnect();
}
