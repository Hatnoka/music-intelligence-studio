/**
 * Phase 06.4 — Diff Engine, Matching Accuracy, Overlay Culling & Live API Benchmark.
 *
 * Run with: `node --expose-gc scripts/piano-roll/benchmark-phase06-4.mjs`
 * Covers 1,000 | 10,000 | 25,000 | 40,000 notes, shifted-ID matching accuracy,
 * O(log M + K) overlay viewport culling latency, live paginated revision list loading
 * (30 revisions), and live restore latency against PostgreSQL 17 + RustFS S3.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { createEmptyPianoScore, synchronizeDerivedSeconds } from '../../packages/music-ir/dist/index.js';
import { diffMusicScores, queryDiffOverlayNotes } from '../../packages/music-diff/dist/index.js';
import { createConfiguredApp } from '../../apps/api/dist/bootstrap-app.js';
import { loadAiIntegrationConfig } from '../../apps/api/dist/common/config/ai-integration.config.js';
import { loadAuthConfig } from '../../apps/api/dist/common/config/auth.config.js';
import { loadMediaConfig } from '../../apps/api/dist/common/config/media.config.js';
import { loadQueueConfig } from '../../apps/api/dist/common/config/queue.config.js';
import { RateLimiterService } from '../../apps/api/dist/common/security/rate-limiter.service.js';
import { PrismaService } from '../../apps/api/dist/infrastructure/database/prisma.service.js';
import { S3ObjectStorageAdapter } from '../../apps/api/dist/infrastructure/storage/s3-object-storage.adapter.js';
import { InMemoryEmailDeliveryAdapter } from '../../apps/api/dist/modules/identity-access/email-delivery.port.js';
import { ScoreService } from '../../apps/api/dist/modules/music/score.service.js';

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function buildDoc(noteCount, opts = {}) {
  const doc = createEmptyPianoScore({
    scoreId: opts.scoreId ?? '11111111-1111-4111-8111-111111111111',
    workspaceId: opts.workspaceId ?? '22222222-2222-4222-8222-222222222222',
    projectId: opts.projectId ?? '33333333-3333-4333-8333-333333333333',
    title: 'Benchmark Score',
  });
  if (opts.convertedAt) {
    doc.source_provenance.source_type = 'MIDI_IMPORT';
    doc.source_provenance.converted_at = opts.convertedAt;
  }
  const notes = [];
  const prefix = opts.prefix ?? 't0_n';
  for (let i = 0; i < noteCount; i += 1) {
    notes.push({
      note_id: `${prefix}${i}`,
      pitch_midi: 21 + (i % 88),
      onset_ticks: i * 30,
      duration_ticks: 60,
      onset_seconds: (i * 30) * (0.5 / 480),
      duration_seconds: 60 * (0.5 / 480),
      velocity: 40 + (i % 80),
      release_velocity: null,
      confidence: null,
      source_note_id: null,
      source_segment_id: null,
    });
  }
  doc.tracks[0].notes = notes;
  doc.duration_ticks = noteCount * 30 + 480;
  return doc;
}

function benchDiff(noteCount) {
  const base = buildDoc(noteCount);
  const compare = structuredClone(base);
  // Modify 5%, remove 1%, add 1%
  const modStep = 20;
  const remStep = 100;
  const next = [];
  for (let i = 0; i < compare.tracks[0].notes.length; i += 1) {
    if (i % remStep === 0) continue;
    const n = compare.tracks[0].notes[i];
    if (i % modStep === 0) n.velocity = Math.min(127, (n.velocity ?? 80) + 12);
    next.push(n);
  }
  const addCount = Math.floor(noteCount / 100);
  for (let i = 0; i < addCount; i += 1) {
    next.push({
      note_id: `added_${i}`,
      pitch_midi: 72,
      onset_ticks: i * 3000 + 15,
      duration_ticks: 30,
      onset_seconds: 0,
      duration_seconds: 0.03,
      velocity: 96,
      release_velocity: null,
      confidence: null,
      source_note_id: null,
      source_segment_id: null,
    });
  }
  next.sort((a, b) => a.onset_ticks - b.onset_ticks || a.pitch_midi - b.pitch_midi);
  compare.tracks[0].notes = next;

  if (typeof global.gc === 'function') global.gc();
  let peakHeap = process.memoryUsage().heapUsed;
  let peakRss = process.memoryUsage().rss;
  const sample = () => {
    const m = process.memoryUsage();
    if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
    if (m.rss > peakRss) peakRss = m.rss;
  };

  // Warm-up
  diffMusicScores(base, compare, { limit: 200 });
  sample();

  const times = [];
  let last = null;
  for (let r = 0; r < 5; r += 1) {
    const res = diffMusicScores(base, compare, { limit: 200 });
    sample();
    times.push(res.durationMs);
    last = res;
  }

  // Shifted-ID musical matching accuracy test (distinct MIDI import inserting 1 note at tick 0 + editing 5% velocities)
  const midiA = buildDoc(noteCount, { convertedAt: '2026-12-16T01:00:00.000Z' });
  const midiB = buildDoc(noteCount, { convertedAt: '2026-12-16T02:00:00.000Z' });
  let expectedMod = 0;
  for (let i = 0; i < midiB.tracks[0].notes.length; i += 1) {
    if (i % 20 === 0) {
      midiB.tracks[0].notes[i].velocity = 111;
      if (midiA.tracks[0].notes[i].velocity !== 111) expectedMod += 1;
    }
  }
  midiB.tracks[0].notes.unshift({
    note_id: 'prepended',
    pitch_midi: 21,
    onset_ticks: 0,
    duration_ticks: 15,
    onset_seconds: 0,
    duration_seconds: 0.015,
    velocity: 64,
    release_velocity: null,
    confidence: null,
    source_note_id: null,
    source_segment_id: null,
  });
  midiB.tracks[0].notes.forEach((n, idx) => {
    n.note_id = `t0_n${idx}`;
  });
  const shiftedRes = diffMusicScores(midiA, midiB, { limit: 100 });
  const shiftedAccurate =
    shiftedRes.summary.notesAdded === 1 &&
    shiftedRes.summary.notesRemoved === 0 &&
    shiftedRes.summary.notesModified === expectedMod;

  // Overlay culling benchmark across 100 random-stride viewport windows (4 bars = 7,680 ticks wide)
  const cullUs = [];
  let maxCulled = 0;
  for (let w = 0; w < 100; w += 1) {
    const start = (w * 3840) % Math.max(1, base.duration_ticks);
    const t0 = performance.now();
    const q = queryDiffOverlayNotes(last.overlay, start, start + 7680, { maxItems: 2000 });
    cullUs.push((performance.now() - t0) * 1000);
    if (q.items.length > maxCulled) maxCulled = q.items.length;
  }

  return {
    noteCount,
    diffMsMedian: Number(median(times).toFixed(2)),
    shiftedIdDiffMs: Number(shiftedRes.durationMs.toFixed(2)),
    shiftedIdExactAccuracy: shiftedAccurate,
    totalChanges: last.summary.totalChanges,
    overlayTotalChanged: last.overlay.totalChangedNotes,
    cullAvgUs: Number((cullUs.reduce((a, b) => a + b, 0) / cullUs.length).toFixed(2)),
    maxCulledInWindow: maxCulled,
    peakHeapMiB: Number((peakHeap / (1024 * 1024)).toFixed(2)),
    peakRssMiB: Number((peakRss / (1024 * 1024)).toFixed(2)),
  };
}

const diffResults = [];
for (const n of [1_000, 10_000, 25_000, 40_000]) {
  const row = benchDiff(n);
  diffResults.push(row);
  console.log(
    `[DIFF_BENCH] n=${String(n).padStart(5)} | diff=${row.diffMsMedian}ms | shiftedId=${row.shiftedIdDiffMs}ms (exact=${row.shiftedIdExactAccuracy}) | changes=${row.totalChanges} | cull=${row.cullAvgUs}us | heap=${row.peakHeapMiB}MiB | rss=${row.peakRssMiB}MiB`,
  );
}

// Live PostgreSQL 17 + RustFS S3 revision list & restore benchmark
let liveApi = null;
const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public&connect_timeout=2';
const prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 8 });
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
    JWT_ACCESS_SECRET: 'phase06-4-bench-jwt-secret-must-be-32-chars!!',
    COOKIE_SECURE: 'false',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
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
  emailDelivery: new InMemoryEmailDeliveryAdapter(),
  rateLimiter: new RateLimiterService(),
});
await app.listen(4014);
const scoreService = app.get(ScoreService);

try {
  const runId = randomUUID().slice(0, 8);
  const { csrfToken } = await (await fetch('http://localhost:4014/api/v1/auth/csrf')).json();
  const email = `bench064.${runId}@example.com`;
  const reg = await (
    await fetch('http://localhost:4014/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `mis_csrf=${csrfToken}`, 'x-csrf-token': csrfToken },
      body: JSON.stringify({ email, password: 'Bench!Password2026', displayName: 'Bench User' }),
    })
  ).json();
  const userId = reg.userId;
  const login = await fetch('http://localhost:4014/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `mis_csrf=${csrfToken}`, 'x-csrf-token': csrfToken },
    body: JSON.stringify({ email, password: 'Bench!Password2026' }),
  });
  const access = login.headers.getSetCookie().find((c) => c.startsWith('mis_web_access=')).split(';')[0].split('=')[1];
  const hdr = { 'Content-Type': 'application/json', Cookie: `mis_csrf=${csrfToken}; mis_web_access=${access}`, 'x-csrf-token': csrfToken };

  const { workspace: ws } = await (await fetch('http://localhost:4014/api/v1/workspaces', { method: 'POST', headers: hdr, body: JSON.stringify({ name: `B064 ${runId}` }) })).json();
  const { project: proj } = await (await fetch(`http://localhost:4014/api/v1/workspaces/${ws.id}/projects`, { method: 'POST', headers: hdr, body: JSON.stringify({ name: `B064P ${runId}`, projectType: 'PIANO_TRANSCRIPTION' }) })).json();
  const created = await scoreService.createScore(userId, ws.id, { projectId: proj.id, title: 'Hist Bench' }, { requestId: 'b' });
  const scoreId = created.score.id;
  let headId = created.revision.id;
  let ver = created.score.version;

  // Seed 30 revisions (including one 10k-note S3 revision at #2)
  const doc10k = synchronizeDerivedSeconds(buildDoc(10_000, { scoreId, workspaceId: ws.id, projectId: proj.id }));
  const r2 = await scoreService.createRevision(userId, ws.id, scoreId, { expectedParentRevisionId: headId, expectedVersion: ver, document: doc10k, changeSummary: 'Seed 10k' }, { requestId: 'b' });
  const rev10kId = r2.revision.id;
  headId = r2.revision.id;
  ver = r2.version;

  const doc1k = synchronizeDerivedSeconds(buildDoc(1_000, { scoreId, workspaceId: ws.id, projectId: proj.id }));
  let rev1kId = null;
  for (let i = 3; i <= 30; i += 1) {
    const r = await scoreService.createRevision(userId, ws.id, scoreId, { expectedParentRevisionId: headId, expectedVersion: ver, document: doc1k, changeSummary: `Rev ${i}` }, { requestId: 'b' });
    if (i === 3) rev1kId = r.revision.id;
    headId = r.revision.id;
    ver = r.version;
  }

  const listTimes = [];
  for (let i = 0; i < 5; i += 1) {
    const t0 = performance.now();
    await scoreService.listRevisions(userId, ws.id, scoreId, { limit: 25, order: 'desc' });
    listTimes.push(performance.now() - t0);
  }

  const t1k = performance.now();
  const rest1k = await scoreService.restoreRevision(userId, ws.id, scoreId, rev1kId, { expectedParentRevisionId: headId, expectedVersion: ver }, { requestId: 'b' });
  const restore1kMs = performance.now() - t1k;
  headId = rest1k.revision.id;
  ver = rest1k.version;

  const t10k = performance.now();
  await scoreService.restoreRevision(userId, ws.id, scoreId, rev10kId, { expectedParentRevisionId: headId, expectedVersion: ver }, { requestId: 'b' });
  const restore10kMs = performance.now() - t10k;

  liveApi = {
    seededRevisions: 30,
    listPage25MsMedian: Number(median(listTimes).toFixed(2)),
    restore1kMs: Number(restore1kMs.toFixed(2)),
    restore10kS3Ms: Number(restore10kMs.toFixed(2)),
  };
  console.log('[LIVE_API_BENCH]', JSON.stringify(liveApi));
} finally {
  await app.close().catch(() => undefined);
  await prisma.$disconnect().catch(() => undefined);
}

const outPath = resolve('d:/music/.local-assets/phase06-4-benchmark-report.json');
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(
  outPath,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      nodeVersion: process.version,
      platform: `${process.platform}-${process.arch}`,
      diffResults,
      liveApi,
    },
    null,
    2,
  ),
  'utf8',
);
console.log(`Saved benchmark report to ${outPath}`);
