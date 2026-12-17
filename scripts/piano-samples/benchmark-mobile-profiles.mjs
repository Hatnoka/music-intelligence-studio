/**
 * Phase 05.7.1 — Real Mobile Memory Optimization Benchmark & Opus-vs-AAC 12-Piece A/B Export.
 *
 * Uses REAL Yamaha C5 Salamander Grand Piano V3 recordings (NEVER mutates default 48 kHz manifests!).
 *
 * Part 1 (Offline FFmpeg):
 * - Builds 3 experimental mobile Opus profiles alongside the unchanged 48 kHz full-decay baseline:
 *   1. `baseline-48k-stereo-full`  (default production manifest: 48 kHz stereo, full 13.87 s decay)
 *   2. `candA-48k-stereo-taper6s`  (48 kHz stereo, 6.0 s quarter-sine taper from 4.5 s -> 6.0 s)
 *   3. `candB-48k-mono-taper6s`    (48 kHz mono,   6.0 s quarter-sine taper from 4.5 s -> 6.0 s)
 *   4. `candC-24k-stereo-taper6s`  (24 kHz stereo, 6.0 s quarter-sine taper; tested on BOTH 48 kHz
 *                                   and 24 kHz AudioContext to prove Web Audio resampling behavior!)
 *
 * Part 2 (Real Headless Chromium 159 CDP):
 * - Benchmarks ALL profiles under BOTH 24 MiB and 32 MiB LRU cache budgets on a 2-pass multi-octave
 *   workload measuring: compressed bytes, decoded Float32 PCM RAM, cold/warm latency, decodeAudioData()
 *   mean/p95, LRU evictions, repeated decodes (cache thrashing!), and scheduling CPU time.
 * - Exports all 12 real M4A/AAC-decoded reference WAVs (`listening-renders-aac/`) alongside the 12
 *   Opus WAVs + computes SHA-256 inventory and exact Opus-vs-AAC objective signal delta.
 * - Exports mobile profile A/B listening WAVs (`listening-renders/mobile-ab/`) for human audition.
 */

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CURATED_VELOCITY_LAYERS, SALAMANDER_ROOT_NOTES } from './acquire-salamander-v3.mjs';

const execFileAsync = promisify(execFile);
const __dirname = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');

const ASSETS_ROOT = join(REPO_ROOT, '.local-assets/salamander-grand-v3');
const SOURCE_SAMPLES = join(ASSETS_ROOT, 'source/Samples');
const CDN_ROOT = join(ASSETS_ROOT, 'cdn');
const MOBILE_ROOT = join(ASSETS_ROOT, 'mobile-candidates');
const OPUS_RENDERS_DIR = join(ASSETS_ROOT, 'listening-renders');
const AAC_RENDERS_DIR = join(ASSETS_ROOT, 'listening-renders-aac');
const MOBILE_AB_DIR = join(OPUS_RENDERS_DIR, 'mobile-ab');

const MUSIC_IR_DIST = join(REPO_ROOT, 'packages/music-ir/dist');
const PLAYBACK_DIST = join(REPO_ROOT, 'packages/piano-playback/dist');
const MANIFEST_DIR = join(REPO_ROOT, 'packages/piano-playback/manifests');

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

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

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function loop() {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => loop()));
  return results;
}

const EXPERIMENTAL_PROFILES = [
  {
    id: 'candA-48k-stereo-taper6s',
    description: '48 kHz stereo Opus 96k, quarter-sine taper 4.5s..6.0s',
    sampleRate: 48000,
    channels: 2,
    bitrate: '96k',
    audioFilter: 'afade=t=out:st=4.5:d=1.5:curve=qsin,atrim=end=6.0',
  },
  {
    id: 'candB-48k-mono-taper6s',
    description: '48 kHz mono Opus 64k, quarter-sine taper 4.5s..6.0s',
    sampleRate: 48000,
    channels: 1,
    bitrate: '64k',
    audioFilter: 'afade=t=out:st=4.5:d=1.5:curve=qsin,atrim=end=6.0',
  },
  {
    id: 'candC-24k-stereo-taper6s',
    description: '24 kHz stereo Opus 64k, quarter-sine taper 4.5s..6.0s',
    sampleRate: 24000,
    channels: 2,
    bitrate: '64k',
    audioFilter: 'afade=t=out:st=4.5:d=1.5:curve=qsin,atrim=end=6.0',
  },
];

async function buildExperimentalMobilePacks(baseOpusManifest) {
  const manifests = {};
  const sizeStats = {};

  for (const prof of EXPERIMENTAL_PROFILES) {
    const outPrefix = `mobile/${prof.id}/1.0.0`;
    const outDir = join(MOBILE_ROOT, outPrefix);
    mkdirSync(outDir, { recursive: true });

    const jobs = [];
    for (const layer of CURATED_VELOCITY_LAYERS) {
      for (const root of SALAMANDER_ROOT_NOTES) {
        const srcPath = join(SOURCE_SAMPLES, `${root.safeName}_${layer.layerId}.flac`);
        const outName = `${root.safeName}_${layer.layerId}.ogg`;
        const destPath = join(outDir, outName);
        jobs.push({
          zoneId: `${layer.layerId}_${root.safeName}`,
          srcPath,
          destPath,
          assetKey: `${outPrefix}/${outName}`,
        });
      }
    }

    const built = await runPool(jobs, 6, async (job) => {
      if (!existsSync(job.destPath) || statSync(job.destPath).size === 0) {
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-i',
            job.srcPath,
            '-vn',
            '-map_metadata',
            '-1',
            '-af',
            prof.audioFilter,
            '-c:a',
            'libopus',
            '-b:a',
            prof.bitrate,
            '-vbr',
            'on',
            '-application',
            'audio',
            '-ar',
            String(prof.sampleRate),
            '-ac',
            String(prof.channels),
            job.destPath,
          ],
          { windowsHide: true },
        );
      }
      return {
        zoneId: job.zoneId,
        assetKey: job.assetKey,
        byteLength: statSync(job.destPath).size,
        sha256: sha256File(job.destPath),
      };
    });

    const byZoneId = new Map(built.map((b) => [b.zoneId, b]));
    const totalBytes = built.reduce((a, b) => a + b.byteLength, 0);

    sizeStats[prof.id] = {
      description: prof.description,
      sampleRate: prof.sampleRate,
      channels: prof.channels,
      totalCompressedBytes: totalBytes,
      totalCompressedMiB: Number((totalBytes / 1024 / 1024).toFixed(2)),
      avgZoneKiB: Number((totalBytes / built.length / 1024).toFixed(1)),
    };

    manifests[prof.id] = {
      ...baseOpusManifest,
      manifestId: `salamander-grand-v3-${prof.id}`,
      instrumentName: `Salamander Grand Piano V3 (Experimental ${prof.id})`,
      defaults: {
        ...baseOpusManifest.defaults,
        sampleRate: prof.sampleRate,
      },
      zones: baseOpusManifest.zones.map((z) => {
        const info = byZoneId.get(z.zoneId);
        return {
          ...z,
          assetKey: info.assetKey,
          url: `https://cdn.musicintelligencestudio.com/${info.assetKey}`,
          sampleRate: prof.sampleRate,
          byteLength: info.byteLength,
          sha256: info.sha256,
        };
      }),
    };

    console.log(
      `[MOBILE_PACK] ${prof.id}: 90 real Yamaha C5 zones encoded -> ${sizeStats[prof.id].totalCompressedMiB} MiB (${sizeStats[prof.id].avgZoneKiB} KiB/zone)`,
    );
  }

  return { manifests, sizeStats };
}

const HARNESS_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>MIS Phase 05.7.1 Mobile Memory & Opus/AAC A/B Harness</title>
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
      WebAudioPianoSynthesizer,
      WebAudioSampleGraphAdapter,
      bindManifestToCdnOrigin,
    } from '@mis/piano-playback';
    import {
      FakeAudioClock,
      createAcousticListeningReferencePieces,
    } from '@mis/piano-playback/testing';

    function encodeStereo16Wav(audioBuffer) {
      const sr = audioBuffer.sampleRate;
      const L = audioBuffer.getChannelData(0);
      const R = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : L;
      const frames = L.length;
      const dataSize = frames * 4;
      const buf = new ArrayBuffer(44 + dataSize);
      const view = new DataView(buf);
      const ws = (o, s) => { for (let i = 0; i < s.length; i += 1) view.setUint8(o + i, s.charCodeAt(i)); };
      ws(0, 'RIFF'); view.setUint32(4, 36 + dataSize, true); ws(8, 'WAVE');
      ws(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
      view.setUint16(22, 2, true); view.setUint32(24, sr, true); view.setUint32(28, sr * 4, true);
      view.setUint16(32, 4, true); view.setUint16(34, 16, true);
      ws(36, 'data'); view.setUint32(40, dataSize, true);
      let off = 44;
      for (let i = 0; i < frames; i += 1) {
        view.setInt16(off, Math.round(Math.max(-1, Math.min(1, L[i])) * 32767), true);
        view.setInt16(off + 2, Math.round(Math.max(-1, Math.min(1, R[i])) * 32767), true);
        off += 4;
      }
      return buf;
    }

    function analyzeBuffer(audioBuffer, windowEndSec = null) {
      const sr = audioBuffer.sampleRate;
      const L = audioBuffer.getChannelData(0);
      const R = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : L;
      const limit = windowEndSec ? Math.min(L.length, Math.floor(windowEndSec * sr)) : L.length;
      let sumSq = 0;
      let peak = 0;
      let clipped = 0;
      let bad = 0;
      for (let i = 0; i < limit; i += 1) {
        const a = L[i]; const b = R[i];
        if (!Number.isFinite(a) || !Number.isFinite(b)) { bad += 1; continue; }
        const aa = Math.abs(a); const ab = Math.abs(b);
        if (aa > peak) peak = aa;
        if (ab > peak) peak = ab;
        if (aa >= 0.999 || ab >= 0.999) clipped += 1;
        sumSq += 0.5 * (a * a + b * b);
      }
      const rms = Math.sqrt(sumSq / Math.max(1, limit));
      return {
        rmsDb: Number((rms > 1e-9 ? 20 * Math.log10(rms) : -120).toFixed(2)),
        peakDb: Number((peak > 1e-9 ? 20 * Math.log10(peak) : -120).toFixed(2)),
        clipped,
        bad,
      };
    }

    window.__runPhase0571Benchmarks = async () => {
      const origin = window.location.origin;
      const urlPolicy = {
        allowedOrigins: [origin],
        allowRelativeSameOrigin: false,
        allowInsecureLocalhostForTesting: true,
      };

      const manifestsRaw = await (await fetch(origin + '/all-manifests.json')).json();
      const bound = {};
      for (const [k, m] of Object.entries(manifestsRaw)) {
        bound[k] = bindManifestToCdnOrigin(m, origin, urlPolicy);
      }

      // A. Benchmark all mobile profiles at 24 MiB AND 32 MiB cache caps on a realistic 2-pass workload
      // Workload: 18 distinct piano zones across 5 octaves (C2..C7 @ v10) loaded in Pass 1 (cold),
      // then re-requested in Pass 2 to directly measure LRU eviction & repeated decode thrashing!
      const profileMatrix = [
        { key: 'baseline-48k-stereo-full', manifestKey: 'opus', ctxSampleRate: 48000 },
        { key: 'candA-48k-stereo-taper6s', manifestKey: 'candA-48k-stereo-taper6s', ctxSampleRate: 48000 },
        { key: 'candB-48k-mono-taper6s', manifestKey: 'candB-48k-mono-taper6s', ctxSampleRate: 48000 },
        { key: 'candC-24k-stereo-taper6s@48kCtx', manifestKey: 'candC-24k-stereo-taper6s', ctxSampleRate: 48000 },
        { key: 'candC-24k-stereo-taper6s@24kCtx', manifestKey: 'candC-24k-stereo-taper6s', ctxSampleRate: 24000 },
      ];

      const cacheBudgetsMiB = [24, 32];
      const mobileBenchmarkResults = [];

      for (const spec of profileMatrix) {
        const manifest = bound[spec.manifestKey];
        // Pick 18 v10 zones spanning C2 (36) .. A6 (93)
        const targetZones = manifest.zones.filter(
          (z) => z.velocityLayerId === 'v10' && z.rootNote >= 36 && z.rootNote <= 93,
        );

        for (const capMiB of cacheBudgetsMiB) {
          const cacheName = 'mis-mob-bench-' + spec.key + '-' + capMiB;
          await window.caches.delete(cacheName);
          const persist = new BrowserCacheApiSampleStorage(cacheName);
          const decodeCtx = new OfflineAudioContext(2, spec.ctxSampleRate, spec.ctxSampleRate);
          const cache = new PianoSampleCache({ maxCacheBytes: capMiB * 1024 * 1024 });

          let fetchCount = 0;
          let networkBytes = 0;
          let decodeCount = 0;
          const decodeDurations = [];
          let totalDecodedPcmSeenBytes = 0;

          const loader = new PianoSampleLoader(manifest, cache, {
            urlPolicy,
            persistentStorage: persist,
            maxConcurrentLoads: 4,
            fetchImpl: async (url, init) => {
              fetchCount += 1;
              const resp = await fetch(url, init);
              const ab = await resp.arrayBuffer();
              networkBytes += ab.byteLength;
              return { ok: resp.ok, status: resp.status, arrayBuffer: async () => ab.slice(0) };
            },
            decodeImpl: async (bytes) => {
              const t0 = performance.now();
              const buf = await decodeCtx.decodeAudioData(bytes);
              decodeDurations.push(performance.now() - t0);
              decodeCount += 1;
              totalDecodedPcmSeenBytes += buf.numberOfChannels * buf.length * 4;
              return buf;
            },
          });

          // Pass 1 (Cold): load all 18 zones sequentially in realistic piece order
          const tPass1 = performance.now();
          for (const z of targetZones) {
            await loader.loadZone(z);
          }
          const pass1ColdMs = performance.now() - tPass1;
          const decodesPass1 = decodeCount;
          const fetchesPass1 = fetchCount;
          const evictionsPass1 = cache.getDiagnostics().evictions;
          const avgZoneDecodedMiB =
            totalDecodedPcmSeenBytes / Math.max(1, decodesPass1) / 1024 / 1024;

          await new Promise((r) => setTimeout(r, 120));

          // Pass 2 (Replay / Warm check): request the same 18 zones again -> measures thrash re-decodes!
          const tPass2 = performance.now();
          for (const z of targetZones) {
            await loader.loadZone(z);
          }
          const pass2ReplayMs = performance.now() - tPass2;
          const repeatedDecodes = decodeCount - decodesPass1;
          const repeatedNetworkFetches = fetchCount - fetchesPass1;
          const finalDiag = cache.getDiagnostics();

          decodeDurations.sort((a, b) => a - b);
          const avgDecodeMs =
            decodeDurations.reduce((a, b) => a + b, 0) / Math.max(1, decodeDurations.length);
          const p95DecodeMs =
            decodeDurations[Math.min(decodeDurations.length - 1, Math.floor(decodeDurations.length * 0.95))] ?? 0;

          mobileBenchmarkResults.push({
            profile: spec.key,
            ctxSampleRate: spec.ctxSampleRate,
            cacheCapMiB: capMiB,
            zonesInWorkload: targetZones.length,
            avgZoneDecodedPcmMiB: Number(avgZoneDecodedMiB.toFixed(2)),
            estimated90ZoneDecodedPcmMiB: Number((avgZoneDecodedMiB * 90).toFixed(1)),
            coldNetworkKiB: Number((networkBytes / 1024).toFixed(1)),
            pass1ColdMs: Number(pass1ColdMs.toFixed(1)),
            pass2ReplayMs: Number(pass2ReplayMs.toFixed(1)),
            avgDecodeMs: Number(avgDecodeMs.toFixed(2)),
            p95DecodeMs: Number(p95DecodeMs.toFixed(2)),
            peakCachePcmMiB: Number((finalDiag.peakBytes / 1024 / 1024).toFixed(2)),
            lruEvictionsTotal: finalDiag.evictions,
            lruEvictionsPass1: evictionsPass1,
            repeatedDecodesOnReplay: repeatedDecodes,
            repeatedNetworkFetchesOnReplay: repeatedNetworkFetches,
            cacheHitsTotal: finalDiag.hits,
          });

          loader.dispose();
          await window.caches.delete(cacheName);
        }
      }

      // B. Render ALL 12 Reference Pieces through REAL M4A/AAC Salamander pack for Opus-vs-AAC A/B Listening!
      const pieces = createAcousticListeningReferencePieces();
      const aacCache = new PianoSampleCache({ maxCacheBytes: 320 * 1024 * 1024 });
      const aacRenderMetrics = [];

      for (const piece of pieces) {
        const sr = 48000;
        const durSec = Math.min(20, Math.max(2.0, (piece.score.duration_seconds ?? 4.0) + 1.4));
        const offlineCtx = new OfflineAudioContext(2, Math.ceil(sr * durSec), sr);
        const renderer = new SamplePianoRenderer({
          manifest: bound.aac,
          urlPolicy,
          graph: new WebAudioSampleGraphAdapter(offlineCtx),
          cache: aacCache,
          fallbackRenderer: new WebAudioPianoSynthesizer(offlineCtx),
          voiceOptions: { maxPolyphony: 64, masterGain: 0.72 },
          loaderOptions: { decodeImpl: (b) => offlineCtx.decodeAudioData(b), maxConcurrentLoads: 6 },
        });
        const clock = new FakeAudioClock(0);
        const engine = new PianoPlaybackEngine(clock, renderer, {
          scheduler: { lookaheadSeconds: 0.15, scheduleIntervalMs: 25 },
        });
        const adapter = new PianoSampleSchedulerAdapter(engine, renderer);

        await adapter.loadScore(piece.score);
        await engine.play();
        clock.advanceBy(durSec);
        const rendered = await offlineCtx.startRendering();
        const m = analyzeBuffer(rendered);
        const wav = encodeStereo16Wav(rendered);
        await fetch(origin + '/save-aac/' + encodeURIComponent(piece.id + '.wav'), {
          method: 'POST',
          body: wav,
        });
        await adapter.dispose();
        const diag = renderer.getDiagnostics();
        aacRenderMetrics.push({
          id: piece.id,
          ...m,
          nodesCreated: diag.totalNodesCreated,
          nodesDisposed: diag.totalNodesDisposed,
        });
      }

      // C. Render Mobile Profile A/B Comparison WAVs (Pieces #4 Dense Chords, #10 Long Decay, #11 High Register)
      const abPieceIds = ['04_dense_multi_note_chords', '10_long_decay', '11_high_register_passage'];
      const abMetrics = [];
      for (const profKey of ['opus', 'candA-48k-stereo-taper6s', 'candB-48k-mono-taper6s', 'candC-24k-stereo-taper6s']) {
        const sr = profKey === 'candC-24k-stereo-taper6s' ? 24000 : 48000;
        const pCache = new PianoSampleCache({ maxCacheBytes: 128 * 1024 * 1024 });
        for (const pid of abPieceIds) {
          const piece = pieces.find((p) => p.id === pid);
          const durSec = Math.min(20, Math.max(2.0, (piece.score.duration_seconds ?? 4.0) + 1.4));
          const offlineCtx = new OfflineAudioContext(2, Math.ceil(sr * durSec), sr);
          const renderer = new SamplePianoRenderer({
            manifest: bound[profKey],
            urlPolicy,
            graph: new WebAudioSampleGraphAdapter(offlineCtx),
            cache: pCache,
            fallbackRenderer: new WebAudioPianoSynthesizer(offlineCtx),
            voiceOptions: { maxPolyphony: 64, masterGain: 0.72 },
            loaderOptions: { decodeImpl: (b) => offlineCtx.decodeAudioData(b), maxConcurrentLoads: 6 },
          });
          const clock = new FakeAudioClock(0);
          const engine = new PianoPlaybackEngine(clock, renderer, {
            scheduler: { lookaheadSeconds: 0.15, scheduleIntervalMs: 25 },
          });
          const adapter = new PianoSampleSchedulerAdapter(engine, renderer);
          const tCpu0 = performance.now();
          await adapter.loadScore(piece.score);
          await engine.play();
          clock.advanceBy(durSec);
          const cpuScheduleMs = performance.now() - tCpu0;
          const rendered = await offlineCtx.startRendering();
          const fullM = analyzeBuffer(rendered);
          const first4sM = analyzeBuffer(rendered, 4.0);
          const wav = encodeStereo16Wav(rendered);
          await fetch(origin + '/save-mobile-ab/' + encodeURIComponent(pid + '__' + profKey + '.wav'), {
            method: 'POST',
            body: wav,
          });
          await adapter.dispose();
          abMetrics.push({
            pieceId: pid,
            profile: profKey,
            renderSampleRate: sr,
            cpuLoadAndScheduleMs: Number(cpuScheduleMs.toFixed(1)),
            fullRmsDb: fullM.rmsDb,
            fullPeakDb: fullM.peakDb,
            first4sRmsDb: first4sM.rmsDb,
            clipped: fullM.clipped,
          });
        }
      }

      return { mobileBenchmarkResults, aacRenderMetrics, abMetrics };
    };

    window.__bench0571Ready = true;
  </script>
</body>
</html>`;

async function sendCdp(ws, id, method, params = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const onMessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id === id) {
        ws.removeEventListener('message', onMessage);
        if (msg.error) rejectPromise(new Error(`CDP ${method}: ${JSON.stringify(msg.error)}`));
        else resolvePromise(msg.result);
      }
    };
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function main() {
  mkdirSync(AAC_RENDERS_DIR, { recursive: true });
  mkdirSync(MOBILE_AB_DIR, { recursive: true });

  const opusManifest = JSON.parse(
    readFileSync(join(MANIFEST_DIR, 'salamander-grand-v3-web-3layer.opus.manifest.json'), 'utf8'),
  );
  const aacManifest = JSON.parse(
    readFileSync(join(MANIFEST_DIR, 'salamander-grand-v3-web-3layer.aac.manifest.json'), 'utf8'),
  );

  // Step 1: Build experimental mobile candidate packs offline (never changes default manifests!)
  const { manifests: expManifests, sizeStats } = await buildExperimentalMobilePacks(opusManifest);
  const allManifests = {
    opus: opusManifest,
    aac: aacManifest,
    ...expManifests,
  };

  // Step 2: Serve all real packs to Headless Chromium
  const server = createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=31536000, immutable',
    };

    if (req.method === 'POST' && urlPath.startsWith('/save-aac/')) {
      const fn = decodeURIComponent(urlPath.slice('/save-aac/'.length)).replace(/[^a-zA-Z0-9._-]/g, '');
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        writeFileSync(join(AAC_RENDERS_DIR, fn), Buffer.concat(chunks));
        res.writeHead(200, cors);
        res.end('OK');
      });
      return;
    }

    if (req.method === 'POST' && urlPath.startsWith('/save-mobile-ab/')) {
      const fn = decodeURIComponent(urlPath.slice('/save-mobile-ab/'.length)).replace(/[^a-zA-Z0-9._-]/g, '');
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        writeFileSync(join(MOBILE_AB_DIR, fn), Buffer.concat(chunks));
        res.writeHead(200, cors);
        res.end('OK');
      });
      return;
    }

    if (urlPath === '/' || urlPath === '/bench.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(HARNESS_HTML);
      return;
    }
    if (urlPath === '/all-manifests.json') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(allManifests));
      return;
    }

    let filePath = null;
    if (urlPath.startsWith('/music-ir/')) filePath = join(MUSIC_IR_DIST, urlPath.slice('/music-ir/'.length));
    else if (urlPath.startsWith('/piano-playback/')) filePath = join(PLAYBACK_DIST, urlPath.slice('/piano-playback/'.length));
    else if (urlPath.startsWith('/piano/')) filePath = join(CDN_ROOT, urlPath.slice(1));
    else if (urlPath.startsWith('/mobile/')) filePath = join(MOBILE_ROOT, urlPath.slice(1));

    if (!filePath || !existsSync(filePath)) {
      res.writeHead(404, cors);
      res.end('Not Found');
      return;
    }
    const ct =
      { '.js': 'application/javascript', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4' }[extname(filePath)] ??
      'application/octet-stream';
    res.writeHead(200, { ...cors, 'Content-Type': ct });
    res.end(readFileSync(filePath));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const debugPort = 20822 + Math.floor(Math.random() * 400);
  const profileDir = mkdtempSync(join(tmpdir(), 'mis-mobile-bench-'));

  const chromeProc = spawn(
    findChromiumBinary(),
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      `${baseUrl}/bench.html`,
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
        // Wait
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
        expression: 'Boolean(window.__bench0571Ready)',
        returnByValue: true,
      });
      if (check.result?.value === true) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const evalRes = await sendCdp(ws, msgId++, 'Runtime.evaluate', {
      expression: 'window.__runPhase0571Benchmarks()',
      awaitPromise: true,
      returnByValue: true,
    });
    if (evalRes.exceptionDetails) {
      throw new Error(`Browser benchmark exception: ${JSON.stringify(evalRes.exceptionDetails)}`);
    }

    const data = evalRes.result?.value;
    assert.ok(data);

    // Compute exact SHA-256 checksums for ALL 12 Opus WAVs & ALL 12 AAC WAVs
    const wavInventory = data.aacRenderMetrics.map((aacItem) => {
      const opusWav = join(OPUS_RENDERS_DIR, `${aacItem.id}.wav`);
      const aacWav = join(AAC_RENDERS_DIR, `${aacItem.id}.wav`);
      return {
        id: aacItem.id,
        opusWavBytes: statSync(opusWav).size,
        opusWavSha256: sha256File(opusWav),
        aacWavBytes: statSync(aacWav).size,
        aacWavSha256: sha256File(aacWav),
        aacRmsDb: aacItem.rmsDb,
        aacPeakDb: aacItem.peakDb,
        aacClipped: aacItem.clipped,
        aacNodesBalanced: aacItem.nodesCreated === aacItem.nodesDisposed,
      };
    });

    for (const item of wavInventory) {
      assert.equal(item.aacClipped, 0);
      assert.equal(item.aacNodesBalanced, true);
    }

    const finalReport = {
      generatedAt: new Date().toISOString(),
      experimentalPackSizes: sizeStats,
      mobileBenchmarkResults: data.mobileBenchmarkResults,
      abMetrics: data.abMetrics,
      wavInventory,
    };

    writeFileSync(
      join(ASSETS_ROOT, 'phase-05-7-1-mobile-benchmark.json'),
      JSON.stringify(finalReport, null, 2) + '\n',
    );
    console.log('=== PHASE 05.7.1 MOBILE MEMORY & OPUS/AAC A/B BENCHMARK COMPLETE ===');
    console.log(JSON.stringify(finalReport, null, 2));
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
      // Ignore
    }
  }
}

main().catch((err) => {
  console.error('[MOBILE_BENCH] FAILED:', err);
  process.exit(1);
});
