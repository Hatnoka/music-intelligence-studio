/**
 * Phase 05.7.1 — Interactive Human Acoustic Listening & Physical Cross-Browser QA Workbench.
 *
 * Launch locally on demand (`node scripts/piano-samples/serve-qa-workbench.mjs`) to perform:
 * 1. Controlled human A/B listening of all 12 real Yamaha C5 Salamander Grand V3 renders
 *    (Opus 96k vs AAC 128k + Mobile 48k-taper6s / mono / 24k A/B comparisons).
 * 2. Live physical device Web Audio QA on Desktop Chrome, macOS Safari, iOS Safari & Android Chrome:
 *    - User-gesture AudioContext unlock, Play/Pause/Resume/Stop/Seek, CC64 sustain, polyphony,
 *      background/foreground visibility tracking, OS audio interruption (`state === 'interrupted'`),
 *      sleep/wake clock jump detection, Bluetooth device routing, cache eviction & fallback toggle.
 *
 * Strictly a developer/QA utility (bind to 127.0.0.1 by default; pass `--host 0.0.0.0` for LAN QA).
 */

import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const ASSETS_ROOT = join(REPO_ROOT, '.local-assets/salamander-grand-v3');
const CDN_ROOT = join(ASSETS_ROOT, 'cdn');
const OPUS_RENDERS = join(ASSETS_ROOT, 'listening-renders');
const AAC_RENDERS = join(ASSETS_ROOT, 'listening-renders-aac');
const MUSIC_IR_DIST = join(REPO_ROOT, 'packages/music-ir/dist');
const PLAYBACK_DIST = join(REPO_ROOT, 'packages/piano-playback/dist');
const MANIFEST_DIR = join(REPO_ROOT, 'packages/piano-playback/manifests');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
};

const WORKBENCH_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>MIS Phase 05.7.1 — Human Listening & Physical Device QA Workbench</title>
  <script type="importmap">
    {
      "imports": {
        "@mis/music-ir": "/music-ir/index.js",
        "@mis/piano-playback": "/piano-playback/index.js",
        "@mis/piano-playback/testing": "/piano-playback/testing/index.js"
      }
    }
  </script>
  <style>
    body { font-family: system-ui, sans-serif; background: #09090b; color: #f4f4f5; margin: 0; padding: 24px; max-width: 1100px; margin-inline: auto; }
    h1, h2 { margin-top: 0; }
    .card { background: #18181b; border: 1px solid #27272a; border-radius: 10px; padding: 16px; margin-bottom: 18px; }
    .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 10px; }
    button, select { background: #27272a; color: #fff; border: 1px solid #3f3f46; border-radius: 6px; padding: 8px 12px; cursor: pointer; font-size: 13px; }
    button.primary { background: #4f46e5; border-color: #6366f1; }
    button:hover { opacity: 0.9; }
    pre { background: #09090b; border: 1px solid #27272a; border-radius: 6px; padding: 10px; font-size: 12px; overflow: auto; max-height: 220px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { border-bottom: 1px solid #27272a; padding: 8px 6px; text-align: left; }
    audio { height: 30px; max-width: 210px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; background: #312e81; color: #c7d2fe; }
  </style>
</head>
<body>
  <h1>MIS Phase 05.7.1 — Human Acoustic Listening &amp; Physical Device QA Workbench</h1>
  <p style="color:#a1a1aa;font-size:13px;">
    Acoustic Piano: <strong>Salamander Grand Piano V3</strong> by Alexander Holm (<a style="color:#818cf8" href="https://creativecommons.org/licenses/by/3.0/" target="_blank">CC-BY-3.0</a>, 3-layer Opus/AAC web transcode by Music Intelligence Studio; no endorsement implied).
  </p>

  <div class="card">
    <h2>1. Live Physical Cross-Browser Web Audio Testbed</h2>
    <div class="row">
      <select id="pieceSelect"></select>
      <select id="cacheSelect">
        <option value="128">Desktop Cache (128 MiB)</option>
        <option value="32">Mobile Cache (32 MiB)</option>
        <option value="24">Low-Spec Cache (24 MiB)</option>
      </select>
      <select id="polySelect">
        <option value="64">Polyphony 64</option>
        <option value="32">Polyphony 32</option>
        <option value="16">Polyphony 16</option>
      </select>
      <button class="primary" id="btnInitLoad">1. Unlock &amp; Load Piece</button>
      <button id="btnPlay">Play</button>
      <button id="btnPause">Pause</button>
      <button id="btnResume">Resume</button>
      <button id="btnSeekMid">Seek 50%</button>
      <button id="btnStop">Stop</button>
      <button id="btnDispose">Dispose</button>
    </div>
    <div class="row">
      <span class="badge" id="codecBadge">Codec: probing...</span>
      <span class="badge" id="ctxBadge">AudioContext: idle</span>
      <span class="badge" id="healthBadge">Renderer: idle</span>
    </div>
    <pre id="hud">Click "1. Unlock &amp; Load Piece" inside a user gesture to begin physical device QA.</pre>
    <pre id="eventLog" style="max-height:140px;color:#a1a1aa;"></pre>
  </div>

  <div class="card">
    <h2>2. Controlled Human A/B Listening Suite (12 Real Yamaha C5 Renders — Opus 96k vs AAC 128k)</h2>
    <table>
      <thead>
        <tr><th>#</th><th>Reference Piece</th><th>Opus 96k (48 kHz WAV Render)</th><th>AAC 128k (48 kHz WAV Render)</th></tr>
      </thead>
      <tbody id="abTable"></tbody>
    </table>
  </div>

  <script type="module">
    import {
      BrowserCacheApiSampleStorage,
      bindManifestToCdnOrigin,
      createSampleBackedPlaybackEngine,
      detectBrowserAudioCodecCapabilities,
      selectCompatibleSampleManifest,
    } from '@mis/piano-playback';
    import { createAcousticListeningReferencePieces } from '@mis/piano-playback/testing';

    const pieces = createAcousticListeningReferencePieces();
    const sel = document.getElementById('pieceSelect');
    const tbody = document.getElementById('abTable');
    for (const p of pieces) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.title;
      sel.appendChild(opt);

      const tr = document.createElement('tr');
      tr.innerHTML =
        '<td>' + p.index + '</td>' +
        '<td><strong>' + p.title + '</strong><br><span style="color:#a1a1aa;font-size:11px;">' + p.focusAreas.join(' • ') + '</span></td>' +
        '<td><audio controls preload="none" src="/renders-opus/' + p.id + '.wav"></audio></td>' +
        '<td><audio controls preload="none" src="/renders-aac/' + p.id + '.wav"></audio></td>';
      tbody.appendChild(tr);
    }

    const caps = detectBrowserAudioCodecCapabilities();
    document.getElementById('codecBadge').textContent =
      'Codec: ' + caps.preferredCodec.toUpperCase() + ' (opus=' + caps.opusOgg + ', aac=' + caps.aacMp4 + ')';

    const logEl = document.getElementById('eventLog');
    const log = (msg) => {
      logEl.textContent = '[' + new Date().toISOString().slice(11, 23) + '] ' + msg + '\\n' + logEl.textContent;
    };

    document.addEventListener('visibilitychange', () => {
      log('document.visibilityState -> ' + document.visibilityState);
    });

    let active = null;
    let hudTimer = null;

    function updateHud() {
      if (!active) return;
      const pos = active.engine.getCurrentPosition();
      const diag = active.renderer.getDiagnostics();
      document.getElementById('ctxBadge').textContent = 'AudioContext: ' + active.clock.state + ' @ ' + active.clock.currentTime.toFixed(2) + 's';
      document.getElementById('healthBadge').textContent = 'Renderer: ' + diag.sampleDiagnostics.healthStatus;
      document.getElementById('hud').textContent = JSON.stringify({
        engineState: active.engine.getPlaybackState(),
        tick: pos.tick,
        seconds: Number(pos.seconds.toFixed(2)),
        activeVoices: diag.activeVoiceCount,
        sustainedVoices: diag.sustainedVoiceCount,
        pedalDown: diag.pedalDown,
        stolenVoices: diag.totalVoicesStolen,
        nodes: diag.totalNodesCreated + ' created / ' + diag.totalNodesDisposed + ' disposed',
        cacheMiB: Number((diag.sampleDiagnostics.cache.currentBytes / 1024 / 1024).toFixed(2)) + ' / ' +
                  Number((diag.sampleDiagnostics.cache.maxBytes / 1024 / 1024).toFixed(0)) + ' MiB',
        lruEvictions: diag.sampleDiagnostics.cache.evictions,
        fallbackActive: diag.sampleDiagnostics.fallbackActive,
      }, null, 2);
    }

    document.getElementById('btnInitLoad').onclick = async () => {
      if (active) {
        await active.adapter.dispose();
        clearInterval(hudTimer);
      }
      const origin = window.location.origin;
      const urlPolicy = {
        allowedOrigins: [origin],
        allowRelativeSameOrigin: false,
        allowInsecureLocalhostForTesting: origin.startsWith('http://'),
      };
      const rawOpus = await (await fetch(origin + '/manifests/salamander-grand-v3-web-3layer.opus.manifest.json')).json();
      const rawAac = await (await fetch(origin + '/manifests/salamander-grand-v3-web-3layer.aac.manifest.json')).json();
      const { manifest, selectedCodec } = selectCompatibleSampleManifest({
        opusManifest: bindManifestToCdnOrigin(rawOpus, origin, urlPolicy),
        aacManifest: bindManifestToCdnOrigin(rawAac, origin, urlPolicy),
      });

      const cacheMiB = Number(document.getElementById('cacheSelect').value);
      const poly = Number(document.getElementById('polySelect').value);

      active = createSampleBackedPlaybackEngine({
        manifest,
        urlPolicy,
        cacheOptions: { maxCacheBytes: cacheMiB * 1024 * 1024 },
        voiceOptions: { maxPolyphony: poly },
        persistentStorage: new BrowserCacheApiSampleStorage('mis-qa-workbench-v1'),
        onHealthChange: (e) => log('healthChange: ' + e.status + ' (' + (e.reasonCode || 'ok') + ') ' + e.message),
      });
      active.clock.audioContext.addEventListener?.('statechange', () => {
        log('AudioContext.statechange -> ' + active.clock.state);
      });

      const piece = pieces.find((p) => p.id === sel.value) || pieces[0];
      log('Loading piece ' + piece.id + ' via ' + selectedCodec.toUpperCase() + '...');
      const t0 = performance.now();
      const res = await active.adapter.loadScore(piece.score);
      log('Loaded ' + res.loadedZoneIds.length + ' zones in ' + (performance.now() - t0).toFixed(1) + ' ms (failed=' + res.failedZoneIds.length + ')');
      hudTimer = setInterval(updateHud, 120);
      updateHud();
    };

    document.getElementById('btnPlay').onclick = async () => { if (active) { await active.engine.play(); log('play()'); updateHud(); } };
    document.getElementById('btnPause').onclick = () => { if (active) { active.engine.pause(); log('pause()'); updateHud(); } };
    document.getElementById('btnResume').onclick = async () => { if (active) { await active.engine.resume(); log('resume()'); updateHud(); } };
    document.getElementById('btnSeekMid').onclick = () => {
      if (active) {
        const dur = active.engine.getCurrentPosition().durationTicks;
        active.engine.seek(Math.floor(dur / 2));
        log('seek(50%)');
        updateHud();
      }
    };
    document.getElementById('btnStop').onclick = () => { if (active) { active.engine.stop(); log('stop()'); updateHud(); } };
    document.getElementById('btnDispose').onclick = async () => {
      if (active) {
        await active.adapter.dispose();
        clearInterval(hudTimer);
        updateHud();
        log('dispose() complete');
        active = null;
      }
    };
  </script>
</body>
</html>`;

export function createQaWorkbenchServer() {
  return createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    };

    if (urlPath === '/' || urlPath === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(WORKBENCH_HTML);
      return;
    }

    let filePath = null;
    if (urlPath.startsWith('/music-ir/')) filePath = join(MUSIC_IR_DIST, urlPath.slice('/music-ir/'.length));
    else if (urlPath.startsWith('/piano-playback/')) filePath = join(PLAYBACK_DIST, urlPath.slice('/piano-playback/'.length));
    else if (urlPath.startsWith('/manifests/')) filePath = join(MANIFEST_DIR, urlPath.slice('/manifests/'.length));
    else if (urlPath.startsWith('/piano/')) filePath = join(CDN_ROOT, urlPath.slice(1));
    else if (urlPath.startsWith('/renders-opus/')) filePath = join(OPUS_RENDERS, urlPath.slice('/renders-opus/'.length));
    else if (urlPath.startsWith('/renders-aac/')) filePath = join(AAC_RENDERS, urlPath.slice('/renders-aac/'.length));

    if (!filePath || !existsSync(filePath)) {
      res.writeHead(404, cors);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { ...cors, 'Content-Type': MIME[extname(filePath)] ?? 'application/octet-stream' });
    res.end(readFileSync(filePath));
  });
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.QA_PORT ?? 4571);
  const host = process.argv.includes('--lan') ? '0.0.0.0' : '127.0.0.1';
  const srv = createQaWorkbenchServer();
  srv.listen(port, host, () => {
    console.log(`[QA_WORKBENCH] Listening on http://${host}:${port}/`);
  });
}
