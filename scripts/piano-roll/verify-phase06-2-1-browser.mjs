/**
 * Phase 06.2.1 — Real Chromium Web Audio Integration Check.
 *
 * Uses a REAL `window.AudioContext` (with constructor counter) and `createWebAudioPlaybackEngine()`
 * + `PianoRollController` inside Chrome 159 to verify:
 * 1. Dense playback saturating `maxPolyphony: 8` + 25 continuous audition presses (`maxAuditionPolyphony: 4`).
 * 2. Playback voices are NEVER stolen or released (`playbackVoiceCount === 8` throughout).
 * 3. Strictly 1 `AudioContext` instance created across continuous audition.
 * 4. CC64 sustain ON does not trap auditioned keys; `stop()` resets CC64 & playback without killing audition.
 * 5. `dispose()` drops active voices to 0, listener counts to 0, and `totalNodesCreated === totalNodesDisposed`.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const REPO_ROOT = resolve('d:/music');
const MUSIC_IR_DIST = join(REPO_ROOT, 'packages/music-ir/dist');
const PLAYBACK_DIST = join(REPO_ROOT, 'packages/piano-playback/dist');
const ROLL_DIST = join(REPO_ROOT, 'packages/piano-roll/dist');

function findChrome() {
  for (const p of [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean)) {
    if (existsSync(p)) return p;
  }
  throw new Error('Chrome not found');
}

const HTML = `<!doctype html><html><head><meta charset="utf-8"/>
<script type="importmap">{"imports":{"@mis/music-ir":"/music-ir/index.js","@mis/piano-playback":"/piano-playback/index.js","@mis/piano-roll":"/piano-roll/index.js"}}</script>
</head><body><script type="module">
import { createEmptyPianoScore, synchronizeDerivedSeconds } from '@mis/music-ir';
import { createWebAudioPlaybackEngine } from '@mis/piano-playback';
import { PianoRollController } from '@mis/piano-roll';

window.__run = async () => {
  const doc = createEmptyPianoScore({
    scoreId: '11111111-1111-4111-8111-111111111111',
    workspaceId: '22222222-2222-4222-8222-222222222222',
    projectId: '33333333-3333-4333-8333-333333333333',
    title: 'WebAudio Hardening',
    ppq: 480,
  });
  doc.tracks[0].notes = Array.from({ length: 8 }, (_, i) => ({
    note_id: i === 0 ? 'audition_60_1' : 'pb_' + i,
    pitch_midi: 48 + i * 2,
    onset_ticks: 0,
    duration_ticks: 1920,
    onset_seconds: 0,
    duration_seconds: 2,
    velocity: i % 2 === 0 ? null : 90,
    release_velocity: null,
    confidence: null,
    source_note_id: null,
    source_segment_id: null,
  }));
  doc.tracks[0].control_events = [
    { event_id: 'cc_on', type: 'sustain_pedal', controller_number: 64, tick: 0, time_seconds: 0, value: 127 },
  ];
  doc.duration_ticks = 3840;
  const synced = synchronizeDerivedSeconds(doc);

  const wired = createWebAudioPlaybackEngine({
    synthOptions: { maxPolyphony: 8, maxAuditionPolyphony: 4 },
    engineOptions: { limits: { maxPolyphony: 8 } },
  });
  const ctrl = new PianoRollController({
    initialDocument: synced,
    playbackEngine: wired.engine,
    audioClock: wired.clock,
    audioRenderer: wired.renderer,
  });

  await wired.clock.resume();
  await ctrl.playback.play();
  await new Promise((r) => setTimeout(r, 80));
  const beforeAud = wired.renderer.getDiagnostics();

  // Rapidly hold & overlap 25 audition keys during dense playback
  for (let i = 0; i < 25; i += 1) {
    ctrl.auditionKeyDown(60 + (i % 24));
  }
  const duringAud = wired.renderer.getDiagnostics();

  // Release all audition keys -> playback MUST remain untouched at 8 voices!
  ctrl.releaseAllAudition();
  const afterAudRelease = wired.renderer.getDiagnostics();

  // Hold 1 audition key and stop playback -> playback & CC64 clear, audition stays at 1!
  ctrl.auditionKeyDown(72);
  ctrl.playback.stop();
  const afterStop = wired.renderer.getDiagnostics();

  const audRef = ctrl.audition;
  ctrl.dispose();
  await wired.engine.dispose();
  const afterDispose = wired.renderer.getDiagnostics();

  return {
    audioCtxCount: window.__audioCtxCount,
    nullVelPreserved: ctrl.getDocument().tracks[0].notes[0].velocity === null,
    beforeAud: { pb: beforeAud.playbackVoiceCount, aud: beforeAud.auditionVoiceCount, pedal: beforeAud.pedalDown },
    duringAud: { pb: duringAud.playbackVoiceCount, aud: duringAud.auditionVoiceCount, stolen: duringAud.totalVoicesStolen },
    afterAudRelease: { pb: afterAudRelease.playbackVoiceCount, aud: afterAudRelease.auditionVoiceCount, pedal: afterAudRelease.pedalDown },
    afterStop: { pb: afterStop.playbackVoiceCount, aud: afterStop.auditionVoiceCount, pedal: afterStop.pedalDown, sustained: afterStop.sustainedVoiceCount },
    afterDispose: {
      active: afterDispose.activeVoiceCount,
      disposed: afterDispose.disposed,
      nodesCreated: afterDispose.totalNodesCreated,
      nodesDisposed: afterDispose.totalNodesDisposed,
      audListeners: audRef.getListenerCount(),
      engListeners: wired.engine.getDiagnostics().activeListenerCount,
    },
  };
};
window.__ready = true;
</script></body></html>`;

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8' };
const server = createServer((req, res) => {
  const p = (req.url ?? '/').split('?')[0];
  if (p === '/' || p === '/index.html') {
    res.writeHead(200, { 'Content-Type': MIME['.html'] });
    res.end(HTML);
    return;
  }
  let fp = null;
  if (p.startsWith('/music-ir/')) fp = join(MUSIC_IR_DIST, p.slice(10));
  else if (p.startsWith('/piano-playback/')) fp = join(PLAYBACK_DIST, p.slice(16));
  else if (p.startsWith('/piano-roll/')) fp = join(ROLL_DIST, p.slice(12));
  if (!fp || !existsSync(fp)) {
    res.writeHead(404);
    res.end('404');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(fp)] ?? 'application/octet-stream' });
  res.end(readFileSync(fp));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({
  executablePath: findChrome(),
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--autoplay-policy=no-user-gesture-required'],
});
try {
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => {
    window.__audioCtxCount = 0;
    const Orig = window.AudioContext;
    window.AudioContext = class extends Orig {
      constructor(...a) {
        super(...a);
        window.__audioCtxCount += 1;
      }
    };
  });
  const page = await ctx.newPage();
  await page.goto(url);
  await page.waitForFunction(() => window.__ready === true);
  const res = await page.evaluate(() => window.__run());
  assert.equal(res.audioCtxCount, 1);
  assert.equal(res.nullVelPreserved, true);
  assert.equal(res.beforeAud.pb, 8);
  assert.equal(res.duringAud.pb, 8);
  assert.equal(res.duringAud.aud, 4);
  assert.equal(res.afterAudRelease.pb, 8);
  assert.equal(res.afterAudRelease.aud, 0);
  assert.equal(res.afterAudRelease.pedal, true);
  assert.equal(res.afterStop.pb, 0);
  assert.equal(res.afterStop.sustained, 0);
  assert.equal(res.afterStop.pedal, false);
  assert.equal(res.afterStop.aud, 1);
  assert.equal(res.afterDispose.active, 0);
  assert.equal(res.afterDispose.disposed, true);
  assert.equal(res.afterDispose.nodesCreated, res.afterDispose.nodesDisposed);
  assert.equal(res.afterDispose.audListeners, 0);
  assert.equal(res.afterDispose.engListeners, 0);
  writeFileSync('d:/music/.local-assets/phase06-2-1-browser-report.json', JSON.stringify(res, null, 2));
  console.log('[VERIFY_06_2_1_BROWSER_PASS]', JSON.stringify(res));
} finally {
  await browser.close();
  server.close();
}
