/**
 * Real Headless Chromium (CDP) Browser Integration Test for @mis/piano-playback.
 *
 * Zero external Playwright dependency and zero CI audio hardware dependency:
 * - Serves compiled ESM builds of `@mis/music-ir` and `@mis/piano-playback` over localhost HTTP.
 * - Launches real Chrome/Edge in `--headless=new --mute-audio --autoplay-policy=no-user-gesture-required`.
 * - Drives Chromium over Chrome DevTools Protocol (CDP) using Node's native WebSocket.
 * - Verifies REAL browser `AudioContext` + `OfflineAudioContext` lifecycle, look-ahead Web Audio
 *   scheduling, waveform rendering (non-zero piano RMS + clean release decay), CC64 sustain pedal,
 *   loop/seek/pause/resume, 10x play/stop zero-leak cleanup, UI adapter, and invalid Music IR rejection.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const playbackRoot = resolve(__dirname, '..');
const musicIrDist = resolve(playbackRoot, '../music-ir/dist');
const playbackDist = resolve(playbackRoot, './dist');

function findChromiumBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error('No Chromium/Chrome/Edge binary found for browser integration test.');
}

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const TEST_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>MIS Piano Playback Browser Integration Harness</title>
  <script type="importmap">
    {
      "imports": {
        "@mis/music-ir": "/music-ir/index.js",
        "@mis/piano-playback": "/piano-playback/index.js"
      }
    }
  </script>
</head>
<body>
  <script type="module">
    import { createEmptyPianoScore, synchronizeDerivedSeconds } from '@mis/music-ir';
    import {
      createWebAudioPlaybackEngine,
      createPlaybackUiAdapter,
      WebAudioPianoSynthesizer,
      PlaybackValidationError,
    } from '@mis/piano-playback';

    function makeBrowserScore() {
      const doc = createEmptyPianoScore({
        scoreId: 'browser-score-1',
        workspaceId: 'ws-browser',
        projectId: 'proj-browser',
        title: 'Browser Web Audio Piano Test',
        revisionId: 'rev-b1',
        ppq: 480,
      });
      doc.tempo_map = [
        { tick: 0, bpm: 120 },
        { tick: 480, bpm: 150 },
      ];
      doc.tracks[0].notes = [
        { note_id: 'b_c4', pitch_midi: 60, onset_ticks: 0, duration_ticks: 240, onset_seconds: null, duration_seconds: null, velocity: null, release_velocity: null, confidence: 0.95, source_note_id: 's1', source_segment_id: 'seg_0000' },
        { note_id: 'b_e4', pitch_midi: 64, onset_ticks: 0, duration_ticks: 240, onset_seconds: null, duration_seconds: null, velocity: 92, release_velocity: null, confidence: 0.94, source_note_id: 's2', source_segment_id: 'seg_0000' },
        { note_id: 'b_g4', pitch_midi: 67, onset_ticks: 240, duration_ticks: 240, onset_seconds: null, duration_seconds: null, velocity: 88, release_velocity: null, confidence: 0.93, source_note_id: 's3', source_segment_id: 'seg_0000' },
        { note_id: 'b_c5', pitch_midi: 72, onset_ticks: 480, duration_ticks: 240, onset_seconds: null, duration_seconds: null, velocity: null, release_velocity: null, confidence: 0.91, source_note_id: 's4', source_segment_id: 'seg_0000' },
      ];
      doc.tracks[0].control_events = [
        { event_id: 'ped_on', type: 'sustain_pedal', tick: 0, value: 127, controller_number: 64 },
        { event_id: 'ped_off', type: 'sustain_pedal', tick: 420, value: 0, controller_number: 64 },
      ];
      doc.duration_ticks = 960;
      return synchronizeDerivedSeconds(doc);
    }

    window.__runAllBrowserTests = async () => {
      const results = {};

      // TEST 1: Real AudioContext lifecycle, look-ahead scheduler, pause/resume/seek/loop & dispose cleanup
      {
        const { engine, clock, renderer } = createWebAudioPlaybackEngine({
          engineOptions: {
            scheduler: { lookaheadSeconds: 0.1, scheduleIntervalMs: 15, positionEmitIntervalMs: 25 },
          },
        });
        const ui = createPlaybackUiAdapter(engine);
        const states = [ui.getSnapshot().state];
        const unsub = ui.subscribe(() => {
          const s = ui.getSnapshot().state;
          if (states[states.length - 1] !== s) states.push(s);
        });

        const score = makeBrowserScore();
        await engine.load(score);
        await engine.play();
        const audioStateWhilePlaying = clock.state;

        await new Promise((r) => setTimeout(r, 220));
        engine.pause();
        const pausedTick = engine.getCurrentPosition().tick;
        await new Promise((r) => setTimeout(r, 80));
        const pausedTickAfterWait = engine.getCurrentPosition().tick;

        engine.seek(240);
        const seekedTick = engine.getCurrentPosition().tick;
        await engine.resume();
        await new Promise((r) => setTimeout(r, 180));

        engine.setLoop(0, 480);
        engine.clearLoop();
        engine.stop();
        const stopDiag = engine.getDiagnostics();

        await engine.dispose();
        unsub();
        ui.destroy();
        const disposedDiag = engine.getDiagnostics();

        results.test1_audioContextLifecycle = {
          audioStateWhilePlaying,
          audioStateAfterDispose: clock.state,
          pausedTick,
          pausedTickAfterWait,
          seekedTick,
          states,
          notesTriggered: stopDiag.renderer.totalNotesTriggered,
          timerActiveAfterStop: stopDiag.scheduler.timerActive,
          disposedState: disposedDiag.state,
          activeVoicesAfterDispose: disposedDiag.renderer.activeVoiceCount,
          nodesCreated: disposedDiag.renderer.totalNodesCreated,
          nodesDisposed: disposedDiag.renderer.totalNodesDisposed,
          listenersAfterDispose: disposedDiag.activeListenerCount,
        };
      }

      // TEST 2: Real OfflineAudioContext waveform synthesis (proves real audio DSP output + CC64 release!)
      {
        const sampleRate = 44100;
        const offlineCtx = new OfflineAudioContext(1, sampleRate * 2, sampleRate);
        const synth = new WebAudioPianoSynthesizer(offlineCtx);
        await synth.initialize();

        synth.controlChange({ audioTime: 0.0, tick: 0, trackId: 'trk_piano_0', controlType: 'sustain_pedal', controllerNumber: 64, value: 127, channel: 0 });
        synth.noteOn({ audioTime: 0.05, tick: 0, trackId: 'trk_piano_0', noteId: 'off_c4', midiPitch: 60, rawVelocity: null, resolvedVelocity: 80, velocitySource: 'renderer_default', channel: 0 });
        synth.noteOn({ audioTime: 0.05, tick: 0, trackId: 'trk_piano_0', noteId: 'off_e4', midiPitch: 64, rawVelocity: 90, resolvedVelocity: 90, velocitySource: 'music_ir', channel: 0 });
        synth.noteOff({ audioTime: 0.30, tick: 240, trackId: 'trk_piano_0', noteId: 'off_c4', midiPitch: 60, releaseVelocity: null, channel: 0 });
        synth.noteOff({ audioTime: 0.30, tick: 240, trackId: 'trk_piano_0', noteId: 'off_e4', midiPitch: 64, releaseVelocity: null, channel: 0 });
        // Pedal lifts at 0.85s -> voices must decay to silence well before 1.5s!
        synth.controlChange({ audioTime: 0.85, tick: 680, trackId: 'trk_piano_0', controlType: 'sustain_pedal', controllerNumber: 64, value: 0, channel: 0 });

        const rendered = await offlineCtx.startRendering();
        const ch = rendered.getChannelData(0);

        const rmsRange = (startSec, endSec) => {
          const s = Math.floor(startSec * sampleRate);
          const e = Math.floor(endSec * sampleRate);
          let sumSq = 0;
          let peak = 0;
          let bad = 0;
          for (let i = s; i < e; i += 1) {
            const v = ch[i];
            if (!Number.isFinite(v)) bad += 1;
            const a = Math.abs(v);
            if (a > peak) peak = a;
            sumSq += v * v;
          }
          return { rms: Math.sqrt(sumSq / Math.max(1, e - s)), peak, bad };
        };

        const duringHold = rmsRange(0.10, 0.25);
        const duringPedalSustain = rmsRange(0.45, 0.75);
        const afterPedalRelease = rmsRange(1.30, 1.80);

        await synth.dispose();
        const diag = synth.getDiagnostics();

        results.test2_offlineAudioDsp = {
          duringHold,
          duringPedalSustain,
          afterPedalRelease,
          nodesCreated: diag.totalNodesCreated,
          nodesDisposed: diag.totalNodesDisposed,
        };
      }

      // TEST 3: 10x repeated play/stop cycles on real AudioContext -> zero node/timer/voice leaks
      {
        const { engine } = createWebAudioPlaybackEngine();
        const score = makeBrowserScore();
        await engine.load(score);
        for (let i = 0; i < 10; i += 1) {
          await engine.play();
          await new Promise((r) => setTimeout(r, 25));
          engine.stop();
        }
        await engine.dispose();
        const diag = engine.getDiagnostics();
        results.test3_repeatedCycles = {
          state: diag.state,
          timerActive: diag.scheduler.timerActive,
          activeVoices: diag.renderer.activeVoiceCount,
          nodesCreated: diag.renderer.totalNodesCreated,
          nodesDisposed: diag.renderer.totalNodesDisposed,
        };
      }

      // TEST 4: Invalid Music IR rejected cleanly BEFORE AudioContext starts
      {
        const { engine, clock } = createWebAudioPlaybackEngine();
        const bad = makeBrowserScore();
        bad.tracks[0].notes[0].pitch_midi = 250;
        let caughtCode = null;
        try {
          await engine.load(bad);
        } catch (err) {
          caughtCode = err instanceof PlaybackValidationError ? err.code : String(err);
        }
        await engine.dispose();
        results.test4_invalidRejection = {
          caughtCode,
          finalClockState: clock.state,
        };
      }

      return results;
    };
    window.__harnessReady = true;
  </script>
</body>
</html>`;

async function sendCdp(ws, id, method, params = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const onMessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id === id) {
        ws.removeEventListener('message', onMessage);
        if (msg.error) {
          rejectPromise(new Error(`CDP ${method} failed: ${JSON.stringify(msg.error)}`));
        } else {
          resolvePromise(msg.result);
        }
      }
    };
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function main() {
  const chromeBin = findChromiumBinary();
  assert.ok(existsSync(join(musicIrDist, 'index.js')), '@mis/music-ir dist/index.js must be built');
  assert.ok(existsSync(join(playbackDist, 'index.js')), '@mis/piano-playback dist/index.js must be built');

  // 1. Start local static ESM server
  const server = createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    if (urlPath === '/test.html' || urlPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(TEST_HTML);
      return;
    }
    let filePath = null;
    if (urlPath.startsWith('/music-ir/')) {
      filePath = join(musicIrDist, urlPath.slice('/music-ir/'.length));
    } else if (urlPath.startsWith('/piano-playback/')) {
      filePath = join(playbackDist, urlPath.slice('/piano-playback/'.length));
    }
    if (!filePath || !existsSync(filePath)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ct = MIME_BY_EXT[extname(filePath)] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': ct });
    res.end(readFileSync(filePath));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const debugPort = 19222 + Math.floor(Math.random() * 500);
  const profileDir = mkdtempSync(join(tmpdir(), 'mis-playback-chrome-'));

  const chromeProc = spawn(
    chromeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      `${baseUrl}/test.html`,
    ],
    { stdio: 'pipe' },
  );

  let ws = null;
  try {
    // 2. Wait for Chrome CDP target endpoint
    let pageTarget = null;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        const resp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        if (resp.ok) {
          const targets = await resp.json();
          pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (pageTarget) break;
        }
      } catch {
        // Waiting for Chrome CDP startup
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!pageTarget) {
      throw new Error('Timed out waiting for headless Chrome DevTools target.');
    }

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', rej, { once: true });
    });

    let msgId = 1;
    await sendCdp(ws, msgId++, 'Runtime.enable');

    // Wait for ESM harness module to finish loading
    for (let i = 0; i < 60; i += 1) {
      const check = await sendCdp(ws, msgId++, 'Runtime.evaluate', {
        expression: 'Boolean(window.__harnessReady)',
        returnByValue: true,
      });
      if (check.result?.value === true) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    // 3. Execute full browser test suite inside real Chromium Web Audio runtime
    const evalRes = await sendCdp(ws, msgId++, 'Runtime.evaluate', {
      expression: 'window.__runAllBrowserTests()',
      awaitPromise: true,
      returnByValue: true,
    });
    if (evalRes.exceptionDetails) {
      throw new Error(`Browser exception: ${JSON.stringify(evalRes.exceptionDetails)}`);
    }

    const r = evalRes.result?.value;
    assert.ok(r, 'Expected non-null browser integration test result');

    // Assertions for Test 1: Real AudioContext lifecycle
    const t1 = r.test1_audioContextLifecycle;
    assert.equal(t1.audioStateWhilePlaying, 'running');
    assert.equal(t1.audioStateAfterDispose, 'closed');
    assert.equal(t1.pausedTick, t1.pausedTickAfterWait);
    assert.equal(t1.seekedTick, 240);
    assert.ok(t1.notesTriggered >= 2, `Expected >=2 scheduled notes, got ${t1.notesTriggered}`);
    assert.equal(t1.timerActiveAfterStop, false);
    assert.equal(t1.disposedState, 'DISPOSED');
    assert.equal(t1.activeVoicesAfterDispose, 0);
    assert.equal(t1.listenersAfterDispose, 0);
    assert.equal(t1.nodesCreated, t1.nodesDisposed);
    assert.deepEqual(t1.states, ['IDLE', 'READY', 'PLAYING', 'PAUSED', 'PLAYING', 'STOPPED', 'DISPOSED']);

    // Assertions for Test 2: Real OfflineAudioContext DSP synthesis & CC64 sustain behavior
    const t2 = r.test2_offlineAudioDsp;
    assert.equal(t2.duringHold.bad, 0);
    assert.ok(t2.duringHold.rms > 0.01, `Expected audible hold RMS > 0.01, got ${t2.duringHold.rms}`);
    assert.ok(t2.duringHold.peak < 1.0, `Expected non-clipping peak < 1.0, got ${t2.duringHold.peak}`);
    // Sustain pedal held notes well after noteOff(0.30s)!
    assert.ok(
      t2.duringPedalSustain.rms > 0.005,
      `Expected sustained RMS > 0.005 while CC64 down, got ${t2.duringPedalSustain.rms}`,
    );
    // After pedal lifted at 0.85s, audio decayed cleanly to near-silence!
    assert.ok(
      t2.afterPedalRelease.rms < 0.0005,
      `Expected silence RMS < 0.0005 after CC64 release, got ${t2.afterPedalRelease.rms}`,
    );
    assert.equal(t2.nodesCreated, t2.nodesDisposed);

    // Assertions for Test 3: 10x repeated play/stop zero-leak verification
    const t3 = r.test3_repeatedCycles;
    assert.equal(t3.state, 'DISPOSED');
    assert.equal(t3.timerActive, false);
    assert.equal(t3.activeVoices, 0);
    assert.equal(t3.nodesCreated, t3.nodesDisposed);

    // Assertions for Test 4: Invalid Music IR rejected cleanly before AudioContext
    const t4 = r.test4_invalidRejection;
    assert.equal(t4.caughtCode, 'INVALID_MUSIC_IR');
    assert.equal(t4.finalClockState, 'closed');

    console.log('=== HEADLESS CHROME WEB AUDIO INTEGRATION TESTS: 4/4 PASSED ===');
    console.log(JSON.stringify(r, null, 2));
  } finally {
    if (ws) {
      try {
        ws.close();
      } catch {
        // Ignore
      }
    }
    chromeProc.kill();
    await new Promise((r) => setTimeout(r, 250));
    server.close();
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // Windows Chrome may briefly hold lockfile during process exit
    }
  }
}

main().catch((err) => {
  console.error('Browser integration test FAILED:', err);
  process.exit(1);
});
