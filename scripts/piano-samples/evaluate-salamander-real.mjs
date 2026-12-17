/**
 * Phase 05.7 — Real Salamander Grand Piano V3 Headless Chromium Verification,
 * Dual-Codec Decode Benchmark, 12-Piece Acoustic Signal Analysis & Human Listening WAV Export.
 *
 * Uses REAL transcoded Yamaha C5 Salamander Grand Piano V3 samples from
 * `.local-assets/salamander-grand-v3/cdn/` (90 Opus/OGG + 90 M4A/AAC) — ZERO procedural fixtures!
 *
 * Outputs:
 * - `.local-assets/salamander-grand-v3/real-browser-evaluation.json` (exact metrics & timings)
 * - `.local-assets/salamander-grand-v3/listening-renders/01_*.wav .. 12_*.wav` (real rendered stereo
 *   48 kHz WAVs of all 12 reference pieces for controlled human listening evaluation!)
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const MUSIC_IR_DIST = join(REPO_ROOT, 'packages/music-ir/dist');
const PLAYBACK_DIST = join(REPO_ROOT, 'packages/piano-playback/dist');
const MANIFEST_DIR = join(REPO_ROOT, 'packages/piano-playback/manifests');
const CDN_ROOT = join(REPO_ROOT, '.local-assets/salamander-grand-v3/cdn');
const RENDER_OUT_DIR = join(REPO_ROOT, '.local-assets/salamander-grand-v3/listening-renders');

function findChromiumBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error('No Chromium/Chrome binary found.');
}

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
};

const HARNESS_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>MIS Phase 05.7 Real Salamander Grand Piano V3 Chromium Benchmark</title>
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
    import {
      BrowserCacheApiSampleStorage,
      PianoPlaybackEngine,
      PianoSampleCache,
      PianoSampleLoader,
      PianoSampleSchedulerAdapter,
      SamplePianoRenderer,
      WebAudioClockAdapter,
      WebAudioPianoSynthesizer,
      WebAudioSampleGraphAdapter,
      bindManifestToCdnOrigin,
      detectBrowserAudioCodecCapabilities,
      selectCompatibleSampleManifest,
    } from '@mis/piano-playback';
    import {
      FakeAudioClock,
      createAcousticListeningReferencePieces,
    } from '@mis/piano-playback/testing';

    function encodeStereo16Wav(left, right, sampleRate) {
      const frames = left.length;
      const dataSize = frames * 4;
      const buf = new ArrayBuffer(44 + dataSize);
      const view = new DataView(buf);
      const ws = (o, s) => { for (let i = 0; i < s.length; i += 1) view.setUint8(o + i, s.charCodeAt(i)); };
      ws(0, 'RIFF');
      view.setUint32(4, 36 + dataSize, true);
      ws(8, 'WAVE');
      ws(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 2, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * 4, true);
      view.setUint16(32, 4, true);
      view.setUint16(34, 16, true);
      ws(36, 'data');
      view.setUint32(40, dataSize, true);
      let off = 44;
      for (let i = 0; i < frames; i += 1) {
        const l = Math.max(-1, Math.min(1, left[i]));
        const r = Math.max(-1, Math.min(1, right[i]));
        view.setInt16(off, Math.round(l * 32767), true);
        view.setInt16(off + 2, Math.round(r * 32767), true);
        off += 4;
      }
      return buf;
    }

    function analyzeStereoBuffer(audioBuffer) {
      const sr = audioBuffer.sampleRate;
      const L = audioBuffer.getChannelData(0);
      const R = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : L;
      let sumSq = 0;
      let sumDc = 0;
      let peak = 0;
      let clipped = 0;
      let bad = 0;
      for (let i = 0; i < L.length; i += 1) {
        const a = L[i];
        const b = R[i];
        if (!Number.isFinite(a) || !Number.isFinite(b)) { bad += 1; continue; }
        const aa = Math.abs(a);
        const ab = Math.abs(b);
        if (aa > peak) peak = aa;
        if (ab > peak) peak = ab;
        if (aa >= 0.999 || ab >= 0.999) clipped += 1;
        sumSq += 0.5 * (a * a + b * b);
        sumDc += 0.5 * (a + b);
      }
      const rms = Math.sqrt(sumSq / Math.max(1, L.length));
      const rmsDb = rms > 1e-9 ? 20 * Math.log10(rms) : -120;
      const peakDb = peak > 1e-9 ? 20 * Math.log10(peak) : -120;

      // Tail RMS (final 0.5s window)
      const tailStart = Math.max(0, L.length - Math.floor(sr * 0.5));
      let tailSq = 0;
      for (let i = tailStart; i < L.length; i += 1) {
        tailSq += 0.5 * (L[i] * L[i] + R[i] * R[i]);
      }
      const tailRms = Math.sqrt(tailSq / Math.max(1, L.length - tailStart));
      const tailRmsDb = tailRms > 1e-9 ? 20 * Math.log10(tailRms) : -120;

      return {
        durationSec: Number((L.length / sr).toFixed(2)),
        sampleRate: sr,
        channels: audioBuffer.numberOfChannels,
        rms: Number(rms.toFixed(5)),
        rmsDb: Number(rmsDb.toFixed(2)),
        peak: Number(peak.toFixed(5)),
        peakDb: Number(peakDb.toFixed(2)),
        tailRmsDb: Number(tailRmsDb.toFixed(2)),
        dcOffset: Number((sumDc / Math.max(1, L.length)).toFixed(6)),
        clippedSamples: clipped,
        nonFiniteSamples: bad,
      };
    }

    window.__runRealSalamanderEval = async () => {
      const origin = window.location.origin;
      const urlPolicy = {
        allowedOrigins: [origin],
        allowRelativeSameOrigin: false,
        allowInsecureLocalhostForTesting: true,
      };

      const rawOpus = await (await fetch(origin + '/manifests/salamander-grand-v3-web-3layer.opus.manifest.json')).json();
      const rawAac = await (await fetch(origin + '/manifests/salamander-grand-v3-web-3layer.aac.manifest.json')).json();

      const opusManifest = bindManifestToCdnOrigin(rawOpus, origin, urlPolicy);
      const aacManifest = bindManifestToCdnOrigin(rawAac, origin, urlPolicy);

      const codecCaps = detectBrowserAudioCodecCapabilities();
      const selected = selectCompatibleSampleManifest({ opusManifest, aacManifest });

      // 1. Real Dual-Codec decodeAudioData() Benchmark (Opus/OGG vs M4A/AAC on 9 real Yamaha C5 samples: A0, C4, C7 × v4/v10/v15)
      const decodeBenchmark = {};
      const probeRoots = [21, 60, 96];
      const decodeCtx = new OfflineAudioContext(2, 48000, 48000);

      for (const [codecName, manifest] of [['opus', opusManifest], ['aac', aacManifest]]) {
        const probeZones = manifest.zones.filter((z) => probeRoots.includes(z.rootNote));
        const decodeTimes = [];
        const fetchTimes = [];
        let totalNetBytes = 0;
        let totalDecodedPcmBytes = 0;

        for (const z of probeZones) {
          const tF0 = performance.now();
          const resp = await fetch(z.url, { mode: 'cors', credentials: 'omit' });
          const ab = await resp.arrayBuffer();
          fetchTimes.push(performance.now() - tF0);
          totalNetBytes += ab.byteLength;

          const tD0 = performance.now();
          const decoded = await decodeCtx.decodeAudioData(ab.slice(0));
          decodeTimes.push(performance.now() - tD0);
          totalDecodedPcmBytes += decoded.numberOfChannels * decoded.length * 4;
        }
        decodeTimes.sort((a, b) => a - b);
        const avgDecode = decodeTimes.reduce((a, b) => a + b, 0) / decodeTimes.length;
        const p95Decode = decodeTimes[Math.min(decodeTimes.length - 1, Math.floor(decodeTimes.length * 0.95))];
        decodeBenchmark[codecName] = {
          samplesTested: probeZones.length,
          totalNetworkKiB: Number((totalNetBytes / 1024).toFixed(1)),
          totalDecodedPcmMiB: Number((totalDecodedPcmBytes / 1024 / 1024).toFixed(2)),
          avgFetchMs: Number((fetchTimes.reduce((a, b) => a + b, 0) / fetchTimes.length).toFixed(2)),
          avgDecodeMs: Number(avgDecode.toFixed(2)),
          p95DecodeMs: Number(p95Decode.toFixed(2)),
          maxDecodeMs: Number(decodeTimes[decodeTimes.length - 1].toFixed(2)),
        };
      }

      // 2. Real Cold vs Warm (Memory LRU + Chromium CacheStorage) on Real Salamander Opus 12-zone chord set
      const cacheApiName = 'mis-salamander-real-bench-v1';
      await window.caches.delete(cacheApiName);
      const persist = new BrowserCacheApiSampleStorage(cacheApiName);
      const desktopCache = new PianoSampleCache({ maxCacheBytes: 128 * 1024 * 1024 });

      let netFetchCount = 0;
      let netBytesTransferred = 0;
      const meteredFetch = async (url, init) => {
        netFetchCount += 1;
        const resp = await fetch(url, init);
        const ab = await resp.arrayBuffer();
        netBytesTransferred += ab.byteLength;
        return { ok: resp.ok, status: resp.status, arrayBuffer: async () => ab.slice(0) };
      };

      const desktopLoader = new PianoSampleLoader(opusManifest, desktopCache, {
        urlPolicy,
        fetchImpl: meteredFetch,
        decodeImpl: (b) => decodeCtx.decodeAudioData(b),
        persistentStorage: persist,
        maxConcurrentLoads: 6,
      });

      const tColdRange0 = performance.now();
      const rangePreload = await desktopLoader.preloadMidiRange(48, 72); // 2 full octaves × 3 layers = 27 real Yamaha C5 samples
      const coldRangeMs = performance.now() - tColdRange0;
      const coldFetches = netFetchCount;
      const coldKiB = netBytesTransferred / 1024;
      const desktopPeakPcmMiB = desktopCache.getDiagnostics().peakBytes / 1024 / 1024;

      const tWarmMem0 = performance.now();
      await desktopLoader.preloadMidiRange(48, 72);
      const warmMemMs = performance.now() - tWarmMem0;
      const fetchesAfterWarmMem = netFetchCount;

      // Allow async CacheStorage writes to settle
      await new Promise((r) => setTimeout(r, 150));

      // Fresh memory cache -> loads all 27 real Opus files from Chromium CacheStorage with 0 HTTP fetches!
      const freshMemCache = new PianoSampleCache({ maxCacheBytes: 128 * 1024 * 1024 });
      const persistLoader = new PianoSampleLoader(opusManifest, freshMemCache, {
        urlPolicy,
        fetchImpl: meteredFetch,
        decodeImpl: (b) => decodeCtx.decodeAudioData(b),
        persistentStorage: persist,
        maxConcurrentLoads: 6,
      });
      const tWarmPersist0 = performance.now();
      await persistLoader.preloadMidiRange(48, 72);
      const warmPersistMs = performance.now() - tWarmPersist0;
      const fetchesAfterWarmPersist = netFetchCount;

      // 3. Low-Spec / Mobile Memory Cap Stress (strict 24 MiB decoded PCM budget across full 88-key single-layer span)
      const mobileCache = new PianoSampleCache({ maxCacheBytes: 24 * 1024 * 1024 });
      const mobileLoader = new PianoSampleLoader(opusManifest, mobileCache, {
        urlPolicy,
        fetchImpl: fetch.bind(window),
        decodeImpl: (b) => decodeCtx.decodeAudioData(b),
        maxConcurrentLoads: 4,
      });
      await mobileLoader.preloadMidiRange(21, 108, { velocityHint: 80 });
      const mobileCacheDiag = mobileCache.getDiagnostics();

      desktopLoader.dispose();
      persistLoader.dispose();
      mobileLoader.dispose();
      await window.caches.delete(cacheApiName);

      // 4. Render ALL 12 Standardized Acoustic Listening Reference Pieces using REAL Salamander V3 Opus samples!
      // Share a 256 MiB cache during offline rendering so all 12 pieces render rapidly
      const renderCache = new PianoSampleCache({ maxCacheBytes: 320 * 1024 * 1024 });
      const pieces = createAcousticListeningReferencePieces();
      const listeningSignalReports = [];

      for (const piece of pieces) {
        const sr = 48000;
        const renderDurSec = Math.min(20, Math.max(2.0, (piece.score.duration_seconds ?? 4.0) + 1.4));
        const offlineCtx = new OfflineAudioContext(2, Math.ceil(sr * renderDurSec), sr);
        const graph = new WebAudioSampleGraphAdapter(offlineCtx);
        const fakeClock = new FakeAudioClock(0);
        const synthFallback = new WebAudioPianoSynthesizer(offlineCtx);

        const renderer = new SamplePianoRenderer({
          manifest: opusManifest,
          urlPolicy,
          graph,
          cache: renderCache,
          fallbackRenderer: synthFallback,
          voiceOptions: { maxPolyphony: 64, masterGain: 0.72 },
          loaderOptions: {
            decodeImpl: (b) => offlineCtx.decodeAudioData(b),
            maxConcurrentLoads: 6,
          },
        });
        const engine = new PianoPlaybackEngine(fakeClock, renderer, {
          scheduler: { lookaheadSeconds: 0.15, scheduleIntervalMs: 25 },
        });
        const adapter = new PianoSampleSchedulerAdapter(engine, renderer);

        const loadRes = await adapter.loadScore(piece.score);
        await engine.play();
        fakeClock.advanceBy(renderDurSec);

        const rendered = await offlineCtx.startRendering();
        const metrics = analyzeStereoBuffer(rendered);
        const diag = renderer.getDiagnostics();

        // Upload real rendered stereo 48 kHz WAV to local host for human listening archive
        const wavBuf = encodeStereo16Wav(
          rendered.getChannelData(0),
          rendered.getChannelData(1),
          sr,
        );
        await fetch(origin + '/save-render/' + encodeURIComponent(piece.id + '.wav'), {
          method: 'POST',
          body: wavBuf,
        });

        await adapter.dispose();
        const afterDispose = renderer.getDiagnostics();

        listeningSignalReports.push({
          index: piece.index,
          id: piece.id,
          title: piece.title,
          zonesUsed: loadRes.loadedZoneIds.length,
          zonesFailed: loadRes.failedZoneIds.length,
          sampleNotesPlayed: diag.sampleDiagnostics.sampleNotesPlayed,
          fallbackNotesPlayed: diag.sampleDiagnostics.fallbackNotesPlayed,
          nodesCreated: afterDispose.totalNodesCreated,
          nodesDisposed: afterDispose.totalNodesDisposed,
          metrics,
        });
      }

      // 5. Real-Sample Security Check in Browser: 1-byte tampered real Salamander Opus -> pre-decode SHA-256 rejection + synth fallback
      const tamperManifest = {
        ...opusManifest,
        zones: opusManifest.zones.slice(0, 1).map((z) => ({
          ...z,
          url: origin + '/tampered/' + z.assetKey,
        })),
      };
      const tCtx = new OfflineAudioContext(2, 48000, 48000);
      const tRenderer = new SamplePianoRenderer({
        manifest: tamperManifest,
        urlPolicy,
        graph: new WebAudioSampleGraphAdapter(tCtx),
        fallbackRenderer: new WebAudioPianoSynthesizer(tCtx),
        fallbackMode: 'fallback_on_error',
        fallbackFailureThreshold: 1,
        loaderOptions: {
          decodeImpl: (b) => tCtx.decodeAudioData(b),
          maxRetries: 0,
        },
      });
      await tRenderer.preloadMidiRange(21, 21);
      tRenderer.noteOn({
        audioTime: 0.05,
        tick: 0,
        trackId: 't0',
        noteId: 'tamper_fallback',
        midiPitch: 21,
        rawVelocity: 90,
        resolvedVelocity: 90,
        velocitySource: 'music_ir',
        channel: 0,
      });
      tRenderer.noteOff({
        audioTime: 0.45,
        tick: 240,
        trackId: 't0',
        noteId: 'tamper_fallback',
        midiPitch: 21,
        releaseVelocity: null,
        channel: 0,
      });
      const tamperRendered = await tCtx.startRendering();
      const tamperMetrics = analyzeStereoBuffer(tamperRendered);
      await tRenderer.dispose();
      const tamperDiag = tRenderer.getDiagnostics();

      return {
        userAgent: navigator.userAgent,
        codecCapabilities: codecCaps,
        selectedCodec: selected.selectedCodec,
        decodeBenchmark,
        coldWarmCacheBenchmark: {
          zonesLoaded: rangePreload.loadedZoneIds.length,
          coldRangeMs: Number(coldRangeMs.toFixed(2)),
          coldNetworkFetches: coldFetches,
          coldNetworkKiB: Number(coldKiB.toFixed(1)),
          desktopPeakDecodedPcmMiB: Number(desktopPeakPcmMiB.toFixed(2)),
          warmMemoryMs: Number(warmMemMs.toFixed(2)),
          fetchesAfterWarmMem,
          warmCacheApiMs: Number(warmPersistMs.toFixed(2)),
          fetchesAfterWarmPersist,
        },
        lowSpecMobileCap: {
          capMiB: 24,
          peakDecodedPcmMiB: Number((mobileCacheDiag.peakBytes / 1024 / 1024).toFixed(2)),
          finalDecodedPcmMiB: Number((mobileCacheDiag.currentBytes / 1024 / 1024).toFixed(2)),
          evictions: mobileCacheDiag.evictions,
          entriesRetained: mobileCacheDiag.entryCount,
        },
        listeningSignalReports,
        tamperedRealSampleSecurity: {
          checksumFailures: tamperDiag.sampleDiagnostics.loader.totalChecksumFailures,
          fallbackActive: tamperDiag.sampleDiagnostics.fallbackActive,
          fallbackNotesPlayed: tamperDiag.sampleDiagnostics.fallbackNotesPlayed,
          fallbackRmsDb: tamperMetrics.rmsDb,
          nodesCreated: tamperDiag.totalNodesCreated,
          nodesDisposed: tamperDiag.totalNodesDisposed,
        },
      };
    };

    window.__realEvalReady = true;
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
  mkdirSync(RENDER_OUT_DIR, { recursive: true });

  const server = createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=31536000, immutable',
    };

    if (req.method === 'POST' && urlPath.startsWith('/save-render/')) {
      const fileName = decodeURIComponent(urlPath.slice('/save-render/'.length)).replace(/[^a-zA-Z0-9._-]/g, '');
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        writeFileSync(join(RENDER_OUT_DIR, fileName), Buffer.concat(chunks));
        res.writeHead(200, cors);
        res.end('OK');
      });
      return;
    }

    if (urlPath === '/' || urlPath === '/eval.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(HARNESS_HTML);
      return;
    }

    if (urlPath.startsWith('/tampered/')) {
      const rel = urlPath.slice('/tampered/'.length);
      const target = join(CDN_ROOT, rel);
      if (!existsSync(target)) {
        res.writeHead(404, cors);
        res.end('Not Found');
        return;
      }
      const tampered = Buffer.from(readFileSync(target));
      tampered[Math.min(128, tampered.length - 1)] ^= 0xff;
      res.writeHead(200, { ...cors, 'Content-Type': 'audio/ogg' });
      res.end(tampered);
      return;
    }

    let filePath = null;
    if (urlPath.startsWith('/music-ir/')) {
      filePath = join(MUSIC_IR_DIST, urlPath.slice('/music-ir/'.length));
    } else if (urlPath.startsWith('/piano-playback/')) {
      filePath = join(PLAYBACK_DIST, urlPath.slice('/piano-playback/'.length));
    } else if (urlPath.startsWith('/manifests/')) {
      filePath = join(MANIFEST_DIR, urlPath.slice('/manifests/'.length));
    } else if (urlPath.startsWith('/piano/')) {
      filePath = join(CDN_ROOT, urlPath.slice(1));
    }

    if (!filePath || !existsSync(filePath)) {
      res.writeHead(404, cors);
      res.end('Not Found');
      return;
    }
    const ct = MIME_BY_EXT[extname(filePath)] ?? 'application/octet-stream';
    res.writeHead(200, { ...cors, 'Content-Type': ct });
    res.end(readFileSync(filePath));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const debugPort = 20222 + Math.floor(Math.random() * 500);
  const profileDir = mkdtempSync(join(tmpdir(), 'mis-salamander-eval-'));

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
      `${baseUrl}/eval.html`,
    ],
    { stdio: 'pipe' },
  );

  let ws = null;
  try {
    let pageTarget = null;
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      try {
        const resp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        if (resp.ok) {
          const targets = await resp.json();
          pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (pageTarget) break;
        }
      } catch {
        // Wait for Chrome CDP
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!pageTarget) throw new Error('Timed out waiting for Chrome CDP target.');

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', rej, { once: true });
    });

    let msgId = 1;
    await sendCdp(ws, msgId++, 'Runtime.enable');

    for (let i = 0; i < 60; i += 1) {
      const check = await sendCdp(ws, msgId++, 'Runtime.evaluate', {
        expression: 'Boolean(window.__realEvalReady)',
        returnByValue: true,
      });
      if (check.result?.value === true) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const evalRes = await sendCdp(ws, msgId++, 'Runtime.evaluate', {
      expression: 'window.__runRealSalamanderEval()',
      awaitPromise: true,
      returnByValue: true,
    });
    if (evalRes.exceptionDetails) {
      throw new Error(`Browser eval exception: ${JSON.stringify(evalRes.exceptionDetails)}`);
    }

    const data = evalRes.result?.value;
    assert.ok(data, 'Expected evaluation data');

    // Strict verification assertions on real Yamaha C5 Salamander results
    assert.equal(data.selectedCodec, 'opus');
    assert.equal(data.decodeBenchmark.opus.samplesTested, 9);
    assert.equal(data.decodeBenchmark.aac.samplesTested, 9);
    assert.equal(data.coldWarmCacheBenchmark.fetchesAfterWarmMem, data.coldWarmCacheBenchmark.coldNetworkFetches);
    assert.equal(data.coldWarmCacheBenchmark.fetchesAfterWarmPersist, data.coldWarmCacheBenchmark.coldNetworkFetches);
    assert.ok(data.lowSpecMobileCap.peakDecodedPcmMiB <= 24.0, 'Mobile 24 MiB cap exceeded');
    assert.ok(data.lowSpecMobileCap.evictions > 0, 'Expected LRU evictions under mobile 24 MiB cap');
    assert.equal(data.listeningSignalReports.length, 12);
    for (const rep of data.listeningSignalReports) {
      assert.equal(rep.zonesFailed, 0, `Piece ${rep.id} had failed zones`);
      assert.equal(rep.fallbackNotesPlayed, 0, `Piece ${rep.id} unexpectedly fell back`);
      assert.equal(rep.nodesCreated, rep.nodesDisposed, `Piece ${rep.id} leaked Web Audio nodes`);
      assert.equal(rep.metrics.nonFiniteSamples, 0);
      assert.ok(rep.metrics.rms > 0.001, `Piece ${rep.id} rendered silence`);
    }
    // Verify real dynamic progression: strong dynamics (08) MUST be louder than soft dynamics (07)!
    const softRep = data.listeningSignalReports.find((x) => x.id === '07_soft_dynamics_pp');
    const loudRep = data.listeningSignalReports.find((x) => x.id === '08_strong_dynamics_ff');
    assert.ok(
      loudRep.metrics.rmsDb > softRep.metrics.rmsDb + 6.0,
      `Expected ff (${loudRep.metrics.rmsDb} dB) > pp (${softRep.metrics.rmsDb} dB) by >6 dB`,
    );
    assert.equal(data.tamperedRealSampleSecurity.checksumFailures, 1);
    assert.equal(data.tamperedRealSampleSecurity.fallbackActive, true);
    assert.equal(
      data.tamperedRealSampleSecurity.nodesCreated,
      data.tamperedRealSampleSecurity.nodesDisposed,
    );

    const outJson = join(REPO_ROOT, '.local-assets/salamander-grand-v3/real-browser-evaluation.json');
    writeFileSync(outJson, JSON.stringify(data, null, 2) + '\n');

    console.log('=== PHASE 05.7 REAL SALAMANDER GRAND PIANO V3 EVALUATION PASSED ===');
    console.log(JSON.stringify(data, null, 2));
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
  console.error('[REAL_EVAL] FAILED:', err);
  process.exit(1);
});
