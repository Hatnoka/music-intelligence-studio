/**
 * Real Headless Chromium (CDP) Browser Integration Test for Phase 05.6 Acoustic Piano Sample Renderer.
 *
 * Zero external Playwright dependency and zero CI audio hardware dependency:
 * - Serves compiled ESM builds + real MIS-generated RIFF/PCM 16-bit WAV samples over local HTTP
 *   with strict CORS & immutable Cache-Control headers.
 * - Verifies inside REAL Chromium:
 *   1. Real `fetch()` -> Web Crypto `SHA-256` -> real `OfflineAudioContext.decodeAudioData()` ->
 *      `SamplePianoRenderer` (`AudioBufferSourceNode` pitch shifting + 3 velocity layers pp/mf/ff +
 *      MIDI CC64 sustain pedal + damper release + real 44.1 kHz PCM RMS/peak DSP + zero node leaks).
 *   2. Real Cold vs Warm loading + real browser `window.caches` (`BrowserCacheApiSampleStorage`)
 *      persistence across fresh cache instance + `sampleVersion` `'1.0.0' -> '2.0.0'` invalidation
 *      (and proves zero usage of `localStorage` / `sessionStorage`).
 *   3. Tampered sample bytes rejected by real Web Crypto SHA-256 BEFORE `decodeAudioData()` ->
 *      explicit degraded fallback to `WebAudioPianoSynthesizer` with `healthChange` diagnostics +
 *      non-zero fallback PCM waveform + zero node leaks.
 *   4. Live Chromium `AudioContext` repeated play/stop cycles via `createSampleBackedPlaybackEngine`
 *      -> exact `nodesCreated === nodesDisposed`, `activeVoices === 0`, `pinnedCount === 0`.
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
  throw new Error('No Chromium/Chrome/Edge binary found for sample browser integration test.');
}

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
};

const TEST_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>MIS Phase 05.6 Acoustic Sample Renderer Browser Harness</title>
  <script type="importmap">
    {
      "imports": {
        "@mis/music-ir": "/music-ir/index.js",
        "@mis/piano-playback": "/piano-playback/index.js",
        "@mis/piano-playback/testing": "/piano-playback/testing/index.js"
      }
    }
  </script>
</head>
<body>
  <script type="module">
    import { createEmptyPianoScore, synchronizeDerivedSeconds } from '@mis/music-ir';
    import {
      BrowserCacheApiSampleStorage,
      PianoSampleCache,
      PianoSampleLoader,
      SamplePianoRenderer,
      WebAudioPianoSynthesizer,
      WebAudioSampleGraphAdapter,
      createSampleBackedPlaybackEngine,
    } from '@mis/piano-playback';

    function makeSmallScore() {
      const doc = createEmptyPianoScore({
        scoreId: 'sample-browser-score',
        workspaceId: 'ws-browser',
        projectId: 'proj-browser',
        title: 'Sample Browser Integration Piece',
        ppq: 480,
      });
      doc.tracks[0].notes = [
        { note_id: 'n_pp', pitch_midi: 60, onset_ticks: 0, duration_ticks: 240, onset_seconds: null, duration_seconds: null, velocity: 28, release_velocity: null, confidence: 0.95, source_note_id: 's1', source_segment_id: 'seg0' },
        { note_id: 'n_mf', pitch_midi: 61, onset_ticks: 240, duration_ticks: 240, onset_seconds: null, duration_seconds: null, velocity: 78, release_velocity: null, confidence: 0.95, source_note_id: 's2', source_segment_id: 'seg0' },
        { note_id: 'n_ff', pitch_midi: 64, onset_ticks: 480, duration_ticks: 240, onset_seconds: null, duration_seconds: null, velocity: 120, release_velocity: null, confidence: 0.95, source_note_id: 's3', source_segment_id: 'seg0' },
      ];
      doc.duration_ticks = 960;
      return synchronizeDerivedSeconds(doc);
    }

    window.__runSampleBrowserTests = async () => {
      const origin = window.location.origin;
      const manifestV1 = await (await fetch(origin + '/fixtures/manifest-v1.json')).json();
      const manifestV2 = await (await fetch(origin + '/fixtures/manifest-v2.json')).json();
      const manifestTampered = await (await fetch(origin + '/fixtures/manifest-tampered.json')).json();

      const urlPolicy = {
        allowedOrigins: [origin],
        allowRelativeSameOrigin: false,
        allowInsecureLocalhostForTesting: true,
      };

      const results = {};

      // TEST 1: Real fetch -> Web Crypto SHA-256 -> OfflineAudioContext decode + 3 velocity layers + CC64 sustain + DSP RMS
      {
        const sampleRate = 44100;
        const offlineCtx = new OfflineAudioContext(1, Math.floor(sampleRate * 2.6), sampleRate);
        const graph = new WebAudioSampleGraphAdapter(offlineCtx);
        const synthFallback = new WebAudioPianoSynthesizer(offlineCtx);

        const renderer = new SamplePianoRenderer({
          manifest: manifestV1,
          urlPolicy,
          graph,
          fallbackRenderer: synthFallback,
          loaderOptions: {
            decodeImpl: (bytes) => offlineCtx.decodeAudioData(bytes),
            maxConcurrentLoads: 4,
          },
          voiceOptions: { maxPolyphony: 64 },
        });

        await renderer.initialize();
        const tCold0 = performance.now();
        const preRes = await renderer.preloadMidiRange(60, 64);
        const coldPreloadMs = performance.now() - tCold0;

        // Play pp (0.05..0.30s), mf (0.45..0.70s), ff with pitch-shift +1 semitone (0.85..1.10s) + CC64 sustain until 1.75s!
        renderer.noteOn({ audioTime: 0.05, tick: 0, trackId: 't0', noteId: 'b_pp', midiPitch: 60, rawVelocity: 24, resolvedVelocity: 24, velocitySource: 'music_ir', channel: 0 });
        renderer.noteOff({ audioTime: 0.25, tick: 240, trackId: 't0', noteId: 'b_pp', midiPitch: 60, releaseVelocity: null, channel: 0 });

        renderer.noteOn({ audioTime: 0.45, tick: 480, trackId: 't0', noteId: 'b_mf', midiPitch: 60, rawVelocity: 76, resolvedVelocity: 76, velocitySource: 'music_ir', channel: 0 });
        renderer.noteOff({ audioTime: 0.65, tick: 720, trackId: 't0', noteId: 'b_mf', midiPitch: 60, releaseVelocity: null, channel: 0 });

        renderer.controlChange({ audioTime: 0.80, tick: 800, trackId: 't0', controlType: 'sustain_pedal', controllerNumber: 64, value: 127, channel: 0 });
        renderer.noteOn({ audioTime: 0.85, tick: 840, trackId: 't0', noteId: 'b_ff', midiPitch: 61, rawVelocity: 122, resolvedVelocity: 122, velocitySource: 'music_ir', channel: 0 });
        renderer.noteOff({ audioTime: 1.05, tick: 1000, trackId: 't0', noteId: 'b_ff', midiPitch: 61, releaseVelocity: null, channel: 0 });
        renderer.controlChange({ audioTime: 1.65, tick: 1600, trackId: 't0', controlType: 'sustain_pedal', controllerNumber: 64, value: 0, channel: 0 });

        const rendered = await offlineCtx.startRendering();
        const ch = rendered.getChannelData(0);

        const rmsWindow = (sSec, eSec) => {
          const s = Math.floor(sSec * sampleRate);
          const e = Math.floor(eSec * sampleRate);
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

        const ppWin = rmsWindow(0.06, 0.22);
        const mfWin = rmsWindow(0.46, 0.62);
        const ffWin = rmsWindow(0.86, 1.02);
        const sustainWin = rmsWindow(1.18, 1.55);
        const afterReleaseWin = rmsWindow(2.10, 2.50);

        await renderer.dispose();
        const diag = renderer.getDiagnostics();

        results.test1_realSampleDsp = {
          loadedZones: preRes.loadedZoneIds.length,
          failedZones: preRes.failedZoneIds.length,
          coldPreloadMs,
          ppWin,
          mfWin,
          ffWin,
          sustainWin,
          afterReleaseWin,
          sampleNotesPlayed: diag.sampleDiagnostics.sampleNotesPlayed,
          fallbackNotesPlayed: diag.sampleDiagnostics.fallbackNotesPlayed,
          hasMultiVelocityLayers: diag.sampleDiagnostics.hasMultiVelocityLayers,
          nodesCreated: diag.totalNodesCreated,
          nodesDisposed: diag.totalNodesDisposed,
          pinnedCount: diag.sampleDiagnostics.cache.pinnedCount,
        };
      }

      // TEST 2: Real Browser Cache API persistence, warm reload, version invalidation & zero localStorage writes
      {
        const lsBefore = window.localStorage.length;
        const ssBefore = window.sessionStorage.length;
        const persist = new BrowserCacheApiSampleStorage('mis-piano-samples-test-v1');
        const decodeCtx = new OfflineAudioContext(1, 22050, 22050);

        let networkCalls = 0;
        const countingFetch = (url, init) => {
          networkCalls += 1;
          return fetch(url, init);
        };

        const cache1 = new PianoSampleCache();
        const loader1 = new PianoSampleLoader(manifestV1, cache1, {
          urlPolicy,
          fetchImpl: countingFetch,
          decodeImpl: (b) => decodeCtx.decodeAudioData(b),
          persistentStorage: persist,
        });
        const z0 = manifestV1.zones[0];
        const tCold0 = performance.now();
        await loader1.loadZone(z0);
        const coldMs = performance.now() - tCold0;
        const fetchesAfterCold = networkCalls;

        // Warm memory hit
        const tWarmMem0 = performance.now();
        await loader1.loadZone(z0);
        const warmMemMs = performance.now() - tWarmMem0;
        const fetchesAfterWarmMem = networkCalls;

        // Allow async Cache API put to settle
        await new Promise((r) => setTimeout(r, 80));

        // Fresh in-memory cache -> loads directly from Browser Cache API with ZERO network fetch!
        const cache2 = new PianoSampleCache();
        const loader2 = new PianoSampleLoader(manifestV1, cache2, {
          urlPolicy,
          fetchImpl: countingFetch,
          decodeImpl: (b) => decodeCtx.decodeAudioData(b),
          persistentStorage: persist,
        });
        const tWarmPersist0 = performance.now();
        await loader2.loadZone(z0);
        const warmPersistMs = performance.now() - tWarmPersist0;
        const fetchesAfterWarmPersist = networkCalls;

        // Version upgrade 1.0.0 -> 2.0.0 invalidates stale Cache API + memory cache entries
        const loaderV2 = new PianoSampleLoader(manifestV2, cache2, {
          urlPolicy,
          fetchImpl: countingFetch,
          decodeImpl: (b) => decodeCtx.decodeAudioData(b),
          persistentStorage: persist,
        });
        await new Promise((r) => setTimeout(r, 80));
        const versionInvalidations = cache2.getDiagnostics().versionInvalidations;
        await loaderV2.loadZone(manifestV2.zones[0]);
        const fetchesAfterV2 = networkCalls;

        loader1.dispose();
        loader2.dispose();
        loaderV2.dispose();
        await window.caches.delete('mis-piano-samples-test-v1');

        results.test2_cacheApiAndVersioning = {
          coldMs,
          warmMemMs,
          warmPersistMs,
          fetchesAfterCold,
          fetchesAfterWarmMem,
          fetchesAfterWarmPersist,
          fetchesAfterV2,
          versionInvalidations,
          localStorageDelta: window.localStorage.length - lsBefore,
          sessionStorageDelta: window.sessionStorage.length - ssBefore,
        };
      }

      // TEST 3: Tampered SHA-256 sample rejected by Web Crypto -> explicit fallback to WebAudioPianoSynthesizer
      {
        const sampleRate = 44100;
        const offlineCtx = new OfflineAudioContext(1, sampleRate, sampleRate);
        const graph = new WebAudioSampleGraphAdapter(offlineCtx);
        const synthFallback = new WebAudioPianoSynthesizer(offlineCtx);
        const healthHistory = [];

        const renderer = new SamplePianoRenderer({
          manifest: manifestTampered,
          urlPolicy,
          graph,
          fallbackRenderer: synthFallback,
          fallbackMode: 'fallback_on_error',
          fallbackFailureThreshold: 1,
          loaderOptions: {
            decodeImpl: (b) => offlineCtx.decodeAudioData(b),
            maxRetries: 0,
          },
          onHealthChange: (e) => healthHistory.push({ status: e.status, fallbackActive: e.fallbackActive, code: e.reasonCode }),
        });

        const pre = await renderer.preloadMidiRange(60, 60);
        renderer.noteOn({ audioTime: 0.05, tick: 0, trackId: 't0', noteId: 'fb_c4', midiPitch: 60, rawVelocity: 88, resolvedVelocity: 88, velocitySource: 'music_ir', channel: 0 });
        renderer.noteOff({ audioTime: 0.40, tick: 240, trackId: 't0', noteId: 'fb_c4', midiPitch: 60, releaseVelocity: null, channel: 0 });

        const rendered = await offlineCtx.startRendering();
        const ch = rendered.getChannelData(0);
        let sumSq = 0;
        for (let i = Math.floor(0.08 * sampleRate); i < Math.floor(0.35 * sampleRate); i += 1) {
          sumSq += ch[i] * ch[i];
        }
        const fallbackRms = Math.sqrt(sumSq / Math.floor(0.27 * sampleRate));

        await renderer.dispose();
        const diag = renderer.getDiagnostics();

        results.test3_tamperedFallback = {
          loadedZones: pre.loadedZoneIds.length,
          failedZones: pre.failedZoneIds.length,
          checksumFailures: diag.sampleDiagnostics.loader.totalChecksumFailures,
          fallbackActive: diag.sampleDiagnostics.fallbackActive,
          fallbackNotesPlayed: diag.sampleDiagnostics.fallbackNotesPlayed,
          fallbackRms,
          healthHistory,
          nodesCreated: diag.totalNodesCreated,
          nodesDisposed: diag.totalNodesDisposed,
        };
      }

      // TEST 4: Live Chromium AudioContext repeated play/stop cycles via createSampleBackedPlaybackEngine -> zero leaks
      {
        const { adapter, engine, clock, renderer } = createSampleBackedPlaybackEngine({
          manifest: manifestV1,
          urlPolicy,
          cacheOptions: { maxCacheBytes: 16 * 1024 * 1024 },
          voiceOptions: { maxPolyphony: 32 },
        });

        const score = makeSmallScore();
        const loadRes = await adapter.loadScore(score);
        let audioStateWhilePlaying = null;

        for (let i = 0; i < 5; i += 1) {
          await engine.play();
          if (i === 0) audioStateWhilePlaying = clock.state;
          await new Promise((r) => setTimeout(r, 25));
          engine.stop();
        }

        await adapter.dispose();
        const diag = renderer.getDiagnostics();

        results.test4_liveCyclesZeroLeaks = {
          loadedZones: loadRes.loadedZoneIds.length,
          audioStateWhilePlaying,
          audioStateAfterDispose: clock.state,
          engineState: engine.getPlaybackState(),
          activeVoices: diag.activeVoiceCount,
          nodesCreated: diag.totalNodesCreated,
          nodesDisposed: diag.totalNodesDisposed,
          pinnedCount: diag.sampleDiagnostics.cache.pinnedCount,
        };
      }

      return results;
    };

    window.__sampleHarnessReady = true;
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

  // Dynamically import our own compiled deterministic WAV test pack generator
  const { generateTestPianoSamplePack } = await import('../dist/testing/test-sample-pack.js');

  let baseUrl = '';
  let packV1 = null;
  let packV2 = null;
  let packTampered = null;

  // 1. Start local CORS-enabled static + fixture HTTP server
  const server = createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=31536000, immutable',
    };

    if (urlPath === '/test.html' || urlPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(TEST_HTML);
      return;
    }

    if (urlPath === '/fixtures/manifest-v1.json') {
      res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(packV1.manifest));
      return;
    }
    if (urlPath === '/fixtures/manifest-v2.json') {
      res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(packV2.manifest));
      return;
    }
    if (urlPath === '/fixtures/manifest-tampered.json') {
      res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(packTampered.manifest));
      return;
    }

    // Serve generated WAV fixtures
    const relKey = urlPath.startsWith('/') ? urlPath.slice(1) : urlPath;
    if (packV1?.filesByAssetKey.has(relKey)) {
      res.writeHead(200, { ...corsHeaders, 'Content-Type': 'audio/wav' });
      res.end(Buffer.from(packV1.filesByAssetKey.get(relKey)));
      return;
    }
    if (packV2?.filesByAssetKey.has(relKey)) {
      res.writeHead(200, { ...corsHeaders, 'Content-Type': 'audio/wav' });
      res.end(Buffer.from(packV2.filesByAssetKey.get(relKey)));
      return;
    }
    if (packTampered?.filesByAssetKey.has(relKey)) {
      // Deliberately flip 1 byte in transit to test real Web Crypto SHA-256 rejection!
      const corrupted = Buffer.from(packTampered.filesByAssetKey.get(relKey));
      corrupted[44] ^= 0xff;
      res.writeHead(200, { ...corsHeaders, 'Content-Type': 'audio/wav' });
      res.end(corrupted);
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
  baseUrl = `http://127.0.0.1:${addr.port}`;

  // Generate deterministic 3-layer test WAV packs bound to ephemeral localhost server
  packV1 = await generateTestPianoSamplePack({
    baseUrl,
    manifestId: 'mis-browser-grand',
    sampleVersion: '1.0.0',
    roots: [60, 63, 66],
    velocityLayers: 'three',
    durationSeconds: 0.9,
    sampleRate: 44100,
  });
  packV2 = await generateTestPianoSamplePack({
    baseUrl,
    manifestId: 'mis-browser-grand',
    sampleVersion: '2.0.0',
    roots: [60, 63, 66],
    velocityLayers: 'three',
    durationSeconds: 0.5,
    sampleRate: 44100,
  });
  packTampered = await generateTestPianoSamplePack({
    baseUrl,
    manifestId: 'mis-browser-tampered',
    sampleVersion: '1.0.0',
    roots: [60],
    velocityLayers: 'single',
    durationSeconds: 0.3,
    sampleRate: 44100,
  });

  const debugPort = 19722 + Math.floor(Math.random() * 500);
  const profileDir = mkdtempSync(join(tmpdir(), 'mis-sample-chrome-'));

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

    for (let i = 0; i < 60; i += 1) {
      const check = await sendCdp(ws, msgId++, 'Runtime.evaluate', {
        expression: 'Boolean(window.__sampleHarnessReady)',
        returnByValue: true,
      });
      if (check.result?.value === true) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const evalRes = await sendCdp(ws, msgId++, 'Runtime.evaluate', {
      expression: 'window.__runSampleBrowserTests()',
      awaitPromise: true,
      returnByValue: true,
    });
    if (evalRes.exceptionDetails) {
      throw new Error(`Browser exception: ${JSON.stringify(evalRes.exceptionDetails)}`);
    }

    const r = evalRes.result?.value;
    assert.ok(r, 'Expected non-null browser sample test result');

    // Assertions: Test 1 (Real sample decode + velocity layers + CC64 sustain + DSP)
    const t1 = r.test1_realSampleDsp;
    assert.equal(t1.failedZones, 0);
    assert.ok(t1.loadedZones >= 3);
    assert.equal(t1.hasMultiVelocityLayers, true);
    assert.equal(t1.sampleNotesPlayed, 3);
    assert.equal(t1.fallbackNotesPlayed, 0);
    assert.equal(t1.ppWin.bad, 0);
    assert.equal(t1.mfWin.bad, 0);
    assert.equal(t1.ffWin.bad, 0);
    assert.ok(t1.ppWin.rms > 0.01, `Expected audible pp RMS > 0.01, got ${t1.ppWin.rms}`);
    assert.ok(t1.mfWin.rms > t1.ppWin.rms, `Expected mf RMS (${t1.mfWin.rms}) > pp RMS (${t1.ppWin.rms})`);
    assert.ok(t1.ffWin.rms > t1.mfWin.rms, `Expected ff RMS (${t1.ffWin.rms}) > mf RMS (${t1.mfWin.rms})`);
    assert.ok(t1.sustainWin.rms > 0.005, `Expected sustained RMS > 0.005 while CC64 held, got ${t1.sustainWin.rms}`);
    assert.ok(t1.afterReleaseWin.rms < 0.0005, `Expected silent RMS < 0.0005 after CC64 lift, got ${t1.afterReleaseWin.rms}`);
    assert.equal(t1.nodesCreated, t1.nodesDisposed);
    assert.equal(t1.pinnedCount, 0);

    // Assertions: Test 2 (Cache API persistence + warm zero-fetch + version invalidation + zero localStorage)
    const t2 = r.test2_cacheApiAndVersioning;
    assert.equal(t2.fetchesAfterCold, 1);
    assert.equal(t2.fetchesAfterWarmMem, 1);
    assert.equal(t2.fetchesAfterWarmPersist, 1, 'Expected Cache API hit with 0 additional HTTP fetches');
    assert.equal(t2.versionInvalidations, 1);
    assert.equal(t2.fetchesAfterV2, 2);
    assert.equal(t2.localStorageDelta, 0);
    assert.equal(t2.sessionStorageDelta, 0);

    // Assertions: Test 3 (Tampered SHA-256 rejected -> explicit fallback to WebAudioPianoSynthesizer)
    const t3 = r.test3_tamperedFallback;
    assert.equal(t3.loadedZones, 0);
    assert.equal(t3.failedZones, 1);
    assert.equal(t3.checksumFailures, 1);
    assert.equal(t3.fallbackActive, true);
    assert.equal(t3.fallbackNotesPlayed, 1);
    assert.ok(t3.fallbackRms > 0.01, `Expected audible fallback synth RMS > 0.01, got ${t3.fallbackRms}`);
    assert.equal(t3.nodesCreated, t3.nodesDisposed);

    // Assertions: Test 4 (Live AudioContext 5x play/stop zero leaks)
    const t4 = r.test4_liveCyclesZeroLeaks;
    assert.equal(t4.audioStateWhilePlaying, 'running');
    assert.equal(t4.audioStateAfterDispose, 'closed');
    assert.equal(t4.engineState, 'DISPOSED');
    assert.equal(t4.activeVoices, 0);
    assert.equal(t4.nodesCreated, t4.nodesDisposed);
    assert.equal(t4.pinnedCount, 0);

    console.log('=== PHASE 05.6 HEADLESS CHROME SAMPLE RENDERER INTEGRATION TESTS: 4/4 PASSED ===');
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
      // Ignore Windows Chrome temp lock
    }
  }
}

main().catch((err) => {
  console.error('Sample browser integration test FAILED:', err);
  process.exit(1);
});
