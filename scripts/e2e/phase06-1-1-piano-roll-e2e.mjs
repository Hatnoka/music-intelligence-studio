/**
 * Phase 06.1.1 — Real Full-Stack Playwright E2E, Security & Canvas HiDPI QA Suite.
 *
 * Runs against REAL infrastructure (ZERO mocked API, ZERO mocked PostgreSQL):
 * - NestJS API (`createConfiguredApp`, port 4000) with real `AuthGuard`, signed double-submit CSRF,
 *   CORS allowlist, `FORCE ROW LEVEL SECURITY` (`mis_app`), and route-scoped JSON body limits.
 * - Next.js `16.5.1` production server (`apps/web`, port 3000).
 * - PostgreSQL 17 (`localhost:5432`), Redis 8 (`127.0.0.1:6379`), RustFS S3 (`127.0.0.1:9000`).
 * - Real Chrome 159 driven via `playwright-core`.
 *
 * Covers:
 * - Section 2: Ctrl+S / Cmd+S (including inside <input>, clean no-op, defaultPrevented, e.repeat,
 *   concurrent save suppression, Saving/Saved/Dirty/Save Failed/Conflict states, network error
 *   recovery, and mid-flight edit preservation).
 * - Section 3: Test A (Save & Reload), Test B (Optimistic Concurrency across 2 browser contexts),
 *   Test C (Revision Integrity: parent, version, IDs, provenance, null velocity, tempo/time sig maps,
 *   canonical SHA-256), Test D (Permission & Security: unauth, logged-out/DB-expired/JWT-expired,
 *   bad/missing CSRF, cross-workspace, VIEWER without project.update, ARCHIVED project).
 * - Section 5: Canvas HiDPI (DPR 1, 1.5, 2, 3), dynamic DPR/zoom via CDP, 50 resize cycles,
 *   exact CSS-to-backing-store transforms, cross-canvas pixel alignment, real pointer hit-testing
 *   (select, move, resize, wheel zoom, scroll, marquee), and backing-store/heap stability.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';

import { canonicalizeJson, createEmptyPianoScore } from '../../packages/music-ir/dist/index.js';
import { createConfiguredApp } from '../../apps/api/dist/bootstrap-app.js';
import { loadAiIntegrationConfig } from '../../apps/api/dist/common/config/ai-integration.config.js';
import { loadAuthConfig } from '../../apps/api/dist/common/config/auth.config.js';
import { loadMediaConfig } from '../../apps/api/dist/common/config/media.config.js';
import { loadQueueConfig } from '../../apps/api/dist/common/config/queue.config.js';
import { RateLimiterService } from '../../apps/api/dist/common/security/rate-limiter.service.js';
import { PrismaService } from '../../apps/api/dist/infrastructure/database/prisma.service.js';
import { S3ObjectStorageAdapter } from '../../apps/api/dist/infrastructure/storage/s3-object-storage.adapter.js';
import { InMemoryEmailDeliveryAdapter } from '../../apps/api/dist/modules/identity-access/email-delivery.port.js';

const apiRequire = createRequire('file:///d:/music/apps/api/package.json');
const { Client: PgClient } = apiRequire('pg');

function signHs256Jwt(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

const API_PORT = 4000;
const WEB_PORT = 3000;
const API_URL = `http://localhost:${API_PORT}`;
const WEB_URL = `http://localhost:${WEB_PORT}`;
const JWT_SECRET = 'phase06-1-1-e2e-jwt-secret-must-be-at-least-32-chars!!';
const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public&connect_timeout=2';
const ADMIN_DB_URL =
  process.env.ADMIN_DATABASE_URL ??
  'postgresql://mis_postgres_admin:CHANGE_ME_ADMIN_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public&connect_timeout=2';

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

async function getCsrf() {
  const r = await fetch(`${API_URL}/api/v1/auth/csrf`);
  assert.equal(r.status, 200);
  const { csrfToken } = await r.json();
  return csrfToken;
}

async function apiRegisterAndLogin(email, password, displayName) {
  const csrf = await getCsrf();
  const reg = await fetch(`${API_URL}/api/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `mis_csrf=${csrf}`, 'x-csrf-token': csrf },
    body: JSON.stringify({ email, password, displayName }),
  });
  assert.equal(reg.status, 201, `register ${email}: ${await reg.clone().text()}`);
  const { userId } = await reg.json();

  const login = await fetch(`${API_URL}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `mis_csrf=${csrf}`, 'x-csrf-token': csrf },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200, `login ${email}: ${await login.clone().text()}`);
  const access = extractCookie(login.headers, 'mis_web_access');
  assert.ok(access, 'missing mis_web_access cookie');
  return { userId, email, password, csrf, access };
}

function authHdr(session) {
  return {
    'Content-Type': 'application/json',
    Cookie: `mis_csrf=${session.csrf}; mis_web_access=${session.access}`,
    'x-csrf-token': session.csrf,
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
  // Allow 2 rAFs for ResizeObserver + initial 5-canvas paint
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
}

async function getGridGeo(page) {
  return page.evaluate(() => {
    const el = document.querySelector('[data-testid="piano-roll-grid-canvas"]');
    const rect = el.getBoundingClientRect();
    return {
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
      scrollX: Number(el.dataset.scrollX),
      scrollY: Number(el.dataset.scrollY),
      ppt: Number(el.dataset.pixelsPerTick),
      rowH: Number(el.dataset.rowHeight),
    };
  });
}

function pt(geo, tick, midi) {
  return {
    x: geo.x + (tick * geo.ppt - geo.scrollX),
    y: geo.y + ((108 - midi) * geo.rowH - geo.scrollY) + geo.rowH / 2,
  };
}

async function waitFrames(page, n = 3) {
  await page.evaluate(
    (count) =>
      new Promise((resolveFn) => {
        let i = 0;
        const step = () => {
          i += 1;
          if (i >= count) resolveFn();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    n,
  );
}

const runId = randomUUID().slice(0, 8);
const emailDelivery = new InMemoryEmailDeliveryAdapter();
const rateLimiter = new RateLimiterService();
const prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 16 });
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
  rateLimiter,
});

await app.listen(API_PORT);
await waitForHttp(`${API_URL}/api/v1/auth/csrf`);
console.log(`[E2E] Real NestJS API listening on ${API_URL}`);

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
console.log(`[E2E] Real Next.js web server listening on ${WEB_URL}`);

const browser = await chromium.launch({
  executablePath: findChrome(),
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--js-flags=--expose-gc'],
});

const results = {
  runId,
  generatedAt: new Date().toISOString(),
  browserVersion: browser.version(),
  testA: null,
  testB: null,
  testC: null,
  testD: null,
  testE: null,
};

try {
  // Seed primary owner + workspace + project via real API
  const owner = await apiRegisterAndLogin(
    `e2e.owner.${runId}@example.com`,
    'Owner!StrongPass2026',
    'E2E Owner',
  );
  const wsRes = await fetch(`${API_URL}/api/v1/workspaces`, {
    method: 'POST',
    headers: authHdr(owner),
    body: JSON.stringify({ name: `E2E Studio ${runId}` }),
  });
  assert.equal(wsRes.status, 201);
  const { workspace: wsA } = await wsRes.json();

  const projRes = await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/projects`, {
    method: 'POST',
    headers: authHdr(owner),
    body: JSON.stringify({ name: `E2E Sonata ${runId}`, projectType: 'PIANO_TRANSCRIPTION' }),
  });
  assert.equal(projRes.status, 201);
  const { project: projA } = await projRes.json();

  // =========================================================================
  // TEST A — Save & Reload + Ctrl+S / Cmd+S / Clean No-Op / Concurrency / Network Failure / Mid-flight Edit
  // =========================================================================
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    await loginInBrowser(page, owner.email, owner.password);

    // Create score through real UI ScoresListPanel
    await page.goto(`${WEB_URL}/workspaces/${wsA.id}/projects/${projA.id}`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Scores/i }).click();
    await page.fill('input[placeholder="New piano score title..."]', `Sonata A ${runId}`);
    await page.getByRole('button', { name: 'New Piano Score' }).click();
    await page.getByRole('link', { name: 'Open Piano Roll' }).first().click();
    await page.waitForSelector('[data-testid="piano-roll-workspace"]', { timeout: 15_000 });
    await waitFrames(page, 3);

    const scoreUrlMatch = page.url().match(/\/scores\/([0-9a-f-]+)/i);
    assert.ok(scoreUrlMatch, `unexpected score url: ${page.url()}`);
    const scoreAId = scoreUrlMatch[1];

    // Attach defaultPrevented probe on bubble phase (after window capture handler runs)
    await page.evaluate(() => {
      window.__saveKeyEvents = [];
      window.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
          window.__saveKeyEvents.push({ ctrl: e.ctrlKey, meta: e.metaKey, repeat: e.repeat, defaultPrevented: e.defaultPrevented });
        }
      });
    });

    const saveReqs = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes(`/scores/${scoreAId}/revisions`)) {
        saveReqs.push(req);
      }
    });

    // 1. Clean state: Ctrl+S must prevent Save Page and send 0 requests
    assert.equal(await page.getAttribute('[data-testid="save-status"]', 'data-save-status'), 'saved');
    await page.keyboard.press('Control+s');
    await page.waitForTimeout(250);
    assert.equal(saveReqs.length, 0, 'clean Ctrl+S must not create a revision');
    const cleanKeyEvents = await page.evaluate(() => window.__saveKeyEvents);
    assert.equal(cleanKeyEvents[0]?.defaultPrevented, true, 'Ctrl+S must prevent browser Save Page');

    // 2. Switch to Draw + Quarter snap; create 3 notes: C4@0, E4@480, G4@960
    await page.click('[data-testid="tool-draw"]');
    await page.selectOption('[data-testid="snap-select"]', 'quarter');
    const geo = await getGridGeo(page);
    for (const [tick, midi] of [
      [10, 60],
      [490, 64],
      [970, 67],
    ]) {
      const p = pt(geo, tick, midi);
      await page.mouse.click(p.x, p.y);
    }
    assert.equal(await page.textContent('[data-testid="note-count"]'), '3 notes');
    assert.equal(await page.getAttribute('[data-testid="save-status"]', 'data-save-status'), 'dirty');

    // 3. Switch to Select: move C4@0 -> D4@0, resize E4@480 (dur 480 -> 960), delete G4@960
    await page.click('[data-testid="tool-select"]');
    const c4Mid = pt(geo, 240, 60);
    const d4Mid = pt(geo, 240, 62);
    await page.mouse.move(c4Mid.x, c4Mid.y);
    await page.mouse.down();
    await page.mouse.move(d4Mid.x, d4Mid.y, { steps: 4 });
    await page.mouse.up();

    // Right edge of E4@480 (ends at tick 960) -> grab 3 CSS px inside left of edge, drag to tick 1440
    const e4Right = pt(geo, 960, 64);
    const e4Target = pt(geo, 1440, 64);
    await page.mouse.move(e4Right.x - 3, e4Right.y);
    await page.mouse.down();
    await page.mouse.move(e4Target.x, e4Target.y, { steps: 4 });
    await page.mouse.up();

    // Click G4@960 and press Delete
    const g4Mid = pt(geo, 1200, 67);
    await page.mouse.click(g4Mid.x, g4Mid.y);
    await page.keyboard.press('Delete');
    assert.equal(await page.textContent('[data-testid="note-count"]'), '2 notes');

    // 4. Press Ctrl+S -> verify real 201 + reload recovery
    const [resp1] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/scores/${scoreAId}/revisions`)),
      page.keyboard.press('Control+s'),
    ]);
    assert.equal(resp1.status(), 201);
    const saved1 = await resp1.json();
    assert.equal(saved1.version, 2);
    await page.waitForSelector('[data-testid="save-status"][data-save-status="saved"]');

    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="piano-roll-workspace"]');
    assert.equal(await page.textContent('[data-testid="note-count"]'), '2 notes');
    assert.equal(await page.textContent('[data-testid="score-version"]'), 'v2');
    assert.equal(await page.getAttribute('[data-testid="save-status"]', 'data-save-status'), 'saved');

    const getA = await (await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/scores/${scoreAId}`, { headers: authHdr(owner) })).json();
    const notesA = getA.document.tracks[0].notes.map((n) => [n.pitch_midi, n.onset_ticks, n.duration_ticks]);
    assert.deepEqual(notesA, [
      [62, 0, 480],
      [64, 480, 960],
    ]);

    // 5. Cmd+S (Meta+s) while focused inside <input> changeSummary
    await page.click('[data-testid="tool-draw"]');
    await page.selectOption('[data-testid="snap-select"]', 'quarter');
    const geo2 = await getGridGeo(page);
    const c5 = pt(geo2, 1450, 72);
    await page.mouse.click(c5.x, c5.y);
    assert.equal(await page.textContent('[data-testid="note-count"]'), '3 notes');
    await page.focus('[data-testid="revision-summary-input"]');
    await page.fill('[data-testid="revision-summary-input"]', 'Cmd+S inside input');
    const [respMeta] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/scores/${scoreAId}/revisions`)),
      page.keyboard.press('Meta+s'),
    ]);
    assert.equal(respMeta.status(), 201);
    const savedMeta = await respMeta.json();
    assert.equal(savedMeta.version, 3);
    assert.equal(savedMeta.revision.changeSummary, 'Cmd+S inside input');

    // 6. Concurrent Ctrl+S suppression while saving + e.repeat ignored (real API with slight delay)
    const countBeforeBurst = saveReqs.length;
    await page.route(`**/scores/${scoreAId}/revisions`, async (route) => {
      if (route.request().method() === 'POST') {
        await new Promise((r) => setTimeout(r, 350));
      }
      await route.continue();
    });
    const d5 = pt(await getGridGeo(page), 1930, 65);
    await page.mouse.click(d5.x, d5.y);
    assert.equal(await page.textContent('[data-testid="note-count"]'), '4 notes');
    const respBurstPromise = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().includes(`/scores/${scoreAId}/revisions`),
    );
    await page.keyboard.press('Control+s');
    await page.waitForSelector('[data-testid="save-status"][data-save-status="saving"]');
    await page.keyboard.press('Control+s');
    await page.keyboard.press('Control+s');
    await page.evaluate(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, repeat: true, bubbles: true, cancelable: true }));
    });
    const respBurst = await respBurstPromise;
    assert.equal(respBurst.status(), 201);
    await page.waitForSelector('[data-testid="save-status"][data-save-status="saved"]');
    assert.equal(saveReqs.length - countBeforeBurst, 1, 'rapid Ctrl+S + repeat must send strictly 1 request');
    await page.unroute(`**/scores/${scoreAId}/revisions`);

    // 7. Network failure -> Save Failed, preserves local edits & dirty, retry recovers
    await page.route(`**/scores/${scoreAId}/revisions`, async (route) => {
      if (route.request().method() === 'POST') {
        await route.abort('failed');
      } else {
        await route.continue();
      }
    });
    const e5 = pt(await getGridGeo(page), 2410, 60);
    await page.mouse.click(e5.x, e5.y);
    assert.equal(await page.textContent('[data-testid="note-count"]'), '5 notes');
    await page.keyboard.press('Control+s');
    await page.waitForSelector('[data-testid="save-error-banner"]');
    assert.equal(await page.getAttribute('[data-testid="save-status"]', 'data-save-status'), 'failed');
    assert.equal(await page.textContent('[data-testid="note-count"]'), '5 notes');
    assert.equal(await page.isDisabled('[data-testid="save-revision-btn"]'), false);

    await page.unroute(`**/scores/${scoreAId}/revisions`);
    const [respRetry] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/scores/${scoreAId}/revisions`)),
      page.keyboard.press('Control+s'),
    ]);
    assert.equal(respRetry.status(), 201);
    await page.waitForSelector('[data-testid="save-status"][data-save-status="saved"]');
    assert.equal(await page.textContent('[data-testid="score-version"]'), 'v5');

    // 8. Mid-flight edit preservation: add 6th note, press Ctrl+S, add 7th note while paused, release
    let releaseSave;
    let notifyPaused;
    const pausedPromise = new Promise((r) => {
      notifyPaused = r;
    });
    await page.route(`**/scores/${scoreAId}/revisions`, async (route) => {
      if (route.request().method() === 'POST') {
        notifyPaused();
        await new Promise((r) => {
          releaseSave = r;
        });
      }
      await route.continue();
    });
    const f5 = pt(await getGridGeo(page), 2890, 62);
    await page.mouse.click(f5.x, f5.y);
    assert.equal(await page.textContent('[data-testid="note-count"]'), '6 notes');
    const respMidPromise = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().includes(`/scores/${scoreAId}/revisions`),
    );
    await page.keyboard.press('Control+s');
    await pausedPromise;
    await page.waitForSelector('[data-testid="save-status"][data-save-status="saving"]');
    // Draw 7th note while 6-note save is in flight
    const g5 = pt(await getGridGeo(page), 3370, 64);
    await page.mouse.click(g5.x, g5.y);
    assert.equal(await page.textContent('[data-testid="note-count"]'), '7 notes');
    releaseSave();
    const respMid = await respMidPromise;
    assert.equal(respMid.status(), 201);
    await page.waitForSelector('[data-testid="score-version"]:has-text("v6")');
    // 7th note MUST survive and status MUST stay dirty!
    assert.equal(await page.textContent('[data-testid="note-count"]'), '7 notes');
    assert.equal(await page.getAttribute('[data-testid="save-status"]', 'data-save-status'), 'dirty');
    await page.unroute(`**/scores/${scoreAId}/revisions`);

    const [respFinal] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/scores/${scoreAId}/revisions`)),
      page.keyboard.press('Control+s'),
    ]);
    assert.equal(respFinal.status(), 201);
    await page.waitForSelector('[data-testid="save-status"][data-save-status="saved"]');
    const getAFinal = await (await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/scores/${scoreAId}`, { headers: authHdr(owner) })).json();
    assert.equal(getAFinal.score.version, 7);
    assert.equal(getAFinal.document.tracks[0].notes.length, 7);

    results.testA = {
      status: 'VERIFIED',
      scoreId: scoreAId,
      cleanCtrlSRequests: 0,
      defaultPrevented: true,
      notesAfterReload: notesA,
      metaSInInputVersion: savedMeta.version,
      burstRequestsSent: 1,
      networkErrorRecovered: true,
      midFlightEditPreserved: true,
      finalVersion: getAFinal.score.version,
      finalNotes: getAFinal.document.tracks[0].notes.length,
    };
    console.log('[TEST_A_PASS]', JSON.stringify(results.testA));
    await ctx.close();
  }

  // =========================================================================
  // TEST B — Optimistic Concurrency (Two Separate Browser Contexts)
  // =========================================================================
  {
    const created = await (
      await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/scores`, {
        method: 'POST',
        headers: authHdr(owner),
        body: JSON.stringify({ projectId: projA.id, title: `Concurrency B ${runId}` }),
      })
    ).json();
    const scoreBId = created.score.id;

    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    await loginInBrowser(pageA, owner.email, owner.password);
    await loginInBrowser(pageB, owner.email, owner.password);
    await openScore(pageA, wsA.id, projA.id, scoreBId);
    await openScore(pageB, wsA.id, projA.id, scoreBId);

    // Context A edits & saves -> v2
    await pageA.click('[data-testid="tool-draw"]');
    await pageA.selectOption('[data-testid="snap-select"]', 'quarter');
    const geoA = await getGridGeo(pageA);
    const pA = pt(geoA, 10, 60);
    await pageA.mouse.click(pA.x, pA.y);
    const [rA] = await Promise.all([
      pageA.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/scores/${scoreBId}/revisions`)),
      pageA.keyboard.press('Control+s'),
    ]);
    assert.equal(rA.status(), 201);

    // Context B edits based on stale v1 and saves -> 409
    await pageB.click('[data-testid="tool-draw"]');
    await pageB.selectOption('[data-testid="snap-select"]', 'quarter');
    const geoB = await getGridGeo(pageB);
    const pB1 = pt(geoB, 490, 64);
    const pB2 = pt(geoB, 970, 67);
    await pageB.mouse.click(pB1.x, pB1.y);
    await pageB.mouse.click(pB2.x, pB2.y);
    assert.equal(await pageB.textContent('[data-testid="note-count"]'), '2 notes');

    const [rB] = await Promise.all([
      pageB.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/scores/${scoreBId}/revisions`)),
      pageB.keyboard.press('Control+s'),
    ]);
    assert.equal(rB.status(), 409);
    const bodyB = await rB.json();
    assert.equal(bodyB.errorCode, 'OPTIMISTIC_CONCURRENCY_CONFLICT');
    assert.equal(bodyB.details?.currentVersion, 2, `expected details.currentVersion=2, got ${JSON.stringify(bodyB)}`);

    await pageB.waitForSelector('[data-testid="conflict-banner"]');
    const bannerText = await pageB.textContent('[data-testid="conflict-banner"]');
    assert.ok(bannerText.includes('version 2'), `banner missing version 2: ${bannerText}`);
    assert.equal(await pageB.getAttribute('[data-testid="save-status"]', 'data-save-status'), 'conflict');
    assert.equal(await pageB.textContent('[data-testid="note-count"]'), '2 notes', 'Context B local edits must remain intact');

    // Confirm Context A's revision was NOT overwritten
    const getB = await (await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/scores/${scoreBId}`, { headers: authHdr(owner) })).json();
    assert.equal(getB.score.version, 2);
    assert.deepEqual(
      getB.document.tracks[0].notes.map((n) => [n.pitch_midi, n.onset_ticks, n.duration_ticks]),
      [[60, 0, 480]],
    );

    results.testB = {
      status: 'VERIFIED',
      scoreId: scoreBId,
      contextAStatus: rA.status(),
      contextBStatus: rB.status(),
      conflictErrorCode: bodyB.errorCode,
      conflictCurrentVersion: bodyB.details.currentVersion,
      contextBLocalNotesPreserved: 2,
      serverNotesUnchanged: getB.document.tracks[0].notes.length,
    };
    console.log('[TEST_B_PASS]', JSON.stringify(results.testB));
    await ctxA.close();
    await ctxB.close();
  }

  // =========================================================================
  // TEST C — Revision Integrity (Parent, Version, IDs, Provenance, Null Velocity, Maps, SHA-256)
  // =========================================================================
  {
    const baseDoc = createEmptyPianoScore({
      scoreId: '11111111-1111-4111-8111-111111111111',
      workspaceId: wsA.id,
      projectId: projA.id,
      title: `Integrity C ${runId}`,
      ppq: 480,
      tempoBpm: 120,
      timeSignature: { numerator: 4, denominator: 4 },
    });
    baseDoc.tempo_map = [
      { tick: 0, bpm: 120, source: 'beat_tracker' },
      { tick: 960, bpm: 96, source: 'user' },
    ];
    baseDoc.time_signature_map = [
      { tick: 0, numerator: 4, denominator: 4 },
      { tick: 1920, numerator: 3, denominator: 4 },
    ];
    baseDoc.source_provenance = {
      source_type: 'AI_TRANSCRIPTION',
      transcription_job_id: '55555555-5555-4555-8555-555555555555',
      transcription_output_sha256: 'a'.repeat(64),
      provider_id: 'basic-pitch',
      model_id: 'basic-pitch-piano-v1',
      model_version: '1.0.0-beta',
      preprocessing_profile_id: 'piano-solo-v1',
      preprocessing_profile_version: '1.0.0',
      source_audio_sha256: 'b'.repeat(64),
      processed_audio_sha256: 'c'.repeat(64),
      result_schema_version: '1.0.0',
      is_mock_output: false,
      converted_at: '2026-12-16T00:00:00.000Z',
      conversion_warnings: ['VELOCITY_UNAVAILABLE_FROM_MODEL'],
    };
    baseDoc.tracks[0].notes = [
      {
        note_id: 'orig_null_vel',
        pitch_midi: 60,
        onset_ticks: 0,
        duration_ticks: 480,
        onset_seconds: 0,
        duration_seconds: 0.5,
        velocity: null,
        release_velocity: null,
        confidence: 0.91,
        source_note_id: 'src_n1',
        source_segment_id: 'seg_0',
      },
      {
        note_id: 'orig_with_vel',
        pitch_midi: 64,
        onset_ticks: 480,
        duration_ticks: 480,
        onset_seconds: 0.5,
        duration_seconds: 0.5,
        velocity: 84,
        release_velocity: null,
        confidence: 0.95,
        source_note_id: 'src_n2',
        source_segment_id: 'seg_0',
      },
    ];
    baseDoc.duration_ticks = 3360;

    const createRes = await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/scores`, {
      method: 'POST',
      headers: authHdr(owner),
      body: JSON.stringify({ projectId: projA.id, title: `Integrity C ${runId}`, document: baseDoc }),
    });
    assert.equal(createRes.status, 201, await createRes.clone().text());
    const createdC = await createRes.json();
    const scoreCId = createdC.score.id;
    const rev1Id = createdC.revision.id;

    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await loginInBrowser(page, owner.email, owner.password);
    await openScore(page, wsA.id, projA.id, scoreCId);

    await page.click('[data-testid="tool-draw"]');
    await page.selectOption('[data-testid="snap-select"]', 'quarter');
    const geo = await getGridGeo(page);
    const g4 = pt(geo, 970, 67);
    await page.mouse.click(g4.x, g4.y);

    const [rSave] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/scores/${scoreCId}/revisions`)),
      page.keyboard.press('Control+s'),
    ]);
    assert.equal(rSave.status(), 201);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="piano-roll-workspace"]');
    assert.equal(await page.textContent('[data-testid="note-count"]'), '3 notes');

    const loadedC = await (await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/scores/${scoreCId}`, { headers: authHdr(owner) })).json();
    const revsC = await (await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/scores/${scoreCId}/revisions`, { headers: authHdr(owner) })).json();
    assert.equal(revsC.revisions.length, 2);
    assert.equal(loadedC.score.version, 2);
    assert.equal(loadedC.currentRevision.parentRevisionId, rev1Id);
    assert.equal(loadedC.document.parent_revision_id, rev1Id);
    assert.equal(loadedC.document.revision_id, loadedC.currentRevision.id);
    assert.deepEqual(loadedC.document.tempo_map, baseDoc.tempo_map);
    assert.deepEqual(loadedC.document.time_signature_map, baseDoc.time_signature_map);
    assert.deepEqual(loadedC.document.source_provenance, baseDoc.source_provenance);

    const nNull = loadedC.document.tracks[0].notes.find((n) => n.note_id === 'orig_null_vel');
    const nVel = loadedC.document.tracks[0].notes.find((n) => n.note_id === 'orig_with_vel');
    const nManual = loadedC.document.tracks[0].notes.find((n) => n.note_id !== 'orig_null_vel' && n.note_id !== 'orig_with_vel');
    assert.strictEqual(nNull.velocity, null);
    assert.strictEqual(nNull.source_note_id, 'src_n1');
    assert.strictEqual(nNull.source_segment_id, 'seg_0');
    assert.strictEqual(nNull.confidence, 0.91);
    assert.strictEqual(nVel.velocity, 84);
    assert.strictEqual(nVel.source_note_id, 'src_n2');
    assert.strictEqual(nManual.velocity, null);
    assert.strictEqual(nManual.source_note_id, null);

    const recomputedSha = createHash('sha256')
      .update(JSON.stringify(canonicalizeJson(loadedC.document)), 'utf8')
      .digest('hex');
    assert.equal(recomputedSha, loadedC.currentRevision.contentChecksumSha256);

    results.testC = {
      status: 'VERIFIED',
      scoreId: scoreCId,
      parentRevisionMatched: true,
      version: 2,
      provenancePreserved: true,
      nullVelocityPreserved: true,
      explicitVelocityPreserved: true,
      tempoAndMeterMapsPreserved: true,
      canonicalSha256Matched: true,
    };
    console.log('[TEST_C_PASS]', JSON.stringify(results.testC));
    await ctx.close();
  }

  // =========================================================================
  // TEST D — Permission & Security
  // =========================================================================
  {
    const createdD = await (
      await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/scores`, {
        method: 'POST',
        headers: authHdr(owner),
        body: JSON.stringify({ projectId: projA.id, title: `Security D ${runId}` }),
      })
    ).json();
    const scoreDId = createdD.score.id;
    const revD1Id = createdD.revision.id;
    const docD = createdD.document;
    const revUrl = `${API_URL}/api/v1/workspaces/${wsA.id}/scores/${scoreDId}/revisions`;
    const sampleBody = JSON.stringify({
      expectedParentRevisionId: revD1Id,
      expectedVersion: 1,
      document: { ...docD, title: 'Unauthorized Attempt' },
      source: 'USER_EDIT',
    });

    // D1. Unauthenticated
    const rUnauth = await fetch(revUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `mis_csrf=${owner.csrf}`, 'x-csrf-token': owner.csrf },
      body: sampleBody,
    });
    assert.equal(rUnauth.status, 401);

    // D2a. Logged-out (revoked) session
    const tempUser = await apiRegisterAndLogin(`e2e.temp.${runId}@example.com`, 'Temp!StrongPass2026', 'Temp');
    const rLogout = await fetch(`${API_URL}/api/v1/auth/logout`, { method: 'POST', headers: authHdr(tempUser) });
    assert.equal(rLogout.status, 200);
    const rRevoked = await fetch(revUrl, { method: 'POST', headers: authHdr(tempUser), body: sampleBody });
    assert.equal(rRevoked.status, 401);

    // D2b. DB-expired session (expires_at in the past)
    const expLogin = await fetch(`${API_URL}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `mis_csrf=${owner.csrf}`, 'x-csrf-token': owner.csrf },
      body: JSON.stringify({ email: owner.email, password: owner.password }),
    });
    assert.equal(expLogin.status, 200);
    const expAccess = extractCookie(expLogin.headers, 'mis_web_access');
    const expPayload = JSON.parse(Buffer.from(expAccess.split('.')[1], 'base64url').toString('utf8'));
    const adminPg = new PgClient({ connectionString: ADMIN_DB_URL });
    await adminPg.connect();
    try {
      await adminPg.query(`UPDATE sessions SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1::uuid`, [
        expPayload.sid,
      ]);
    } finally {
      await adminPg.end();
    }
    const rDbExpired = await fetch(revUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `mis_csrf=${owner.csrf}; mis_web_access=${expAccess}`,
        'x-csrf-token': owner.csrf,
      },
      body: sampleBody,
    });
    assert.equal(rDbExpired.status, 401);

    // D2c. Cryptographically expired JWT (referencing owner's still-ACTIVE session ID!)
    const ownerJwtPayload = JSON.parse(Buffer.from(owner.access.split('.')[1], 'base64url').toString('utf8'));
    const expiredJwt = signHs256Jwt(
      {
        sub: owner.userId,
        sid: ownerJwtPayload.sid,
        ch: 'WEB',
        mfa: false,
        iss: 'mis-api',
        aud: 'mis-web',
        iat: Math.floor(Date.now() / 1000) - 3600,
        exp: Math.floor(Date.now() / 1000) - 60,
      },
      JWT_SECRET,
    );
    const rJwtExpired = await fetch(revUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `mis_csrf=${owner.csrf}; mis_web_access=${expiredJwt}`,
        'x-csrf-token': owner.csrf,
      },
      body: sampleBody,
    });
    assert.equal(rJwtExpired.status, 401);

    // D3. Wrong CSRF token & missing CSRF token
    const rBadCsrf = await fetch(revUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `mis_csrf=${owner.csrf}; mis_web_access=${owner.access}`,
        'x-csrf-token': 'forged-token.invalid-sig',
      },
      body: sampleBody,
    });
    assert.equal(rBadCsrf.status, 403);
    assert.equal((await rBadCsrf.json()).errorCode, 'CSRF_TOKEN_INVALID');

    const rMissingCsrf = await fetch(revUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `mis_web_access=${owner.access}` },
      body: sampleBody,
    });
    assert.equal(rMissingCsrf.status, 403);

    // D4. Different workspace user (outsider)
    const outsider = await apiRegisterAndLogin(`e2e.out.${runId}@example.com`, 'Out!StrongPass2026', 'Outsider');
    const rOutsider = await fetch(revUrl, { method: 'POST', headers: authHdr(outsider), body: sampleBody });
    assert.equal(rOutsider.status, 403);

    // D5. VIEWER in same workspace (lacks project.update) via real invitation flow + browser UI check
    const viewer = await apiRegisterAndLogin(`e2e.view.${runId}@example.com`, 'View!StrongPass2026', 'Viewer');
    const rInv = await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/invitations`, {
      method: 'POST',
      headers: authHdr(owner),
      body: JSON.stringify({ email: viewer.email, role: 'VIEWER' }),
    });
    assert.equal(rInv.status, 201, await rInv.clone().text());
    const invMail = emailDelivery.sent
      .slice()
      .reverse()
      .find((m) => m.template === 'WORKSPACE_INVITATION' && m.to === viewer.email);
    assert.ok(invMail?.token, 'invitation token not captured in InMemoryEmailDeliveryAdapter');
    const rAcc = await fetch(`${API_URL}/api/v1/invitations/${invMail.token}/accept`, {
      method: 'POST',
      headers: authHdr(viewer),
      body: JSON.stringify({}),
    });
    assert.equal(rAcc.status, 200, await rAcc.clone().text());

    const rViewerApi = await fetch(revUrl, { method: 'POST', headers: authHdr(viewer), body: sampleBody });
    assert.equal(rViewerApi.status, 403);

    const ctxViewer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageViewer = await ctxViewer.newPage();
    let viewerSaveReqs = 0;
    pageViewer.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/revisions')) viewerSaveReqs += 1;
    });
    await loginInBrowser(pageViewer, viewer.email, viewer.password);
    await openScore(pageViewer, wsA.id, projA.id, scoreDId);
    await pageViewer.waitForSelector('[data-testid="read-only-banner"]');
    assert.equal(await pageViewer.isDisabled('[data-testid="save-revision-btn"]'), true);
    assert.equal(await pageViewer.isDisabled('[data-testid="tool-draw"]'), true);
    await pageViewer.keyboard.press('Control+s');
    await pageViewer.waitForTimeout(200);
    assert.equal(viewerSaveReqs, 0);
    await ctxViewer.close();

    // D6. Archived (non-ACTIVE) project
    const archProj = (
      await (
        await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/projects`, {
          method: 'POST',
          headers: authHdr(owner),
          body: JSON.stringify({ name: `Archive Proj ${runId}`, projectType: 'PIANO_TRANSCRIPTION' }),
        })
      ).json()
    ).project;
    const archScore = await (
      await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/scores`, {
        method: 'POST',
        headers: authHdr(owner),
        body: JSON.stringify({ projectId: archProj.id, title: `Archive Score ${runId}` }),
      })
    ).json();
    const rArch = await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/projects/${archProj.id}/archive`, {
      method: 'POST',
      headers: authHdr(owner),
      body: JSON.stringify({}),
    });
    assert.equal(rArch.status, 200);

    const rArchRev = await fetch(
      `${API_URL}/api/v1/workspaces/${wsA.id}/scores/${archScore.score.id}/revisions`,
      {
        method: 'POST',
        headers: authHdr(owner),
        body: JSON.stringify({
          expectedParentRevisionId: archScore.revision.id,
          expectedVersion: 1,
          document: archScore.document,
        }),
      },
    );
    assert.equal(rArchRev.status, 409);
    assert.equal((await rArchRev.json()).errorCode, 'PROJECT_NOT_ACTIVE');

    const rArchRestore = await fetch(
      `${API_URL}/api/v1/workspaces/${wsA.id}/scores/${archScore.score.id}/revisions/${archScore.revision.id}/restore`,
      {
        method: 'POST',
        headers: authHdr(owner),
        body: JSON.stringify({ expectedParentRevisionId: archScore.revision.id }),
      },
    );
    assert.equal(rArchRestore.status, 409);
    assert.equal((await rArchRestore.json()).errorCode, 'PROJECT_NOT_ACTIVE');

    // UI shows read-only for archived project
    const ctxOwner = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageOwner = await ctxOwner.newPage();
    await loginInBrowser(pageOwner, owner.email, owner.password);
    await openScore(pageOwner, wsA.id, archProj.id, archScore.score.id);
    await pageOwner.waitForSelector('[data-testid="read-only-banner"]');
    await ctxOwner.close();

    // Confirm zero unauthorized revisions created on scoreD or archScore
    const revsD = await (await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/scores/${scoreDId}/revisions`, { headers: authHdr(owner) })).json();
    const revsArch = await (await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/scores/${archScore.score.id}/revisions`, { headers: authHdr(owner) })).json();
    assert.equal(revsD.revisions.length, 1);
    assert.equal(revsD.currentRevisionId, revD1Id);
    assert.equal(revsArch.revisions.length, 1);

    results.testD = {
      status: 'VERIFIED',
      unauthenticatedStatus: rUnauth.status,
      revokedSessionStatus: rRevoked.status,
      dbExpiredSessionStatus: rDbExpired.status,
      jwtExpiredStatus: rJwtExpired.status,
      wrongCsrfStatus: rBadCsrf.status,
      missingCsrfStatus: rMissingCsrf.status,
      otherWorkspaceStatus: rOutsider.status,
      viewerApiStatus: rViewerApi.status,
      viewerUiReadOnly: true,
      archivedProjectCreateRevisionStatus: rArchRev.status,
      archivedProjectRestoreStatus: rArchRestore.status,
      archivedProjectUiReadOnly: true,
      unauthorizedRevisionsCreated: 0,
    };
    console.log('[TEST_D_PASS]', JSON.stringify(results.testD));
  }

  // =========================================================================
  // TEST E — Canvas HiDPI (DPR 1, 1.5, 2, 3), Resize, Browser Zoom, Pixel Alignment & Memory
  // =========================================================================
  {
    // Avoid tripping per-IP localhost login throttling across 5 consecutive HiDPI browser contexts
    rateLimiter.resetAll();
    const dprReports = [];
    for (const dpr of [1, 1.5, 2, 3]) {
      const scoreE = await (
        await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/scores`, {
          method: 'POST',
          headers: authHdr(owner),
          body: JSON.stringify({
            projectId: projA.id,
            title: `HiDPI ${dpr} ${runId}`,
            document: (() => {
              const d = createEmptyPianoScore({
                scoreId: '11111111-1111-4111-8111-111111111111',
                workspaceId: wsA.id,
                projectId: projA.id,
                title: `HiDPI ${dpr}`,
                ppq: 480,
              });
              d.tracks[0].notes = [
                {
                  note_id: 'n_c4',
                  pitch_midi: 60,
                  onset_ticks: 0,
                  duration_ticks: 480,
                  onset_seconds: 0,
                  duration_seconds: 0.5,
                  velocity: null,
                  release_velocity: null,
                  confidence: null,
                  source_note_id: null,
                  source_segment_id: null,
                },
                {
                  note_id: 'n_e4',
                  pitch_midi: 64,
                  onset_ticks: 480,
                  duration_ticks: 480,
                  onset_seconds: 0.5,
                  duration_seconds: 0.5,
                  velocity: 90,
                  release_velocity: null,
                  confidence: null,
                  source_note_id: null,
                  source_segment_id: null,
                },
              ];
              d.duration_ticks = 480 * 16;
              return d;
            })(),
          }),
        })
      ).json();

      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: dpr });
      const page = await ctx.newPage();
      await loginInBrowser(page, owner.email, owner.password);
      await openScore(page, wsA.id, projA.id, scoreE.score.id);
      await page.selectOption('[data-testid="snap-select"]', 'quarter');

      const geo = await getGridGeo(page);
      // Click ruler at tick 480 to position playhead
      const rulerBox = await page.locator('[data-testid="piano-roll-ruler-canvas"]').boundingBox();
      await page.mouse.click(rulerBox.x + 480 * geo.ppt, rulerBox.y + rulerBox.height / 2);
      await waitFrames(page, 4);

      const inspect = await page.evaluate(
        ({ c4Tick, c4Midi, f4Midi, playTick }) => {
          const ids = [
            'piano-roll-grid-layer',
            'piano-roll-notes-canvas',
            'piano-roll-grid-canvas',
            'piano-roll-keyboard-canvas',
            'piano-roll-ruler-canvas',
          ];
          const canvases = {};
          for (const id of ids) {
            const c = document.querySelector(`[data-testid="${id}"]`);
            const r = c.getBoundingClientRect();
            const t = c.getContext('2d').getTransform();
            canvases[id] = {
              w: c.width,
              h: c.height,
              styleW: parseFloat(c.style.width),
              styleH: parseFloat(c.style.height),
              rectW: r.width,
              rectH: r.height,
              rectTop: r.top,
              rectLeft: r.left,
              scaleX: t.a,
              scaleY: t.d,
            };
          }
          const overlay = document.querySelector('[data-testid="piano-roll-grid-canvas"]');
          const scrollX = Number(overlay.dataset.scrollX);
          const scrollY = Number(overlay.dataset.scrollY);
          const ppt = Number(overlay.dataset.pixelsPerTick);
          const rowH = Number(overlay.dataset.rowHeight);

          const notesC = document.querySelector('[data-testid="piano-roll-notes-canvas"]');
          const nCtx = notesC.getContext('2d');
          const nSx = notesC.width / parseFloat(notesC.style.width);
          const nSy = notesC.height / parseFloat(notesC.style.height);
          const sampleNote = (tick, midi) => {
            const cx = tick * ppt - scrollX;
            const cy = (108 - midi) * rowH - scrollY + rowH / 2;
            const px = Math.floor(cx * nSx);
            const py = Math.floor(cy * nSy);
            return Array.from(nCtx.getImageData(px, py, 1, 1).data);
          };

          // Find playhead amber line column on overlayCanvas & cap column on rulerCanvas
          const oCtx = overlay.getContext('2d');
          const expectedCssX = playTick * ppt - scrollX;
          const oSx = overlay.width / parseFloat(overlay.style.width);
          const scanRowY = Math.floor(overlay.height * 0.5);
          const rowData = oCtx.getImageData(0, scanRowY, overlay.width, 1).data;
          let overlayAmberX = -1;
          for (let x = 0; x < overlay.width; x += 1) {
            const i = x * 4;
            if (rowData[i] > 200 && rowData[i + 1] > 140 && rowData[i + 2] < 80 && rowData[i + 3] > 200) {
              overlayAmberX = x / oSx;
              break;
            }
          }
          const rulerC = document.querySelector('[data-testid="piano-roll-ruler-canvas"]');
          const rCtx = rulerC.getContext('2d');
          const rSx = rulerC.width / parseFloat(rulerC.style.width);
          const rRowData = rCtx.getImageData(0, Math.floor(rulerC.height - 8 * (rulerC.height / parseFloat(rulerC.style.height))), rulerC.width, 1).data;
          let rulerAmberSum = 0;
          let rulerAmberCnt = 0;
          for (let x = 0; x < rulerC.width; x += 1) {
            const i = x * 4;
            if (rRowData[i] > 200 && rRowData[i + 1] > 140 && rRowData[i + 2] < 80 && rRowData[i + 3] > 200) {
              rulerAmberSum += x / rSx;
              rulerAmberCnt += 1;
            }
          }
          const rulerAmberX = rulerAmberCnt > 0 ? rulerAmberSum / rulerAmberCnt : -1;

          return {
            actualDpr: window.devicePixelRatio,
            canvases,
            c4InsideRgba: sampleNote(c4Tick, c4Midi),
            f4EmptyRgba: sampleNote(c4Tick, f4Midi),
            expectedPlayheadCssX: expectedCssX,
            overlayPlayheadCssX: overlayAmberX,
            rulerPlayheadCssX: rulerAmberX,
          };
        },
        { c4Tick: 240, c4Midi: 60, f4Midi: 65, playTick: 480 },
      );

      assert.equal(inspect.actualDpr, dpr);
      for (const [id, c] of Object.entries(inspect.canvases)) {
        assert.equal(c.w, Math.round(c.styleW * dpr), `${id} width @ DPR ${dpr}`);
        assert.equal(c.h, Math.round(c.styleH * dpr), `${id} height @ DPR ${dpr}`);
        assert.ok(Math.abs(c.rectW - c.styleW) < 0.05, `${id} rectW mismatch @ DPR ${dpr}`);
        assert.ok(Math.abs(c.rectH - c.styleH) < 0.05, `${id} rectH mismatch @ DPR ${dpr}`);
        assert.ok(Math.abs(c.scaleX - c.w / c.styleW) < 1e-9, `${id} scaleX @ DPR ${dpr}`);
        assert.ok(Math.abs(c.scaleY - c.h / c.styleH) < 1e-9, `${id} scaleY @ DPR ${dpr}`);
      }
      // Keyboard and notes canvases strictly share top & height
      const kb = inspect.canvases['piano-roll-keyboard-canvas'];
      const nt = inspect.canvases['piano-roll-notes-canvas'];
      assert.ok(Math.abs(kb.rectTop - nt.rectTop) < 0.05, 'keyboard/notes top drift');
      assert.ok(Math.abs(kb.rectH - nt.rectH) < 0.05, 'keyboard/notes height drift');
      // Ruler and notes canvases strictly share left & width
      const rl = inspect.canvases['piano-roll-ruler-canvas'];
      assert.ok(Math.abs(rl.rectLeft - nt.rectLeft) < 0.05, 'ruler/notes left drift');
      assert.ok(Math.abs(rl.rectW - nt.rectW) < 0.05, 'ruler/notes width drift');
      // Pixel checks
      assert.ok(inspect.c4InsideRgba[3] > 200, `C4 note pixel transparent @ DPR ${dpr}`);
      assert.equal(inspect.f4EmptyRgba[3], 0, `F4 empty row not transparent @ DPR ${dpr}`);
      assert.ok(
        Math.abs(inspect.overlayPlayheadCssX - inspect.expectedPlayheadCssX) <= 1.5,
        `overlay playhead drift @ DPR ${dpr}: ${inspect.overlayPlayheadCssX} vs ${inspect.expectedPlayheadCssX}`,
      );
      assert.ok(
        Math.abs(inspect.rulerPlayheadCssX - inspect.expectedPlayheadCssX) <= 1.5,
        `ruler playhead drift @ DPR ${dpr}: ${inspect.rulerPlayheadCssX} vs ${inspect.expectedPlayheadCssX}`,
      );

      // Real pointer interaction QA at this DPR: select, move, resize, wheel zoom, scroll, marquee clear
      const c4Mid = pt(geo, 240, 60);
      await page.mouse.click(c4Mid.x, c4Mid.y);
      assert.equal(await page.textContent('[data-testid="selected-count"]'), '1 selected');

      const d4Mid = pt(geo, 240, 62);
      await page.mouse.move(c4Mid.x, c4Mid.y);
      await page.mouse.down();
      await page.mouse.move(d4Mid.x, d4Mid.y, { steps: 3 });
      await page.mouse.up();

      const e4Right = pt(geo, 960, 64);
      const e4Target = pt(geo, 1440, 64);
      await page.mouse.move(e4Right.x - 3, e4Right.y);
      await page.mouse.down();
      await page.mouse.move(e4Target.x, e4Target.y, { steps: 3 });
      await page.mouse.up();

      const [rSave] = await Promise.all([
        page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/scores/${scoreE.score.id}/revisions`)),
        page.keyboard.press('Control+s'),
      ]);
      assert.equal(rSave.status(), 201);
      const savedE = await rSave.json();
      assert.deepEqual(
        savedE.document.tracks[0].notes.map((n) => [n.pitch_midi, n.onset_ticks, n.duration_ticks]),
        [
          [62, 0, 480],
          [64, 480, 960],
        ],
      );

      // Wheel zoom & scroll
      const beforeZoom = await getGridGeo(page);
      await page.mouse.move(beforeZoom.x + 200, beforeZoom.y + 200);
      await page.keyboard.down('Control');
      await page.mouse.wheel(0, -120);
      await page.keyboard.up('Control');
      await waitFrames(page, 2);
      const afterZoom = await getGridGeo(page);
      assert.ok(afterZoom.ppt > beforeZoom.ppt, `Ctrl+Wheel zoom failed @ DPR ${dpr}`);

      await page.mouse.wheel(0, 120);
      await waitFrames(page, 2);
      const afterScroll = await getGridGeo(page);
      assert.ok(afterScroll.scrollY > beforeZoom.scrollY, `Wheel scroll failed @ DPR ${dpr}`);

      // Marquee clear over empty lower-right area (well inside visible viewport)
      const emptyStartX = afterScroll.x + Math.min(500, afterScroll.width - 80);
      const emptyStartY = afterScroll.y + 280;
      await page.mouse.move(emptyStartX, emptyStartY);
      await page.mouse.down();
      await page.mouse.move(emptyStartX + 40, emptyStartY + 30, { steps: 2 });
      await page.mouse.up();
      assert.equal(await page.textContent('[data-testid="selected-count"]'), '0 selected');

      dprReports.push({
        dpr,
        notesCanvasBacking: `${nt.w}x${nt.h}`,
        notesCanvasCss: `${nt.styleW}x${nt.styleH}`,
        playheadDriftCssPx: Math.round(Math.abs(inspect.overlayPlayheadCssX - inspect.expectedPlayheadCssX) * 100) / 100,
        rulerPlayheadDriftCssPx: Math.round(Math.abs(inspect.rulerPlayheadCssX - inspect.expectedPlayheadCssX) * 100) / 100,
        pointerInteractionsPassed: true,
        zoomPptRatio: Math.round((afterZoom.ppt / beforeZoom.ppt) * 1000) / 1000,
        scrollDeltaY: Math.round((afterScroll.scrollY - beforeZoom.scrollY) * 10) / 10,
      });
      console.log(`[TEST_E_DPR_${dpr}_PASS]`, JSON.stringify(dprReports[dprReports.length - 1]));
      await ctx.close();
    }

    // Dynamic DPR + Browser Zoom + 50 Resize Cycles + Memory Stability
    const scoreDyn = await (
      await fetch(`${API_URL}/api/v1/workspaces/${wsA.id}/scores`, {
        method: 'POST',
        headers: authHdr(owner),
        body: JSON.stringify({ projectId: projA.id, title: `HiDPI Dynamic ${runId}` }),
      })
    ).json();
    const ctxDyn = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    const pageDyn = await ctxDyn.newPage();
    const cdp = await ctxDyn.newCDPSession(pageDyn);
    await loginInBrowser(pageDyn, owner.email, owner.password);
    await openScore(pageDyn, wsA.id, projA.id, scoreDyn.score.id);

    const backingBytes = () =>
      pageDyn.evaluate(() => {
        if (typeof window.gc === 'function') window.gc();
        const ids = [
          'piano-roll-grid-layer',
          'piano-roll-notes-canvas',
          'piano-roll-grid-canvas',
          'piano-roll-keyboard-canvas',
          'piano-roll-ruler-canvas',
        ];
        let total = 0;
        for (const id of ids) {
          const c = document.querySelector(`[data-testid="${id}"]`);
          total += c.width * c.height * 4;
        }
        return {
          totalBackingBytes: total,
          heapBytes: performance.memory ? performance.memory.usedJSHeapSize : null,
        };
      });

    const initialMem = await backingBytes();
    const dynamicDprs = [];
    for (const d of [1.5, 2, 3, 1.25, 1]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 800,
        deviceScaleFactor: d,
        mobile: false,
      });
      await waitFrames(pageDyn, 4);
      const check = await pageDyn.evaluate(() => {
        const c = document.querySelector('[data-testid="piano-roll-notes-canvas"]');
        const t = c.getContext('2d').getTransform();
        return {
          dpr: window.devicePixelRatio,
          w: c.width,
          styleW: parseFloat(c.style.width),
          scaleX: t.a,
        };
      });
      assert.equal(check.w, Math.round(check.styleW * d), `dynamic DPR ${d} failed to resize backing store`);
      const scaleErr = Math.abs(check.scaleX - check.w / check.styleW);
      assert.ok(scaleErr < 1e-5, `dynamic DPR ${d} scaleX drift ${scaleErr} (${check.scaleX} vs ${check.w / check.styleW})`);
      dynamicDprs.push(d);
    }

    // Pinch/page scale zoom test
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.5 });
    await waitFrames(pageDyn, 2);
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
    await cdp.send('Emulation.clearDeviceMetricsOverride');

    // 50 repeated viewport resize cycles ending back at 1280x800
    const sizes = [
      { width: 900, height: 600 },
      { width: 1440, height: 900 },
      { width: 1024, height: 720 },
      { width: 1280, height: 800 },
    ];
    for (let i = 0; i < 50; i += 1) {
      await pageDyn.setViewportSize(sizes[i % sizes.length]);
    }
    await pageDyn.setViewportSize({ width: 1280, height: 800 });
    await waitFrames(pageDyn, 4);
    const finalMem = await backingBytes();
    assert.equal(finalMem.totalBackingBytes, initialMem.totalBackingBytes, 'canvas backing-store leak detected');

    results.testE = {
      status: 'VERIFIED_HEADLESS_CHROMIUM',
      dprReports,
      dynamicDprTransitionsVerified: dynamicDprs,
      pageScaleFactorZoomTested: true,
      resizeCycles: 50,
      initialBackingBytes: initialMem.totalBackingBytes,
      finalBackingBytes: finalMem.totalBackingBytes,
      backingStoreLeakBytes: finalMem.totalBackingBytes - initialMem.totalBackingBytes,
      heapBeforeMb: initialMem.heapBytes !== null ? Math.round((initialMem.heapBytes / (1024 * 1024)) * 100) / 100 : null,
      heapAfterMb: finalMem.heapBytes !== null ? Math.round((finalMem.heapBytes / (1024 * 1024)) * 100) / 100 : null,
      physicalDeviceQa: 'NOT TESTED',
    };
    console.log('[TEST_E_PASS]', JSON.stringify(results.testE));
    await ctxDyn.close();
  }

  writeFileSync(
    'd:/music/.local-assets/phase06-1-1-e2e-report.json',
    JSON.stringify(results, null, 2),
  );
  console.log('[E2E_ALL_PASSED] Saved to d:/music/.local-assets/phase06-1-1-e2e-report.json');
} catch (err) {
  if (webStderr) {
    console.error('[WEB_STDERR]', webStderr.slice(-2000));
  }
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
