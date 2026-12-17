/**
 * Phase 06.4 — Real Full-Stack Playwright E2E Suite
 * (Revision History, Visual Score Diff Viewer & Safe Restore Workflow).
 *
 * Covers ALL 13 required steps of Section 10 + 409 Restore Concurrency + VIEWER Restrictions:
 *  1. Create score (Rev #1).
 *  2. Edit notes (draw 2 notes in Piano Roll).
 *  3. Save revision (Rev #2, verify factual auto-generated diff summary!).
 *  4. Edit velocity on selected note.
 *  5. Save revision (Rev #3, verify velocity diff summary!).
 *  6. Import MIDI via Import MIDI modal (preview -> confirm -> Rev #4, MIDI_IMPORT).
 *  7. Confirm Rev #4 saved (v4, MIDI_IMPORT).
 *  8. Open Revision History drawer (verify newest-first #4..#1, badges, author, tempo/meter).
 *  9. Compare revisions (verify Diff Panel + Diff Overlay canvas, 0 dirty state, Swap, Next nav, #2 vs #3 velocity diff).
 * 10. Restore old revision #3 (confirmation modal -> Confirm Restore -> 201).
 * 11. Confirm new immutable revision #5 created (v5, RESTORE from #3, 5 total revisions).
 * 12. Reload page.
 * 13. Confirm persisted data matches Rev #3 accurately.
 *  + Restore HTTP 409 optimistic concurrency across 2 browser contexts.
 *  + VIEWER can view History & Compare Diff (0 POSTs), Restore button hidden, API restore 403.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
const JWT_SECRET = 'phase06-4-e2e-jwt-secret-must-be-at-least-32-chars!!';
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
  return { userId, email, password, displayName, csrf: csrfToken, access };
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

async function getGeo(page) {
  return page.evaluate(() => {
    const grid = document.querySelector('[data-testid="piano-roll-grid-canvas"]');
    const r = grid.getBoundingClientRect();
    return {
      x: r.left,
      y: r.top,
      width: r.width,
      height: r.height,
      scrollX: Number(grid.dataset.scrollX),
      scrollY: Number(grid.dataset.scrollY),
      ppt: Number(grid.dataset.pixelsPerTick),
      rowH: Number(grid.dataset.rowHeight),
    };
  });
}

function tickX(g, tick) {
  return g.x + Math.max(4, tick * g.ppt - g.scrollX);
}
function midiY(g, midi) {
  return g.y + ((108 - midi) * g.rowH - g.scrollY) + g.rowH / 2;
}

const runId = randomUUID().slice(0, 8);
const tmpDir = resolve(`d:/music/.local-assets/e2e-06-4-${runId}`);
mkdirSync(tmpDir, { recursive: true });
const midiPath = join(tmpDir, 'import-e2e.mid');
writeFileSync(
  midiPath,
  encodeMidi({
    format: 1,
    ppq: 480,
    tracks: [
      [
        { kind: 'track_name', tick: 0, text: 'Imported Phrase', seq: 1 },
        { kind: 'tempo', tick: 0, microsecondsPerQuarter: 461_538, seq: 2 }, // ~130 BPM
        { kind: 'time_signature', tick: 0, numerator: 3, denominator: 4, seq: 3 },
      ],
      [
        { kind: 'track_name', tick: 0, text: 'Grand Piano', seq: 10 },
        { kind: 'program_change', tick: 0, channel: 0, program: 0, seq: 11 },
        { kind: 'control_change', tick: 0, channel: 0, controller: 64, value: 127, seq: 12 },
        { kind: 'note_on', tick: 0, channel: 0, pitch: 67, velocity: 90, seq: 13 },
        { kind: 'note_off', tick: 480, channel: 0, pitch: 67, releaseVelocity: null, seq: 14 },
        { kind: 'note_on', tick: 480, channel: 0, pitch: 71, velocity: 95, seq: 15 },
        { kind: 'note_off', tick: 960, channel: 0, pitch: 71, releaseVelocity: null, seq: 16 },
        { kind: 'note_on', tick: 960, channel: 0, pitch: 74, velocity: 100, seq: 17 },
        { kind: 'note_off', tick: 1440, channel: 0, pitch: 74, releaseVelocity: null, seq: 18 },
        { kind: 'control_change', tick: 1440, channel: 0, controller: 64, value: 0, seq: 19 },
      ],
    ],
  }).bytes,
);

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
  objectStorage: new S3ObjectStorageAdapter(mediaConfig),
  emailDelivery,
  rateLimiter: new RateLimiterService(),
});
await app.listen(API_PORT);
await waitForHttp(`${API_URL}/api/v1/auth/csrf`);
console.log(`[E2E_06_4] NestJS API listening on ${API_URL}`);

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
console.log(`[E2E_06_4] Next.js server listening on ${WEB_URL}`);

const browser = await chromium.launch({
  executablePath: findChrome(),
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--autoplay-policy=no-user-gesture-required'],
});

const report = {
  runId,
  generatedAt: new Date().toISOString(),
  browserVersion: browser.version(),
  steps1To7CreateEditMidi: null,
  steps8To9HistoryAndDiff: null,
  steps10To13RestoreAndReload: null,
  restoreConcurrency409: null,
  viewerReadOnlyHistory: null,
};

try {
  const owner = await apiRegisterAndLogin(`e064.own.${runId}@example.com`, 'Owner!StrongPass2026', 'Clara Pianist');
  const { workspace: ws } = await (
    await fetch(`${API_URL}/api/v1/workspaces`, {
      method: 'POST',
      headers: authHdr(owner),
      body: JSON.stringify({ name: `E064 WS ${runId}` }),
    })
  ).json();
  const { project: proj } = await (
    await fetch(`${API_URL}/api/v1/workspaces/${ws.id}/projects`, {
      method: 'POST',
      headers: authHdr(owner),
      body: JSON.stringify({ name: `E064 Proj ${runId}`, projectType: 'PIANO_TRANSCRIPTION' }),
    })
  ).json();

  // 1. Create score (Rev #1)
  const created = await (
    await fetch(`${API_URL}/api/v1/workspaces/${ws.id}/scores`, {
      method: 'POST',
      headers: authHdr(owner),
      body: JSON.stringify({ projectId: proj.id, title: `History E2E ${runId}`, tempoBpm: 120 }),
    })
  ).json();
  const scoreId = created.score.id;

  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const page = await ctx.newPage();
  await loginInBrowser(page, owner.email, owner.password);
  await openScore(page, ws.id, proj.id, scoreId);

  // 2. Draw 2 notes (C4@0, E4@480)
  await page.selectOption('[data-testid="snap-select"]', 'quarter');
  await page.click('[data-testid="tool-draw"]');
  const g1 = await getGeo(page);
  await page.mouse.click(tickX(g1, 0), midiY(g1, 60));
  await page.mouse.click(tickX(g1, 480), midiY(g1, 64));
  assert.equal(await page.textContent('[data-testid="note-count"]'), '2 notes');

  // 3. Save Rev #2 with empty input -> triggers factual auto-generated diff summary!
  const [r2Resp] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/revisions')),
    page.keyboard.press('Control+s'),
  ]);
  assert.equal(r2Resp.status(), 201);
  assert.equal(await page.textContent('[data-testid="score-version"]'), 'v2');

  // 4. Select C4 and edit velocity to 108 via inspector
  await page.click('[data-testid="tool-select"]');
  const g2 = await getGeo(page);
  await page.mouse.click(tickX(g2, 120), midiY(g2, 60));
  await page.waitForSelector('[data-testid="selected-velocity-input"]');
  await page.fill('[data-testid="selected-velocity-input"]', '108');
  await page.click('[data-testid="selected-velocity-apply"]');
  assert.equal(await page.textContent('[data-testid="selected-velocity-readout"]'), '108');

  // 5. Save Rev #3 with empty input -> factual velocity diff summary!
  const [r3Resp] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/revisions')),
    page.keyboard.press('Control+s'),
  ]);
  assert.equal(r3Resp.status(), 201);
  assert.equal(await page.textContent('[data-testid="score-version"]'), 'v3');
  const rev3Body = await r3Resp.json();
  const rev3Id = rev3Body.revision.id;
  const rev2Id = rev3Body.revision.parentRevisionId;

  // 6-7. Import MIDI -> Preview -> Confirm -> Rev #4
  await page.click('[data-testid="midi-import-btn"]');
  await page.setInputFiles('[data-testid="midi-import-file-input"]', midiPath);
  await page.waitForSelector('[data-testid="midi-import-preview"]');
  const [r4Resp] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/revisions')),
    page.click('[data-testid="midi-import-confirm-btn"]'),
  ]);
  assert.equal(r4Resp.status(), 201);
  await page.waitForSelector('[data-testid="midi-import-modal"]', { state: 'detached' });
  assert.equal(await page.textContent('[data-testid="score-version"]'), 'v4');
  assert.equal(await page.textContent('[data-testid="note-count"]'), '3 notes');

  report.steps1To7CreateEditMidi = { status: 'VERIFIED', finalVersion: 4 };
  console.log('[E2E_06_4_STEPS_1_7_PASS]', JSON.stringify(report.steps1To7CreateEditMidi));

  // 8. Open Revision History drawer
  await page.click('[data-testid="revision-history-btn"]');
  await page.waitForSelector('[data-testid="revision-history-drawer"]');
  await page.waitForSelector('[data-testid="revision-item-4"]');
  assert.equal(await page.textContent('[data-testid="revision-total-count"]'), '(4)');

  // Verify newest-first order (#4, #3, #2, #1)
  const itemOrder = await page.evaluate(() =>
    [...document.querySelectorAll('[data-testid^="revision-item-"]')].map((el) =>
      el.getAttribute('data-testid'),
    ),
  );
  assert.deepEqual(itemOrder, ['revision-item-4', 'revision-item-3', 'revision-item-2', 'revision-item-1']);
  assert.equal(await page.getAttribute('[data-testid="revision-item-4"]', 'data-is-current'), 'true');
  assert.equal(await page.textContent('[data-testid="revision-source-4"]'), 'MIDI_IMPORT');
  assert.equal(await page.textContent('[data-testid="revision-source-3"]'), 'USER_EDIT');
  assert.ok((await page.textContent('[data-testid="revision-summary-2"]'))?.includes('Added 2 notes'));
  assert.ok((await page.textContent('[data-testid="revision-summary-3"]'))?.toLowerCase().includes('velocity'));
  assert.ok((await page.textContent('[data-testid="revision-item-4"]'))?.includes('Clara Pianist'));
  assert.ok((await page.textContent('[data-testid="revision-item-4"]'))?.includes('3/4'));
  // Current revision has NO Restore button
  assert.equal(await page.locator('[data-testid="restore-rev-4"]').count(), 0);

  // 9. Compare revisions (#3 vs #4, then #2 vs #3 velocity diff)
  await page.click('[data-testid="compare-rev-3"]');
  await page.waitForSelector('[data-testid="score-diff-panel"]');
  await page.waitForSelector('[data-testid="piano-roll-diff-canvas"]');
  await page.waitForSelector('[data-testid="diff-summary-stats"]');
  // Diff mode MUST NOT set dirty state!
  assert.equal(await page.getAttribute('[data-testid="save-status"]', 'data-save-status'), 'saved');
  const stats34 = await page.textContent('[data-testid="diff-summary-stats"]');
  assert.ok(stats34?.includes('+3 notes') && stats34?.includes('-2 notes'), `Unexpected #3->#4 stats: ${stats34}`);

  // Navigate to next change & swap
  await page.click('[data-testid="diff-next-btn"]');
  await page.click('[data-testid="diff-swap-btn"]');
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="diff-summary-stats"]');
    return el?.textContent?.includes('+2 notes') && el?.textContent?.includes('-3 notes');
  });

  // Switch Base=#2, Compare=#3 -> verify ~1 notes velocity diff & detail strip
  await page.selectOption('[data-testid="diff-base-select"]', rev2Id);
  await page.selectOption('[data-testid="diff-compare-select"]', rev3Id);
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="diff-summary-stats"]');
    return el?.textContent?.includes('~1 notes') && el?.textContent?.includes('=1 unchanged');
  });
  await page.click('[data-testid="diff-next-btn"]');
  const detailText = await page.waitForSelector('[data-testid="diff-focused-detail"]').then((el) => el.textContent());
  assert.ok(detailText?.includes('null → 108') || detailText?.includes('Vel:'), detailText);
  assert.equal(await page.getAttribute('[data-testid="save-status"]', 'data-save-status'), 'saved');

  report.steps8To9HistoryAndDiff = { status: 'VERIFIED', orderVerified: true, overlayRendered: true, dirtyUntouched: true };
  console.log('[E2E_06_4_STEPS_8_9_PASS]', JSON.stringify(report.steps8To9HistoryAndDiff));

  // 10-11. Restore old revision #3 -> confirmation modal -> Confirm -> Rev #5
  await page.click('[data-testid="restore-rev-3"]');
  await page.waitForSelector('[data-testid="restore-revision-modal"]');
  const [restoreResp] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/restore')),
    page.click('[data-testid="restore-confirm-btn"]'),
  ]);
  assert.equal(restoreResp.status(), 201, await restoreResp.text());
  await page.waitForSelector('[data-testid="restore-revision-modal"]', { state: 'detached' });
  await page.waitForSelector('[data-testid="save-success-banner"]');
  assert.equal(await page.textContent('[data-testid="score-version"]'), 'v5');
  assert.equal(await page.textContent('[data-testid="note-count"]'), '2 notes');
  await page.waitForSelector('[data-testid="revision-item-5"]');
  assert.equal(await page.textContent('[data-testid="revision-total-count"]'), '(5)');
  assert.equal(await page.textContent('[data-testid="revision-source-5"]'), 'RESTORE');
  assert.ok((await page.textContent('[data-testid="revision-item-5"]'))?.includes('from #3'));

  // 12-13. Reload page & verify persisted data matches Rev #3
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('[data-testid="piano-roll-workspace"]');
  assert.equal(await page.textContent('[data-testid="score-version"]'), 'v5');
  assert.equal(await page.textContent('[data-testid="note-count"]'), '2 notes');

  const finalScore = await (
    await fetch(`${API_URL}/api/v1/workspaces/${ws.id}/scores/${scoreId}`, { headers: authHdr(owner) })
  ).json();
  assert.equal(finalScore.score.version, 5);
  assert.equal(finalScore.currentRevision.source, 'RESTORE');
  assert.equal(finalScore.currentRevision.restoredFromRevisionId, rev3Id);
  const c4 = finalScore.document.tracks[0].notes.find((n) => n.pitch_midi === 60);
  const e4 = finalScore.document.tracks[0].notes.find((n) => n.pitch_midi === 64);
  assert.equal(c4.velocity, 108);
  assert.strictEqual(e4.velocity, null);

  report.steps10To13RestoreAndReload = { status: 'VERIFIED', restoredVersion: 5, totalRevisions: 5, c4Velocity: 108, e4Velocity: null };
  console.log('[E2E_06_4_STEPS_10_13_PASS]', JSON.stringify(report.steps10To13RestoreAndReload));
  await ctx.close();

  // Restore HTTP 409 optimistic concurrency across 2 browser contexts
  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  await loginInBrowser(pageA, owner.email, owner.password);
  await loginInBrowser(pageB, owner.email, owner.password);
  await openScore(pageA, ws.id, proj.id, scoreId);
  await openScore(pageB, ws.id, proj.id, scoreId);

  await pageA.click('[data-testid="revision-history-btn"]');
  await pageA.waitForSelector('[data-testid="restore-rev-4"]');
  await pageB.click('[data-testid="revision-history-btn"]');
  await pageB.waitForSelector('[data-testid="restore-rev-2"]');

  await pageA.click('[data-testid="restore-rev-4"]');
  const [winA] = await Promise.all([
    pageA.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/restore')),
    pageA.click('[data-testid="restore-confirm-btn"]'),
  ]);
  assert.equal(winA.status(), 201);
  const winABody = await winA.json();

  await pageB.click('[data-testid="restore-rev-2"]');
  const [loseB] = await Promise.all([
    pageB.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/restore')),
    pageB.click('[data-testid="restore-confirm-btn"]'),
  ]);
  assert.equal(loseB.status(), 409);
  await pageB.waitForSelector('[data-testid="restore-conflict-banner"]');
  await ctxA.close();
  await ctxB.close();
  report.restoreConcurrency409 = { status: 'VERIFIED', winnerStatus: 201, loserStatus: 409 };
  console.log('[E2E_06_4_409_PASS]', JSON.stringify(report.restoreConcurrency409));

  // VIEWER can open History & Compare Diff (0 POSTs), Restore button hidden, API restore 403
  const viewer = await apiRegisterAndLogin(`e064.view.${runId}@example.com`, 'View!StrongPass2026', 'Viewer 064');
  await fetch(`${API_URL}/api/v1/workspaces/${ws.id}/invitations`, {
    method: 'POST',
    headers: authHdr(owner),
    body: JSON.stringify({ email: viewer.email, role: 'VIEWER' }),
  });
  const mail = emailDelivery.sent.slice().reverse().find((m) => m.to === viewer.email && m.template === 'WORKSPACE_INVITATION');
  await fetch(`${API_URL}/api/v1/invitations/${mail.token}/accept`, {
    method: 'POST',
    headers: authHdr(viewer),
    body: JSON.stringify({}),
  });

  const ctxV = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pageV = await ctxV.newPage();
  let viewerPosts = 0;
  pageV.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/revisions')) viewerPosts += 1;
  });
  await loginInBrowser(pageV, viewer.email, viewer.password);
  await openScore(pageV, ws.id, proj.id, scoreId);
  await pageV.click('[data-testid="revision-history-btn"]');
  await pageV.waitForSelector('[data-testid="revision-item-6"]');
  assert.equal(await pageV.locator('[data-testid^="restore-rev-"]').count(), 0, 'VIEWER must NOT see Restore buttons');
  await pageV.click('[data-testid="compare-rev-5"]');
  await pageV.waitForSelector('[data-testid="score-diff-panel"]');
  assert.equal(viewerPosts, 0);
  await ctxV.close();

  const vRestore = await fetch(`${API_URL}/api/v1/workspaces/${ws.id}/scores/${scoreId}/revisions/${rev2Id}/restore`, {
    method: 'POST',
    headers: authHdr(viewer),
    body: JSON.stringify({ expectedParentRevisionId: winABody.revision.id, expectedVersion: 6 }),
  });
  assert.equal(vRestore.status, 403);
  report.viewerReadOnlyHistory = { status: 'VERIFIED', canViewAndDiff: true, restoreHidden: true, apiRestoreStatus: 403 };
  console.log('[E2E_06_4_VIEWER_PASS]', JSON.stringify(report.viewerReadOnlyHistory));

  writeFileSync('d:/music/.local-assets/phase06-4-e2e-report.json', JSON.stringify(report, null, 2));
  console.log('[E2E_06_4_ALL_PASSED] Saved to d:/music/.local-assets/phase06-4-e2e-report.json');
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
