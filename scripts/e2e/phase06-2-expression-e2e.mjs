/**
 * Phase 06.2 — Real Full-Stack Playwright E2E Suite (Musical Expression & Performance Editing).
 *
 * Runs against REAL infrastructure (ZERO mocked API, ZERO mocked PostgreSQL):
 * - NestJS API (`createConfiguredApp`, port 4000) with `AuthGuard`, signed double-submit CSRF,
 *   CORS allowlist, `FORCE ROW LEVEL SECURITY` (`mis_app`).
 * - Next.js production server (`apps/web`, port 3000).
 * - PostgreSQL 17, Redis 8, RustFS S3.
 * - Real Chrome driven via `playwright-core`.
 *
 * Covers:
 * 1. Velocity Lane: canvas drag edit, untouched AI `velocity: null` preservation, provenance
 *    preservation, inspector numeric edit & `Set null`, undo/redo, `defaultNewNoteVelocity`
 *    policy for manual notes, Save (`Ctrl+S`) & full page reload persistence.
 * 2. Sustain Pedal (CC64) Lane: click create ON (127) / OFF (0), Shift+click exact value,
 *    double-click toggle, drag move, inspector ON/OFF/numeric/Delete, undo/redo, Save & reload.
 * 3. Lane visibility toggle, collapse/expand, vertical resize (proving main note grid rect
 *    does NOT shift!), zoom/scroll width sync, and playhead overlay `translate3d` sync.
 * 4. Piano Keyboard Audition: pointer down/up, keyboard a11y (Tab/focus, ArrowUp, Space/Enter
 *    without starting transport playback), window blur release, single shared `AudioContext`
 *    (`window.__audioCtxCount === 1`), and ZERO dirty flag / ZERO `POST /revisions` / ZERO note mutation.
 * 5. HTTP 409 optimistic concurrency conflict across 2 contexts preserving unsaved velocity &
 *    CC64 edits, plus `VIEWER` read-only guard blocking velocity/CC64 while allowing audition.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';

import { createEmptyPianoScore, synchronizeDerivedSeconds } from '../../packages/music-ir/dist/index.js';
import { createConfiguredApp } from '../../apps/api/dist/bootstrap-app.js';
import { loadAiIntegrationConfig } from '../../apps/api/dist/common/config/ai-integration.config.js';
import { loadAuthConfig } from '../../apps/api/dist/common/config/auth.config.js';
import { loadMediaConfig } from '../../apps/api/dist/common/config/media.config.js';
import { loadQueueConfig } from '../../apps/api/dist/common/config/queue.config.js';
import { RateLimiterService } from '../../apps/api/dist/common/security/rate-limiter.service.js';
import { PrismaService } from '../../apps/api/dist/infrastructure/database/prisma.service.js';
import { S3ObjectStorageAdapter } from '../../apps/api/dist/infrastructure/storage/s3-object-storage.adapter.js';
import { InMemoryEmailDeliveryAdapter } from '../../apps/api/dist/modules/identity-access/email-delivery.port.js';

const API_PORT = 4000;
const WEB_PORT = 3000;
const API_URL = `http://localhost:${API_PORT}`;
const WEB_URL = `http://localhost:${WEB_PORT}`;
const JWT_SECRET = 'phase06-2-e2e-jwt-secret-must-be-at-least-32-chars!!';
const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public&connect_timeout=2';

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

function extractCookie(headers, name) {
  const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  for (const raw of list) {
    const first = raw.split(';')[0] ?? '';
    const idx = first.indexOf('=');
    if (idx > 0 && first.slice(0, idx).trim() === name) {
      return decodeURIComponent(first.slice(idx + 1).trim());
    }
  }
  return null;
}

async function waitForHttp(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function apiRegisterAndLogin(email, password, displayName) {
  const { csrfToken } = await (await fetch(`${API_URL}/api/v1/auth/csrf`)).json();
  const reg = await fetch(`${API_URL}/api/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `mis_csrf=${csrfToken}`, 'x-csrf-token': csrfToken },
    body: JSON.stringify({ email, password, displayName }),
  });
  assert.equal(reg.status, 201, await reg.clone().text());
  const { userId } = await reg.json();
  const login = await fetch(`${API_URL}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `mis_csrf=${csrfToken}`, 'x-csrf-token': csrfToken },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200, await login.clone().text());
  const access = extractCookie(login.headers, 'mis_web_access');
  assert.ok(access);
  return { userId, email, password, csrf: csrfToken, access };
}

function authHdr(s) {
  return {
    'Content-Type': 'application/json',
    Cookie: `mis_csrf=${s.csrf}; mis_web_access=${s.access}`,
    'x-csrf-token': s.csrf,
  };
}

async function waitFrames(page, n = 4) {
  await page.evaluate(
    (count) =>
      new Promise((res) => {
        let i = 0;
        const step = () => {
          i += 1;
          if (i >= count) res();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    n,
  );
}

async function loginInBrowser(page, email, password) {
  await page.goto(`${WEB_URL}/login`, { waitUntil: 'networkidle' });
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', password);
  await page.click('button[type="submit"]');
  await page.waitForURL('**/settings/security', { timeout: 15_000 });
}

async function openScore(page, wsId, projId, scoreId) {
  await page.goto(`${WEB_URL}/workspaces/${wsId}/projects/${projId}/scores/${scoreId}`, {
    waitUntil: 'networkidle',
  });
  await page.waitForSelector('[data-testid="piano-roll-workspace"]', { timeout: 15_000 });
  await waitFrames(page, 4);
}

async function getGeo(page) {
  return page.evaluate(() => {
    const grid = document.querySelector('[data-testid="piano-roll-grid-canvas"]');
    const vel = document.querySelector('[data-testid="velocity-lane-canvas"]');
    const cc = document.querySelector('[data-testid="cc64-lane-canvas"]');
    const kb = document.querySelector('[data-testid="piano-roll-keyboard-canvas"]');
    const ruler = document.querySelector('[data-testid="piano-roll-ruler-canvas"]');
    const gr = grid.getBoundingClientRect();
    const toBox = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    };
    return {
      grid: toBox(grid),
      vel: toBox(vel),
      cc: toBox(cc),
      kb: toBox(kb),
      ruler: toBox(ruler),
      scrollX: Number(grid.dataset.scrollX),
      scrollY: Number(grid.dataset.scrollY),
      ppt: Number(grid.dataset.pixelsPerTick),
      rowH: Number(grid.dataset.rowHeight),
    };
  });
}

function tickClientX(geo, tick) {
  return geo.grid.x + Math.max(2, tick * geo.ppt - geo.scrollX);
}

function midiClientY(geo, midi) {
  return geo.grid.y + ((108 - midi) * geo.rowH - geo.scrollY) + geo.rowH / 2;
}

const LANE_PAD = 8;
function velClientY(velBox, velocity) {
  const usable = Math.max(1, velBox.height - LANE_PAD * 2);
  return velBox.y + velBox.height - LANE_PAD - ((velocity - 1) / 126) * usable;
}
function ccClientY(ccBox, value) {
  const usable = Math.max(1, ccBox.height - LANE_PAD * 2);
  return ccBox.y + ccBox.height - LANE_PAD - (value / 127) * usable;
}

async function seedScore(session, wsId, projId, title, notes, controls = []) {
  const cr = await fetch(`${API_URL}/api/v1/workspaces/${wsId}/scores`, {
    method: 'POST',
    headers: authHdr(session),
    body: JSON.stringify({ projectId: projId, title }),
  });
  assert.equal(cr.status, 201, await cr.clone().text());
  const created = await cr.json();
  let doc = createEmptyPianoScore({
    scoreId: created.score.id,
    workspaceId: wsId,
    projectId: projId,
    title,
    revisionId: created.revision.id,
    ppq: 480,
    tempoBpm: 120,
    timeSignature: { numerator: 4, denominator: 4 },
  });
  doc.source_provenance = {
    source_type: 'ai_transcription',
    provider_id: 'basic-pitch',
    model_id: 'basic-pitch-onnx',
    model_version: '0.4.0',
  };
  doc.tracks[0].notes = notes;
  doc.tracks[0].control_events = controls;
  doc.duration_ticks = 480 * 16;
  doc = synchronizeDerivedSeconds(doc);

  const sv = await fetch(`${API_URL}/api/v1/workspaces/${wsId}/scores/${created.score.id}/revisions`, {
    method: 'POST',
    headers: authHdr(session),
    body: JSON.stringify({
      expectedParentRevisionId: created.revision.id,
      expectedVersion: created.score.version,
      document: doc,
      source: 'USER_EDIT',
      changeSummary: 'Seed AI notes',
    }),
  });
  assert.equal(sv.status, 201, await sv.clone().text());
  return { scoreId: created.score.id, saved: await sv.json() };
}

async function fetchScore(session, wsId, scoreId) {
  const r = await fetch(`${API_URL}/api/v1/workspaces/${wsId}/scores/${scoreId}`, {
    headers: authHdr(session),
  });
  assert.equal(r.status, 200);
  return r.json();
}

const runId = randomUUID().slice(0, 8);
const emailDelivery = new InMemoryEmailDeliveryAdapter();
const prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 12 });
const mediaConfig = loadMediaConfig({
  NODE_ENV: 'test',
  S3_ENDPOINT: 'http://127.0.0.1:9000',
  S3_BUCKET_MEDIA: 'mis-media-private-dev',
  S3_ACCESS_KEY_ID: 'CHANGE_ME_LOCAL_DEV_ONLY',
  S3_SECRET_ACCESS_KEY: 'CHANGE_ME_LOCAL_DEV_ONLY',
  S3_FORCE_PATH_STYLE: 'true',
});
const s3 = new S3ObjectStorageAdapter(mediaConfig);
const app = await createConfiguredApp({
  config: loadAuthConfig({
    NODE_ENV: 'test',
    API_PORT: String(API_PORT),
    JWT_ACCESS_SECRET: JWT_SECRET,
    COOKIE_SECURE: 'false',
    CORS_ALLOWED_ORIGINS: `${WEB_URL},http://localhost:3001`,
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
  emailDelivery,
  rateLimiter: new RateLimiterService(),
});
await app.listen(API_PORT);
await waitForHttp(`${API_URL}/api/v1/auth/csrf`);
console.log(`[E2E_06_2] NestJS API listening on ${API_URL}`);

const nextBin = resolve('d:/music/apps/web/node_modules/next/dist/bin/next');
const webProc = spawn(process.execPath, [nextBin, 'start', '-p', String(WEB_PORT), '-H', 'localhost'], {
  cwd: 'd:/music/apps/web',
  env: { ...process.env, NODE_ENV: 'production', NEXT_PUBLIC_API_URL: API_URL },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let webStderr = '';
webProc.stderr.on('data', (d) => {
  webStderr += d.toString();
});
await waitForHttp(`${WEB_URL}/login`, 30_000);
console.log(`[E2E_06_2] Next.js server listening on ${WEB_URL}`);

const browser = await chromium.launch({
  executablePath: findChrome(),
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--autoplay-policy=no-user-gesture-required'],
});

const report = {
  runId,
  generatedAt: new Date().toISOString(),
  browserVersion: browser.version(),
  suite1Velocity: null,
  suite2Cc64: null,
  suite3LanesAndSync: null,
  suite4Audition: null,
  suite5ConflictAndReadOnly: null,
};

try {
  const owner = await apiRegisterAndLogin(`e062.own.${runId}@example.com`, 'Owner!StrongPass2026', 'Owner 062');
  const { workspace: ws } = await (
    await fetch(`${API_URL}/api/v1/workspaces`, {
      method: 'POST',
      headers: authHdr(owner),
      body: JSON.stringify({ name: `E062 WS ${runId}` }),
    })
  ).json();
  const { project: proj } = await (
    await fetch(`${API_URL}/api/v1/workspaces/${ws.id}/projects`, {
      method: 'POST',
      headers: authHdr(owner),
      body: JSON.stringify({ name: `E062 Proj ${runId}`, projectType: 'PIANO_TRANSCRIPTION' }),
    })
  ).json();

  const makeNote = (id, pitch, onset, vel, src = null) => ({
    note_id: id,
    pitch_midi: pitch,
    onset_ticks: onset,
    duration_ticks: 360,
    onset_seconds: onset * (0.5 / 480),
    duration_seconds: 360 * (0.5 / 480),
    velocity: vel,
    release_velocity: null,
    confidence: src ? 0.91 : null,
    source_note_id: src,
    source_segment_id: src ? 'seg_0' : null,
  });

  // =========================================================================
  // SUITE 1 — Velocity Lane
  // =========================================================================
  {
    const { scoreId } = await seedScore(owner, ws.id, proj.id, `Vel ${runId}`, [
      makeNote('ai_null_a', 60, 0, null, 'bp_1'),
      makeNote('ai_null_b', 64, 480, null, 'bp_2'),
      makeNote('num_a', 67, 960, 70),
      makeNote('num_b', 62, 1440, 100),
    ]);

    const ctx = await browser.newContext({ viewport: { width: 1400, height: 1100 } });
    const page = await ctx.newPage();
    await loginInBrowser(page, owner.email, owner.password);
    await openScore(page, ws.id, proj.id, scoreId);
    await page.selectOption('[data-testid="snap-select"]', 'quarter');
    await waitFrames(page, 2);

    const g1 = await getGeo(page);
    // Drag ai_null_a stem (tick 0) from reference 80 up to ~115
    const xA = tickClientX(g1, 0);
    await page.mouse.move(xA, velClientY(g1.vel, 80));
    await page.mouse.down();
    await page.mouse.move(xA, velClientY(g1.vel, 115), { steps: 5 });
    await page.mouse.up();
    await waitFrames(page, 3);

    const readoutAfterDrag = await page.textContent('[data-testid="selected-velocity-readout"]');
    const draggedVal = Number.parseInt(readoutAfterDrag ?? '', 10);
    assert.ok(draggedVal >= 108 && draggedVal <= 122, `unexpected dragged vel: ${readoutAfterDrag}`);
    assert.equal(await page.getAttribute('[data-testid="save-status"]', 'data-save-status'), 'dirty');

    // Ctrl+click num_a (tick 960) & num_b (tick 1440) after selecting num_a, then set velocity = 112 via inspector
    const g2 = await getGeo(page);
    await page.mouse.click(tickClientX(g2, 960 + 180), midiClientY(g2, 67));
    await page.keyboard.down('Control');
    await page.mouse.click(tickClientX(g2, 1440 + 180), midiClientY(g2, 62));
    await page.keyboard.up('Control');
    await waitFrames(page, 2);
    const mixedReadout = await page.textContent('[data-testid="selected-velocity-readout"]');
    assert.ok(mixedReadout?.includes('Mixed'), `expected Mixed readout, got ${mixedReadout}`);
    await page.fill('[data-testid="selected-velocity-input"]', '112');
    await page.press('[data-testid="selected-velocity-input"]', 'Enter');
    await waitFrames(page, 2);
    assert.equal(await page.textContent('[data-testid="selected-velocity-readout"]'), '112');

    // Set default new note velocity to 96, draw manual note at tick 2400
    await page.selectOption('[data-testid="default-velocity-select"]', '96');
    await page.click('[data-testid="tool-draw"]');
    await page.mouse.click(tickClientX(g2, 2420), midiClientY(g2, 65));
    await waitFrames(page, 2);

    // Save via Ctrl+S
    const [saveResp] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/scores/${scoreId}/revisions`)),
      page.keyboard.press('Control+s'),
    ]);
    assert.equal(saveResp.status(), 201);
    await page.waitForSelector('[data-testid="save-success-banner"]');

    // Reload and verify via real API
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="piano-roll-workspace"]');
    assert.equal(await page.textContent('[data-testid="note-count"]'), '5 notes');

    const loaded = await fetchScore(owner, ws.id, scoreId);
    const byId = new Map(loaded.document.tracks[0].notes.map((n) => [n.note_id, n]));
    assert.equal(byId.get('ai_null_a').velocity, draggedVal);
    assert.equal(byId.get('ai_null_a').source_note_id, 'bp_1');
    assert.equal(byId.get('ai_null_b').velocity, null, 'untouched AI null velocity MUST stay null!');
    assert.equal(byId.get('num_a').velocity, 112);
    assert.equal(byId.get('num_b').velocity, 112);
    const manual = loaded.document.tracks[0].notes.find((n) => n.onset_ticks === 2400);
    assert.equal(manual.velocity, 96);

    // Test Set null + Undo + Redo on ai_null_a
    const g3 = await getGeo(page);
    await page.mouse.click(tickClientX(g3, 180), midiClientY(g3, 60));
    await page.click('[data-testid="selected-velocity-clear"]');
    assert.equal(await page.textContent('[data-testid="selected-velocity-readout"]'), 'Unset (null)');
    await page.keyboard.press('Control+z');
    assert.equal(await page.textContent('[data-testid="selected-velocity-readout"]'), String(draggedVal));
    await page.keyboard.press('Control+y');
    assert.equal(await page.textContent('[data-testid="selected-velocity-readout"]'), 'Unset (null)');

    report.suite1Velocity = {
      status: 'VERIFIED',
      draggedVelocity: draggedVal,
      untouchedAiNullPreserved: true,
      provenancePreserved: true,
      multiNoteInspectorEdit: 112,
      newManualNoteVelocity: 96,
      setNullUndoRedoVerified: true,
    };
    console.log('[SUITE_1_PASS]', JSON.stringify(report.suite1Velocity));
    await ctx.close();
  }

  // =========================================================================
  // SUITE 2 — Sustain Pedal (CC64) Lane
  // =========================================================================
  {
    const { scoreId } = await seedScore(owner, ws.id, proj.id, `CC64 ${runId}`, [
      makeNote('n1', 60, 0, 90),
    ]);
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 1100 } });
    const page = await ctx.newPage();
    await loginInBrowser(page, owner.email, owner.password);
    await openScore(page, ws.id, proj.id, scoreId);
    await page.selectOption('[data-testid="snap-select"]', 'quarter');
    await waitFrames(page, 2);
    assert.equal(await page.textContent('[data-testid="cc64-count"]'), '0 CC64');

    const g = await getGeo(page);
    // Click upper half at tick 0 -> ON (127)
    await page.mouse.click(tickClientX(g, 0), ccClientY(g.cc, 118));
    // Click lower half at tick 1920 -> OFF (0)
    await page.mouse.click(tickClientX(g, 1920), ccClientY(g.cc, 10));
    // Shift+click middle at tick 960 -> exact value (~80)
    await page.keyboard.down('Shift');
    await page.mouse.click(tickClientX(g, 960), ccClientY(g.cc, 80));
    await page.keyboard.up('Shift');
    await waitFrames(page, 2);
    assert.equal(await page.textContent('[data-testid="cc64-count"]'), '3 CC64');

    // Double-click tick 0 node -> toggle 127 -> 0, then undo -> 127
    await page.mouse.dblclick(tickClientX(g, 0), ccClientY(g.cc, 127));
    await waitFrames(page, 2);
    assert.equal(await page.textContent('[data-testid="selected-cc64-readout"]'), 'OFF (0)');
    await page.keyboard.press('Control+z');
    await waitFrames(page, 2);
    assert.equal(await page.textContent('[data-testid="selected-cc64-readout"]'), 'ON (127)');

    // Click tick 960 node, set exact 64 via inspector, delete, undo
    const x960 = tickClientX(g, 960);
    await page.mouse.click(x960, ccClientY(g.cc, 80));
    await page.fill('[data-testid="selected-cc64-input"]', '64');
    await page.press('[data-testid="selected-cc64-input"]', 'Enter');
    await waitFrames(page, 2);
    assert.equal(await page.textContent('[data-testid="selected-cc64-readout"]'), 'ON (64)');

    await page.click('[data-testid="delete-cc64-btn"]');
    assert.equal(await page.textContent('[data-testid="cc64-count"]'), '2 CC64');
    await page.keyboard.press('Control+z');
    assert.equal(await page.textContent('[data-testid="cc64-count"]'), '3 CC64');

    // Drag tick 960 (val 64) right by 1 quarter note to tick 1440 (keep Y identical!)
    const y64 = ccClientY(g.cc, 64);
    await page.mouse.move(x960, y64);
    await page.mouse.down();
    await page.mouse.move(tickClientX(g, 1440), y64, { steps: 5 });
    await page.mouse.up();
    await waitFrames(page, 2);

    // Save & reload
    const [svResp] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/scores/${scoreId}/revisions`)),
      page.keyboard.press('Control+s'),
    ]);
    assert.equal(svResp.status(), 201);
    await page.waitForSelector('[data-testid="save-success-banner"]');
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="piano-roll-workspace"]');
    assert.equal(await page.textContent('[data-testid="cc64-count"]'), '3 CC64');

    const loaded = await fetchScore(owner, ws.id, scoreId);
    const evs = loaded.document.tracks[0].control_events;
    assert.deepEqual(
      evs.map((e) => ({ tick: e.tick, value: e.value, type: e.type, cc: e.controller_number })),
      [
        { tick: 0, value: 127, type: 'sustain_pedal', cc: 64 },
        { tick: 1440, value: 64, type: 'sustain_pedal', cc: 64 },
        { tick: 1920, value: 0, type: 'sustain_pedal', cc: 64 },
      ],
    );

    report.suite2Cc64 = { status: 'VERIFIED', persistedEvents: evs.length, ticksAndValues: evs.map((e) => [e.tick, e.value]) };
    console.log('[SUITE_2_PASS]', JSON.stringify(report.suite2Cc64));
    await ctx.close();
  }

  // =========================================================================
  // SUITE 3 — Lane Visibility, Collapse, Resize & Zoom/Scroll/Playhead Sync
  // =========================================================================
  {
    const { scoreId } = await seedScore(owner, ws.id, proj.id, `Lanes ${runId}`, [makeNote('n1', 60, 0, 80)]);
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 1100 } });
    const page = await ctx.newPage();
    await loginInBrowser(page, owner.email, owner.password);
    await openScore(page, ws.id, proj.id, scoreId);

    const before = await getGeo(page);
    // Toggle velocity lane off & on
    await page.click('[data-testid="toggle-velocity-lane"]');
    assert.equal(await page.locator('[data-testid="velocity-lane"]').count(), 0);
    await page.click('[data-testid="toggle-velocity-lane"]');
    assert.equal(await page.locator('[data-testid="velocity-lane"]').count(), 1);
    await waitFrames(page, 2);

    // Collapse & expand CC64 lane
    await page.click('[data-testid="collapse-cc64-lane"]');
    assert.equal(await page.locator('[data-testid="cc64-lane-canvas"]').count(), 0);
    await page.click('[data-testid="collapse-cc64-lane"]');
    assert.equal(await page.locator('[data-testid="cc64-lane-canvas"]').count(), 1);
    await waitFrames(page, 2);

    // Drag velocity lane resize handle down +80px
    const handle = await page.locator('[data-testid="velocity-lane-resize"]').boundingBox();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2 + 80, { steps: 4 });
    await page.mouse.up();
    await waitFrames(page, 3);

    const afterResize = await getGeo(page);
    assert.equal(afterResize.grid.y, before.grid.y, 'grid top must NOT shift on lane resize!');
    assert.equal(afterResize.grid.height, before.grid.height, 'grid height must NOT shift on lane resize!');
    assert.ok(afterResize.vel.height >= before.vel.height + 70, `vel height did not grow: ${before.vel.height} -> ${afterResize.vel.height}`);

    // Horizontal zoom + scroll sync + ruler seek playhead sync
    await page.click('button[title="Zoom In Horizontally"]');
    await waitFrames(page, 2);
    const zoomed = await getGeo(page);
    assert.ok(zoomed.ppt > before.ppt);
    assert.equal(zoomed.vel.width, zoomed.grid.width);
    assert.equal(zoomed.cc.width, zoomed.grid.width);

    await page.mouse.click(tickClientX(zoomed, 960), zoomed.ruler.y + zoomed.ruler.height / 2);
    await waitFrames(page, 3);
    const transforms = await page.evaluate(() => ({
      vel: document.querySelector('[data-testid="velocity-lane-playhead"]').style.transform,
      cc: document.querySelector('[data-testid="cc64-lane-playhead"]').style.transform,
      velDisplay: document.querySelector('[data-testid="velocity-lane-playhead"]').style.display,
    }));
    assert.equal(transforms.velDisplay, 'block');
    assert.equal(transforms.vel, transforms.cc);
    assert.notEqual(transforms.vel, 'translate3d(0px, 0, 0)');

    report.suite3LanesAndSync = {
      status: 'VERIFIED',
      gridShiftY: afterResize.grid.y - before.grid.y,
      gridShiftH: afterResize.grid.height - before.grid.height,
      velHeightBefore: before.vel.height,
      velHeightAfter: afterResize.vel.height,
      playheadTransform: transforms.vel,
    };
    console.log('[SUITE_3_PASS]', JSON.stringify(report.suite3LanesAndSync));
    await ctx.close();
  }

  // =========================================================================
  // SUITE 4 — Piano Keyboard Audition & Single AudioContext Verification
  // =========================================================================
  {
    const { scoreId } = await seedScore(owner, ws.id, proj.id, `Aud ${runId}`, [makeNote('n1', 60, 0, null, 'bp_a')]);
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 1100 } });
    await ctx.addInitScript(() => {
      window.__audioCtxCount = 0;
      const Orig = window.AudioContext;
      window.AudioContext = class TrackedAudioContext extends Orig {
        constructor(...args) {
          super(...args);
          window.__audioCtxCount += 1;
        }
      };
    });
    const page = await ctx.newPage();
    let revPosts = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/revisions')) revPosts += 1;
    });
    await loginInBrowser(page, owner.email, owner.password);
    await openScore(page, ws.id, proj.id, scoreId);

    const g = await getGeo(page);
    // Pointer down on C4 white key (right side x=54)
    const kbX = g.kb.x + 54;
    const kbY = midiClientY(g, 60);
    await page.mouse.move(kbX, kbY);
    await page.mouse.down();
    await waitFrames(page, 2);
    const activePointer = await page.getAttribute('[data-testid="piano-roll-keyboard-canvas"]', 'data-active-audition');
    assert.equal(activePointer, '60', `expected active 60, got ${activePointer}`);
    await page.mouse.up();
    await waitFrames(page, 2);
    assert.equal(await page.getAttribute('[data-testid="piano-roll-keyboard-canvas"]', 'data-active-audition'), '');

    // Keyboard a11y: focus -> 60, ArrowUp -> 61, hold Space -> active 61 (transport NOT playing!)
    await page.focus('[data-testid="piano-roll-keyboard-canvas"]');
    await waitFrames(page, 2);
    assert.equal(await page.getAttribute('[data-testid="piano-roll-keyboard-canvas"]', 'data-focused-midi'), '60');
    await page.keyboard.press('ArrowUp');
    assert.equal(await page.getAttribute('[data-testid="piano-roll-keyboard-canvas"]', 'data-focused-midi'), '61');
    await page.keyboard.down(' ');
    await waitFrames(page, 2);
    assert.equal(await page.getAttribute('[data-testid="piano-roll-keyboard-canvas"]', 'data-active-audition'), '61');
    assert.equal(await page.getByRole('button', { name: 'Play' }).count(), 1, 'Space on keyboard must NOT start transport!');
    await page.keyboard.up(' ');
    await waitFrames(page, 2);
    assert.equal(await page.getAttribute('[data-testid="piano-roll-keyboard-canvas"]', 'data-active-audition'), '');

    // Hold Enter then blur window -> zero stuck audition keys
    await page.keyboard.down('Enter');
    await waitFrames(page, 1);
    assert.equal(await page.getAttribute('[data-testid="piano-roll-keyboard-canvas"]', 'data-active-audition'), '61');
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await waitFrames(page, 2);
    assert.equal(await page.getAttribute('[data-testid="piano-roll-keyboard-canvas"]', 'data-active-audition'), '');
    await page.keyboard.up('Enter');

    const audioCtxCount = await page.evaluate(() => window.__audioCtxCount);
    assert.equal(audioCtxCount, 1, `expected exactly 1 shared AudioContext, got ${audioCtxCount}`);
    assert.equal(await page.getAttribute('[data-testid="save-status"]', 'data-save-status'), 'saved');
    assert.equal(revPosts, 0);
    assert.equal(await page.textContent('[data-testid="note-count"]'), '1 note');

    report.suite4Audition = {
      status: 'VERIFIED',
      audioContextCount: audioCtxCount,
      pointerAuditionVerified: true,
      keyboardA11yVerified: true,
      blurReleaseVerified: true,
      revisionPostsSent: revPosts,
    };
    console.log('[SUITE_4_PASS]', JSON.stringify(report.suite4Audition));
    await ctx.close();
  }

  // =========================================================================
  // SUITE 5 — HTTP 409 Conflict Preservation + VIEWER Read-Only Guard
  // =========================================================================
  {
    const { scoreId } = await seedScore(owner, ws.id, proj.id, `Conf ${runId}`, [makeNote('n1', 60, 0, 70)]);
    const ctxA = await browser.newContext({ viewport: { width: 1400, height: 1100 } });
    const ctxB = await browser.newContext({ viewport: { width: 1400, height: 1100 } });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    await Promise.all([
      loginInBrowser(pageA, owner.email, owner.password),
      loginInBrowser(pageB, owner.email, owner.password),
    ]);
    await Promise.all([
      openScore(pageA, ws.id, proj.id, scoreId),
      openScore(pageB, ws.id, proj.id, scoreId),
    ]);

    // A sets velocity=105 & adds CC64 ON@0, saves
    const gA = await getGeo(pageA);
    await pageA.mouse.click(tickClientX(gA, 180), midiClientY(gA, 60));
    await pageA.fill('[data-testid="selected-velocity-input"]', '105');
    await pageA.press('[data-testid="selected-velocity-input"]', 'Enter');
    await pageA.mouse.click(tickClientX(gA, 0), ccClientY(gA.cc, 120));
    await Promise.all([
      pageA.waitForResponse((r) => r.request().method() === 'POST' && r.status() === 201),
      pageA.keyboard.press('Control+s'),
    ]);

    // B sets velocity=42 & adds 2 CC64 events, saves -> HTTP 409!
    const gB = await getGeo(pageB);
    await pageB.mouse.click(tickClientX(gB, 180), midiClientY(gB, 60));
    await pageB.fill('[data-testid="selected-velocity-input"]', '42');
    await pageB.press('[data-testid="selected-velocity-input"]', 'Enter');
    await pageB.mouse.click(tickClientX(gB, 0), ccClientY(gB.cc, 120));
    await pageB.mouse.click(tickClientX(gB, 960), ccClientY(gB.cc, 5));
    const [resp409] = await Promise.all([
      pageB.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/revisions')),
      pageB.keyboard.press('Control+s'),
    ]);
    assert.equal(resp409.status(), 409);
    await pageB.waitForSelector('[data-testid="conflict-banner"]');
    // B's local unsaved edits remain intact!
    assert.equal(await pageB.textContent('[data-testid="cc64-count"]'), '2 CC64');
    const gB2 = await getGeo(pageB);
    await pageB.mouse.click(tickClientX(gB2, 180), midiClientY(gB2, 60));
    assert.equal(await pageB.textContent('[data-testid="selected-velocity-readout"]'), '42');
    // Server still holds A's revision
    const serverDoc = await fetchScore(owner, ws.id, scoreId);
    assert.equal(serverDoc.document.tracks[0].notes[0].velocity, 105);
    assert.equal(serverDoc.document.tracks[0].control_events.length, 1);

    await ctxA.close();
    await ctxB.close();

    // VIEWER read-only guard: blocks velocity & CC64 edits, allows audition!
    const viewer = await apiRegisterAndLogin(`e062.view.${runId}@example.com`, 'View!StrongPass2026', 'Viewer 062');
    const invRes = await fetch(`${API_URL}/api/v1/workspaces/${ws.id}/invitations`, {
      method: 'POST',
      headers: authHdr(owner),
      body: JSON.stringify({ email: viewer.email, role: 'VIEWER' }),
    });
    assert.equal(invRes.status, 201);
    const invMail = emailDelivery.sent.slice().reverse().find((m) => m.to === viewer.email && m.template === 'WORKSPACE_INVITATION');
    const accRes = await fetch(`${API_URL}/api/v1/invitations/${invMail.token}/accept`, {
      method: 'POST',
      headers: authHdr(viewer),
      body: JSON.stringify({}),
    });
    assert.equal(accRes.status, 200);

    const ctxV = await browser.newContext({ viewport: { width: 1400, height: 1100 } });
    const pageV = await ctxV.newPage();
    let viewerPosts = 0;
    pageV.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/revisions')) viewerPosts += 1;
    });
    await loginInBrowser(pageV, viewer.email, viewer.password);
    await openScore(pageV, ws.id, proj.id, scoreId);
    await pageV.waitForSelector('[data-testid="read-only-banner"]');
    assert.equal(await pageV.isDisabled('[data-testid="default-velocity-select"]'), true);

    const gV = await getGeo(pageV);
    // Try clicking CC64 lane -> remains 1 CC64
    await pageV.mouse.click(tickClientX(gV, 1440), ccClientY(gV.cc, 120));
    assert.equal(await pageV.textContent('[data-testid="cc64-count"]'), '1 CC64');
    // Try dragging velocity stem -> stays 105 & saved
    await pageV.mouse.move(tickClientX(gV, 0), velClientY(gV.vel, 105));
    await pageV.mouse.down();
    await pageV.mouse.move(tickClientX(gV, 0), velClientY(gV.vel, 20), { steps: 3 });
    await pageV.mouse.up();
    assert.equal(await pageV.textContent('[data-testid="selected-velocity-readout"]'), '105');
    assert.equal(await pageV.getAttribute('[data-testid="save-status"]', 'data-save-status'), 'saved');
    // Audition still works for VIEWER!
    await pageV.mouse.move(gV.kb.x + 54, midiClientY(gV, 60));
    await pageV.mouse.down();
    await waitFrames(pageV, 2);
    assert.equal(await pageV.getAttribute('[data-testid="piano-roll-keyboard-canvas"]', 'data-active-audition'), '60');
    await pageV.mouse.up();
    assert.equal(viewerPosts, 0);

    await ctxV.close();
    report.suite5ConflictAndReadOnly = {
      status: 'VERIFIED',
      conflictStatus: 409,
      contextBEditsPreserved: true,
      contextARevisionIntact: true,
      viewerBlockedMutations: true,
      viewerAuditionAllowed: true,
      viewerPosts,
    };
    console.log('[SUITE_5_PASS]', JSON.stringify(report.suite5ConflictAndReadOnly));
  }

  writeFileSync(
    'd:/music/.local-assets/phase06-2-e2e-report.json',
    JSON.stringify(report, null, 2),
  );
  console.log('[E2E_06_2_ALL_PASSED] Saved to d:/music/.local-assets/phase06-2-e2e-report.json');
} catch (err) {
  if (webStderr) console.error('[WEB_STDERR]', webStderr.slice(-2000));
  throw err;
} finally {
  await browser.close().catch(() => undefined);
  if (webProc && !webProc.killed) {
    webProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (!webProc.killed) webProc.kill('SIGKILL');
  }
  await app.close().catch(() => undefined);
  await prisma.$disconnect().catch(() => undefined);
}
