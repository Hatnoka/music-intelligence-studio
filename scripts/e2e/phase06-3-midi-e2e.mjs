/**
 * Phase 06.3 — Real Full-Stack Playwright E2E Suite (MIDI Import & Export Interoperability).
 *
 * Runs against REAL infrastructure (ZERO mocked API, ZERO mocked PostgreSQL):
 * - NestJS API (`createConfiguredApp`, port 4000) with `AuthGuard`, signed double-submit CSRF,
 *   CORS allowlist, `FORCE ROW LEVEL SECURITY` (`mis_app`).
 * - Next.js production server (`apps/web`, port 3000).
 * - PostgreSQL 17, Redis 8, RustFS S3.
 * - Real Chrome driven via `playwright-core`.
 *
 * Covers all 12 items of Phase 06.3 Section 10:
 *  1. Import `.mid` into Piano Roll (plus malformed / Format 2 rejection check).
 *  2. Preview (tracks, tempo, time sig, notes, CC64, fidelity report — ZERO POST /revisions).
 *  3. Confirm Import -> 201 new immutable revision (prior revision preserved in history).
 *  4. Save revision verified on UI + multi-track switcher + header metadata (`MIDI_IMPORT`).
 *  5. Reload page & verify persisted Music IR.
 *  6. Export MIDI (options, fidelity report, ZERO POST /revisions).
 *  7. Download `.mid` file and verify binary `MThd` payload.
 *  8. Re-import downloaded `.mid` file.
 *  9. Compare Music IR documents between initial import and re-import (exact musical match).
 * 10. HTTP 409 optimistic concurrency across 2 browser contexts (existing revision intact).
 * 11. VIEWER cannot import (UI hidden + API 403), but CAN export locally (0 POST /revisions).
 * 12. Cross-workspace isolation (outsider from Workspace B gets 403).
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

import { encodeMidi } from '../../packages/midi-io/dist/index.js';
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
const JWT_SECRET = 'phase06-3-e2e-jwt-secret-must-be-at-least-32-chars!!';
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
}

async function fetchScore(session, wsId, scoreId) {
  const r = await fetch(`${API_URL}/api/v1/workspaces/${wsId}/scores/${scoreId}`, {
    headers: authHdr(session),
  });
  assert.equal(r.status, 200, await r.clone().text());
  return r.json();
}

async function createEmptyScore(session, wsId, projId, title) {
  const r = await fetch(`${API_URL}/api/v1/workspaces/${wsId}/scores`, {
    method: 'POST',
    headers: authHdr(session),
    body: JSON.stringify({ projectId: projId, title }),
  });
  assert.equal(r.status, 201, await r.clone().text());
  return r.json();
}

function normalizeForCompare(doc) {
  return {
    ppq: doc.ppq,
    tempo_map: doc.tempo_map.map((t) => ({ tick: t.tick, bpm: Math.round(t.bpm * 1000) / 1000 })),
    time_signature_map: doc.time_signature_map,
    key_signature_map: doc.key_signature_map,
    tracks: doc.tracks.map((t) => ({
      name: t.name,
      channel: t.channel,
      instrument_type: t.instrument_type,
      instrument_program: t.instrument_program,
      notes: t.notes.map((n) => ({
        note_id: n.note_id,
        pitch_midi: n.pitch_midi,
        onset_ticks: n.onset_ticks,
        duration_ticks: n.duration_ticks,
        velocity: n.velocity,
        release_velocity: n.release_velocity,
      })),
      control_events: t.control_events.map((c) => ({
        type: c.type,
        tick: c.tick,
        value: c.value,
        controller_number: c.controller_number ?? null,
      })),
    })),
  };
}

function buildTestMidiFiles(tmpDir) {
  // Primary multi-track MIDI: 2 tracks, tempo change (120 -> 96), time sig change (4/4 -> 3/4), key sig G major, CC64
  const primary = encodeMidi({
    format: 1,
    ppq: 480,
    tracks: [
      [
        { kind: 'track_name', tick: 0, text: 'Nocturne E2E', seq: 1 },
        { kind: 'tempo', tick: 0, microsecondsPerQuarter: 500_000, seq: 2 },
        { kind: 'time_signature', tick: 0, numerator: 4, denominator: 4, seq: 3 },
        { kind: 'key_signature', tick: 0, fifths: 1, mode: 'major', seq: 4 },
        { kind: 'tempo', tick: 1920, microsecondsPerQuarter: 625_000, seq: 5 },
        { kind: 'time_signature', tick: 1920, numerator: 3, denominator: 4, seq: 6 },
      ],
      [
        { kind: 'track_name', tick: 0, text: 'Grand Piano', seq: 10 },
        { kind: 'program_change', tick: 0, channel: 0, program: 0, seq: 11 },
        { kind: 'control_change', tick: 0, channel: 0, controller: 64, value: 127, seq: 12 },
        { kind: 'note_on', tick: 0, channel: 0, pitch: 67, velocity: 88, seq: 13 },
        { kind: 'note_off', tick: 480, channel: 0, pitch: 67, releaseVelocity: 40, seq: 14 },
        { kind: 'note_on', tick: 480, channel: 0, pitch: 71, velocity: 92, seq: 15 },
        { kind: 'note_off', tick: 960, channel: 0, pitch: 71, releaseVelocity: null, seq: 16 },
        { kind: 'note_on', tick: 960, channel: 0, pitch: 74, velocity: 96, seq: 17 },
        { kind: 'note_off', tick: 1920, channel: 0, pitch: 74, releaseVelocity: null, seq: 18 },
        { kind: 'control_change', tick: 1920, channel: 0, controller: 64, value: 0, seq: 19 },
        { kind: 'control_change', tick: 1920, channel: 0, controller: 64, value: 127, seq: 20 },
        { kind: 'note_on', tick: 1920, channel: 0, pitch: 79, velocity: 100, seq: 21 },
        { kind: 'note_off', tick: 2880, channel: 0, pitch: 79, releaseVelocity: null, seq: 22 },
        { kind: 'control_change', tick: 2880, channel: 0, controller: 64, value: 0, seq: 23 },
      ],
      [
        { kind: 'track_name', tick: 0, text: 'Electric Piano', seq: 30 },
        { kind: 'program_change', tick: 0, channel: 1, program: 4, seq: 31 },
        { kind: 'note_on', tick: 0, channel: 1, pitch: 55, velocity: 72, seq: 32 },
        { kind: 'note_off', tick: 960, channel: 1, pitch: 55, releaseVelocity: null, seq: 33 },
        { kind: 'note_on', tick: 960, channel: 1, pitch: 59, velocity: 74, seq: 34 },
        { kind: 'note_off', tick: 1920, channel: 1, pitch: 59, releaseVelocity: null, seq: 35 },
      ],
    ],
  }).bytes;

  const alt = encodeMidi({
    format: 0,
    ppq: 480,
    tracks: [
      [
        { kind: 'track_name', tick: 0, text: 'Alt Conflict MIDI', seq: 1 },
        { kind: 'program_change', tick: 0, channel: 0, program: 0, seq: 2 },
        { kind: 'note_on', tick: 0, channel: 0, pitch: 60, velocity: 111, seq: 3 },
        { kind: 'note_off', tick: 480, channel: 0, pitch: 60, releaseVelocity: null, seq: 4 },
      ],
    ],
  }).bytes;

  // Crafted Format 2 header (unsupported)
  const format2 = Uint8Array.from([
    0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 2, 0, 1, 1, 0xe0,
    0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 4, 0, 0xff, 0x2f, 0x00,
  ]);

  const primaryPath = join(tmpDir, 'nocturne-e2e.mid');
  const altPath = join(tmpDir, 'alt-conflict.mid');
  const format2Path = join(tmpDir, 'unsupported-format2.mid');
  writeFileSync(primaryPath, primary);
  writeFileSync(altPath, alt);
  writeFileSync(format2Path, format2);
  return { primaryPath, altPath, format2Path };
}

const runId = randomUUID().slice(0, 8);
const tmpDir = resolve(`d:/music/.local-assets/e2e-06-3-${runId}`);
mkdirSync(tmpDir, { recursive: true });
const { primaryPath, altPath, format2Path } = buildTestMidiFiles(tmpDir);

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
console.log(`[E2E_06_3] NestJS API listening on ${API_URL}`);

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
console.log(`[E2E_06_3] Next.js server listening on ${WEB_URL}`);

const browser = await chromium.launch({
  executablePath: findChrome(),
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--autoplay-policy=no-user-gesture-required'],
});

const report = {
  runId,
  generatedAt: new Date().toISOString(),
  browserVersion: browser.version(),
  importPreviewAndSave: null,
  exportAndReimportRoundTrip: null,
  concurrency409: null,
  viewerReadOnly: null,
  workspaceIsolation: null,
};

try {
  const owner = await apiRegisterAndLogin(`e063.own.${runId}@example.com`, 'Owner!StrongPass2026', 'Owner 063');
  const { workspace: ws } = await (
    await fetch(`${API_URL}/api/v1/workspaces`, {
      method: 'POST',
      headers: authHdr(owner),
      body: JSON.stringify({ name: `E063 WS ${runId}` }),
    })
  ).json();
  const { project: proj } = await (
    await fetch(`${API_URL}/api/v1/workspaces/${ws.id}/projects`, {
      method: 'POST',
      headers: authHdr(owner),
      body: JSON.stringify({ name: `E063 Proj ${runId}`, projectType: 'PIANO_TRANSCRIPTION' }),
    })
  ).json();

  const created = await createEmptyScore(owner, ws.id, proj.id, `MIDI Target ${runId}`);
  const scoreId = created.score.id;
  const initialRevId = created.revision.id;

  // ---------------------------------------------------------------------------
  // 1–5. Import -> Preview (0 POSTs) -> Confirm -> Save -> Reload
  // ---------------------------------------------------------------------------
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 }, acceptDownloads: true });
  const page = await ctx.newPage();
  let revisionPosts = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/revisions')) revisionPosts += 1;
  });

  await loginInBrowser(page, owner.email, owner.password);
  await openScore(page, ws.id, proj.id, scoreId);

  await page.click('[data-testid="midi-import-btn"]');
  await page.waitForSelector('[data-testid="midi-import-modal"]');

  // Reject Format 2 without saving
  await page.setInputFiles('[data-testid="midi-import-file-input"]', format2Path);
  const errText = await page.waitForSelector('[data-testid="midi-import-error"]').then((el) => el.textContent());
  assert.ok(errText && errText.includes('UNSUPPORTED_MIDI_FORMAT'), `Expected Format 2 error, got: ${errText}`);
  assert.equal(revisionPosts, 0, 'Must NOT POST revision on rejected file');

  // Select valid multi-track MIDI -> preview only, 0 POSTs
  await page.setInputFiles('[data-testid="midi-import-file-input"]', primaryPath);
  await page.waitForSelector('[data-testid="midi-import-preview"]');
  assert.equal(await page.textContent('[data-testid="midi-preview-note-count"]'), '6');
  assert.equal(await page.textContent('[data-testid="midi-preview-cc64-count"]'), '4');
  const tracksText = await page.textContent('[data-testid="midi-preview-tracks"]');
  assert.ok(tracksText?.includes('Grand Piano') && tracksText?.includes('Electric Piano'));
  await page.waitForSelector('[data-testid="midi-import-fidelity-report"]');
  assert.equal(revisionPosts, 0, 'Must NOT POST revision before clicking Confirm Import');

  // Confirm Import -> 201 new immutable revision
  const [importResp] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/revisions')),
    page.click('[data-testid="midi-import-confirm-btn"]'),
  ]);
  assert.equal(importResp.status(), 201, await importResp.text());
  await page.waitForSelector('[data-testid="midi-import-modal"]', { state: 'detached' });
  await page.waitForSelector('[data-testid="save-success-banner"]');
  assert.equal(await page.textContent('[data-testid="score-version"]'), 'v2');
  assert.equal(await page.textContent('[data-testid="note-count"]'), '4 notes'); // track 0 active
  assert.equal(await page.textContent('[data-testid="cc64-count"]'), '4 CC64');
  assert.ok((await page.textContent('[data-testid="score-header-meta"]'))?.includes('MIDI_IMPORT'));

  // Switch active track to Electric Piano (2 notes)
  await page.selectOption('[data-testid="active-track-select"]', 'trk_1');
  assert.equal(await page.textContent('[data-testid="note-count"]'), '2 notes');

  // Verify prior revision #1 still preserved in API revision history
  const revList = await (
    await fetch(`${API_URL}/api/v1/workspaces/${ws.id}/scores/${scoreId}/revisions`, { headers: authHdr(owner) })
  ).json();
  assert.equal(revList.revisions.length, 2);
  assert.ok(revList.revisions.some((r) => r.id === initialRevId));

  // Reload page & verify persisted Music IR
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('[data-testid="piano-roll-workspace"]');
  assert.equal(await page.textContent('[data-testid="score-version"]'), 'v2');
  assert.equal(await page.textContent('[data-testid="note-count"]'), '4 notes');
  assert.equal(await page.textContent('[data-testid="cc64-count"]'), '4 CC64');

  const afterImport = await fetchScore(owner, ws.id, scoreId);
  assert.equal(afterImport.document.source_provenance?.source_type, 'MIDI_IMPORT');
  assert.equal(afterImport.document.tracks.length, 2);
  assert.equal(afterImport.document.tempo_map.length, 2);
  assert.equal(afterImport.document.time_signature_map.length, 2);

  report.importPreviewAndSave = {
    status: 'VERIFIED',
    format2Rejected: true,
    postsBeforeConfirm: 0,
    confirmStatus: 201,
    revisionsPreserved: revList.revisions.length,
    tracksAfterReload: afterImport.document.tracks.length,
    totalNotesAfterReload: 6,
  };
  console.log('[E2E_06_3_IMPORT_PASS]', JSON.stringify(report.importPreviewAndSave));

  // ---------------------------------------------------------------------------
  // 6–9. Export -> Download -> Re-import -> Compare Music IR
  // ---------------------------------------------------------------------------
  const postsBeforeExport = revisionPosts;
  await page.click('[data-testid="midi-export-btn"]');
  await page.waitForSelector('[data-testid="midi-export-modal"]');
  assert.equal(await page.inputValue('[data-testid="midi-export-format-select"]'), '1');
  assert.equal(await page.inputValue('[data-testid="midi-export-ppq-select"]'), '480');

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('[data-testid="midi-export-download-btn"]'),
  ]);
  await page.waitForSelector('[data-testid="midi-export-result"]');
  await page.waitForSelector('[data-testid="midi-export-fidelity-report"]');
  const downloadedPath = join(tmpDir, download.suggestedFilename());
  await download.saveAs(downloadedPath);
  const downloadedBytes = readFileSync(downloadedPath);
  assert.equal(downloadedBytes.subarray(0, 4).toString('ascii'), 'MThd');
  assert.equal(revisionPosts, postsBeforeExport, 'Export MUST NOT create a revision');
  await page.click('[data-testid="midi-export-close-btn"]');

  // Re-import downloaded MIDI into same score as Revision #3
  await page.click('[data-testid="midi-import-btn"]');
  await page.waitForSelector('[data-testid="midi-import-modal"]');
  await page.setInputFiles('[data-testid="midi-import-file-input"]', downloadedPath);
  await page.waitForSelector('[data-testid="midi-import-preview"]');
  const [reimportResp] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/revisions')),
    page.click('[data-testid="midi-import-confirm-btn"]'),
  ]);
  assert.equal(reimportResp.status(), 201, await reimportResp.text());
  await page.waitForSelector('[data-testid="midi-import-modal"]', { state: 'detached' });
  assert.equal(await page.textContent('[data-testid="score-version"]'), 'v3');

  const afterReimport = await fetchScore(owner, ws.id, scoreId);
  assert.deepEqual(normalizeForCompare(afterReimport.document), normalizeForCompare(afterImport.document));

  report.exportAndReimportRoundTrip = {
    status: 'VERIFIED',
    downloadedFileName: download.suggestedFilename(),
    downloadedBytes: downloadedBytes.byteLength,
    postsDuringExport: 0,
    reimportVersion: 3,
    exactMusicalMatch: true,
  };
  console.log('[E2E_06_3_ROUNDTRIP_PASS]', JSON.stringify(report.exportAndReimportRoundTrip));
  await ctx.close();

  // ---------------------------------------------------------------------------
  // 10. HTTP 409 Optimistic Concurrency across 2 browser contexts
  // ---------------------------------------------------------------------------
  const score409 = (await createEmptyScore(owner, ws.id, proj.id, `MIDI 409 ${runId}`)).score.id;
  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  await loginInBrowser(pageA, owner.email, owner.password);
  await loginInBrowser(pageB, owner.email, owner.password);
  await openScore(pageA, ws.id, proj.id, score409);
  await openScore(pageB, ws.id, proj.id, score409);

  // Context A imports primary -> 201 (v2)
  await pageA.click('[data-testid="midi-import-btn"]');
  await pageA.setInputFiles('[data-testid="midi-import-file-input"]', primaryPath);
  await pageA.waitForSelector('[data-testid="midi-import-preview"]');
  const [respA] = await Promise.all([
    pageA.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/revisions')),
    pageA.click('[data-testid="midi-import-confirm-btn"]'),
  ]);
  assert.equal(respA.status(), 201);

  // Context B (stale v1) tries to import alt -> 409
  await pageB.click('[data-testid="midi-import-btn"]');
  await pageB.setInputFiles('[data-testid="midi-import-file-input"]', altPath);
  await pageB.waitForSelector('[data-testid="midi-import-preview"]');
  const [respB] = await Promise.all([
    pageB.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/revisions')),
    pageB.click('[data-testid="midi-import-confirm-btn"]'),
  ]);
  assert.equal(respB.status(), 409);
  await pageB.waitForSelector('[data-testid="midi-import-conflict"]');
  // Close modal -> Context B's existing view remains at v1 / 0 notes, untouched
  await pageB.click('[data-testid="midi-import-cancel-btn"]');
  assert.equal(await pageB.textContent('[data-testid="score-version"]'), 'v1');
  // Server still holds Context A's 2-track revision
  const server409 = await fetchScore(owner, ws.id, score409);
  assert.equal(server409.score.version, 2);
  assert.equal(server409.document.tracks.length, 2);

  await ctxA.close();
  await ctxB.close();
  report.concurrency409 = { status: 'VERIFIED', conflictStatus: 409, serverVersion: 2, contextAIntact: true };
  console.log('[E2E_06_3_409_PASS]', JSON.stringify(report.concurrency409));

  // ---------------------------------------------------------------------------
  // 11. VIEWER cannot import (UI hidden + API 403), CAN export locally
  // ---------------------------------------------------------------------------
  const viewer = await apiRegisterAndLogin(`e063.view.${runId}@example.com`, 'View!StrongPass2026', 'Viewer 063');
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

  const ctxV = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  const pageV = await ctxV.newPage();
  let viewerPosts = 0;
  pageV.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/revisions')) viewerPosts += 1;
  });
  await loginInBrowser(pageV, viewer.email, viewer.password);
  await openScore(pageV, ws.id, proj.id, scoreId);
  await pageV.waitForSelector('[data-testid="read-only-banner"]');
  assert.equal(await pageV.locator('[data-testid="midi-import-btn"]').count(), 0, 'VIEWER must NOT see Import MIDI');

  // VIEWER can still export locally with 0 POSTs
  await pageV.click('[data-testid="midi-export-btn"]');
  await pageV.waitForSelector('[data-testid="midi-export-modal"]');
  const [vDl] = await Promise.all([
    pageV.waitForEvent('download'),
    pageV.click('[data-testid="midi-export-download-btn"]'),
  ]);
  const vPath = join(tmpDir, `viewer-${vDl.suggestedFilename()}`);
  await vDl.saveAs(vPath);
  assert.equal(readFileSync(vPath).subarray(0, 4).toString('ascii'), 'MThd');
  assert.equal(viewerPosts, 0);
  await ctxV.close();

  // Direct API POST by VIEWER -> 403
  const viewerApiPost = await fetch(`${API_URL}/api/v1/workspaces/${ws.id}/scores/${scoreId}/revisions`, {
    method: 'POST',
    headers: authHdr(viewer),
    body: JSON.stringify({
      expectedParentRevisionId: afterReimport.score.currentRevisionId,
      expectedVersion: afterReimport.score.version,
      document: afterReimport.document,
      source: 'USER_EDIT',
      changeSummary: 'Unauthorized viewer import',
    }),
  });
  assert.equal(viewerApiPost.status, 403);
  report.viewerReadOnly = { status: 'VERIFIED', importButtonHidden: true, apiPostStatus: 403, exportAllowed: true };
  console.log('[E2E_06_3_VIEWER_PASS]', JSON.stringify(report.viewerReadOnly));

  // ---------------------------------------------------------------------------
  // 12. Workspace Isolation (outsider gets 403)
  // ---------------------------------------------------------------------------
  const outsider = await apiRegisterAndLogin(`e063.out.${runId}@example.com`, 'Out!StrongPass2026', 'Outsider 063');
  const outGet = await fetch(`${API_URL}/api/v1/workspaces/${ws.id}/scores/${scoreId}`, {
    headers: authHdr(outsider),
  });
  assert.equal(outGet.status, 403);
  const outPost = await fetch(`${API_URL}/api/v1/workspaces/${ws.id}/scores/${scoreId}/revisions`, {
    method: 'POST',
    headers: authHdr(outsider),
    body: JSON.stringify({
      expectedParentRevisionId: afterReimport.score.currentRevisionId,
      expectedVersion: afterReimport.score.version,
      document: afterReimport.document,
      source: 'USER_EDIT',
      changeSummary: 'Cross-workspace attempt',
    }),
  });
  assert.equal(outPost.status, 403);
  report.workspaceIsolation = { status: 'VERIFIED', outsiderGetStatus: 403, outsiderPostStatus: 403 };
  console.log('[E2E_06_3_ISOLATION_PASS]', JSON.stringify(report.workspaceIsolation));

  writeFileSync('d:/music/.local-assets/phase06-3-e2e-report.json', JSON.stringify(report, null, 2));
  console.log('[E2E_06_3_ALL_PASSED] Saved to d:/music/.local-assets/phase06-3-e2e-report.json');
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
  rmSync(tmpDir, { recursive: true, force: true });
}
