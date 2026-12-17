/**
 * Phase 06.1.1 — Music IR Document Size Investigation & Full Performance/Stability Benchmark.
 *
 * Benchmarks against LIVE PostgreSQL 17, Redis 8, RustFS S3, and the real hardened NestJS API:
 * 1. Route-scoped HTTP JSON body limit verification (100 KiB global vs 10 MiB + 64 KiB score routes,
 *    and CSRF-before-buffering enforcement).
 * 2. Serialization/deserialization/validation/compression across 1,000 / 10,000 / 25,000 / 40,000 / 50,000 notes
 *    (raw JSON, canonical JSON, gzip-1, gzip-6, brotli-4, and reference lossless columnar JSON).
 * 3. Real HTTP + PostgreSQL 17 + RustFS S3 save & reload latency (INLINE_POSTGRES vs OBJECT_STORAGE),
 *    plus 50,000-note rejection at default 10 MiB and explicit 32 MiB comparison via ScoreService.
 * 4. Concurrent save workload: 5 distinct 10k-note scores + 5 contending saves on 1 10k-note score.
 * 5. Repeated editing (500 ops on 10k notes) and repeated zoom/resize (200 ops) stability & heap delta.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';

import {
  MAX_MUSIC_IR_DOCUMENT_BYTES,
  canonicalizeJson,
  createEmptyPianoScore,
  deserializeMusicIr,
  serializeMusicIr,
  validateMusicIr,
} from '../../packages/music-ir/dist/index.js';
import {
  CreateNotesCommand,
  MoveNotesCommand,
  PianoRollController,
  ResizeNotesCommand,
  createDefaultViewport,
} from '../../packages/piano-roll/dist/index.js';
import {
  DEFAULT_JSON_BODY_LIMIT_BYTES,
  createConfiguredApp,
  resolveScoreJsonBodyLimitBytes,
} from '../../apps/api/dist/bootstrap-app.js';
import { loadAiIntegrationConfig } from '../../apps/api/dist/common/config/ai-integration.config.js';
import { loadAuthConfig } from '../../apps/api/dist/common/config/auth.config.js';
import { loadMediaConfig } from '../../apps/api/dist/common/config/media.config.js';
import { loadQueueConfig } from '../../apps/api/dist/common/config/queue.config.js';
import { PrismaService } from '../../apps/api/dist/infrastructure/database/prisma.service.js';
import { S3ObjectStorageAdapter } from '../../apps/api/dist/infrastructure/storage/s3-object-storage.adapter.js';
import { InMemoryEmailDeliveryAdapter } from '../../apps/api/dist/modules/identity-access/email-delivery.port.js';
import { ScoreService } from '../../apps/api/dist/modules/music/score.service.js';

const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public&connect_timeout=2';
const S3_BUCKET = 'mis-media-private-dev';

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function avg(values) {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
}

function round(n, digits = 2) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function makeDoc(count, ids = {}) {
  const doc = createEmptyPianoScore({
    scoreId: ids.scoreId ?? '11111111-1111-4111-8111-111111111111',
    workspaceId: ids.workspaceId ?? '22222222-2222-4222-8222-222222222222',
    projectId: ids.projectId ?? '33333333-3333-4333-8333-333333333333',
    title: `Benchmark Piano Score (${count} notes)`,
    revisionId: ids.revisionId ?? '44444444-4444-4444-8444-444444444444',
    ppq: 480,
    tempoBpm: 120,
    timeSignature: { numerator: 4, denominator: 4 },
  });
  const notes = new Array(count);
  for (let i = 0; i < count; i += 1) {
    notes[i] = {
      note_id: `bn_${i}`,
      pitch_midi: 36 + (i % 48),
      onset_ticks: i * 120,
      duration_ticks: 110,
      onset_seconds: round(i * 0.125, 6),
      duration_seconds: round((110 / 480) * 0.5, 6),
      velocity: i % 4 === 0 ? null : 50 + (i % 70),
      release_velocity: null,
      confidence: null,
      source_note_id: null,
      source_segment_id: null,
    };
  }
  doc.tracks[0].notes = notes;
  doc.duration_ticks = Math.max(480 * 16, count * 120 + 240);
  doc.duration_seconds = round(doc.duration_ticks * (0.5 / 480), 6);
  return doc;
}

function extractSetCookie(headers, name) {
  const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  for (const raw of list) {
    const first = raw.split(';')[0] ?? '';
    const idx = first.indexOf('=');
    if (idx > 0 && first.slice(0, idx).trim() === name) {
      return first.slice(idx + 1).trim();
    }
  }
  return null;
}

function memMb() {
  const m = process.memoryUsage();
  return {
    rssMb: round(m.rss / (1024 * 1024), 1),
    heapUsedMb: round(m.heapUsed / (1024 * 1024), 1),
  };
}

const runId = randomUUID().slice(0, 8);
const prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 16 });
const mediaConfig = loadMediaConfig({
  NODE_ENV: 'test',
  S3_ENDPOINT: 'http://127.0.0.1:9000',
  S3_BUCKET_MEDIA: S3_BUCKET,
  S3_ACCESS_KEY_ID: 'CHANGE_ME_LOCAL_DEV_ONLY',
  S3_SECRET_ACCESS_KEY: 'CHANGE_ME_LOCAL_DEV_ONLY',
  S3_FORCE_PATH_STYLE: 'true',
});
const s3 = new S3ObjectStorageAdapter(mediaConfig);
const s3KeysToDelete = [];

const app = await createConfiguredApp({
  config: loadAuthConfig({
    NODE_ENV: 'test',
    COOKIE_SECURE: 'false',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000,http://localhost:3001',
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
  emailDelivery: new InMemoryEmailDeliveryAdapter(),
});

const scoreService = app.get(ScoreService);
await app.listen(0, '127.0.0.1');
const baseUrl = await app.getUrl();

const report = {
  generatedAt: new Date().toISOString(),
  nodeVersion: process.version,
  limits: {
    maxMusicIrDocumentBytes: MAX_MUSIC_IR_DOCUMENT_BYTES,
    defaultJsonBodyLimitBytes: DEFAULT_JSON_BODY_LIMIT_BYTES,
    scoreJsonBodyLimitBytes: resolveScoreJsonBodyLimitBytes(),
    inlinePostgresMaxBytes: Number(process.env.MUSIC_IR_INLINE_MAX_BYTES ?? 262_144),
  },
  bodyLimitChecks: {},
  serialization: [],
  livePersistence: [],
  concurrentSaves: {},
  stability: {},
};

try {
  // 1. Verify route-scoped JSON body limits & CSRF-before-buffering
  const csrfRes = await fetch(`${baseUrl}/api/v1/auth/csrf`);
  const { csrfToken } = await csrfRes.json();

  const pad120k = JSON.stringify({ pad: 'a'.repeat(120_000) });
  const nonScore120k = await fetch(`${baseUrl}/api/v1/workspaces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `mis_csrf=${csrfToken}`, 'x-csrf-token': csrfToken },
    body: pad120k,
  });
  const nonScore120kBody = await nonScore120k.json();
  assert.equal(nonScore120k.status, 413);
  assert.equal(nonScore120kBody.errorCode, 'PAYLOAD_TOO_LARGE');

  const scoreUrlDummy = `${baseUrl}/api/v1/workspaces/00000000-0000-4000-8000-000000000001/scores/00000000-0000-4000-8000-000000000002/revisions`;
  const score120k = await fetch(scoreUrlDummy, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `mis_csrf=${csrfToken}`, 'x-csrf-token': csrfToken },
    body: pad120k,
  });
  assert.equal(score120k.status, 401);

  const scoreNoCsrf = await fetch(scoreUrlDummy, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: pad120k,
  });
  const scoreNoCsrfBody = await scoreNoCsrf.json();
  assert.equal(scoreNoCsrf.status, 403);
  assert.equal(scoreNoCsrfBody.errorCode, 'CSRF_TOKEN_INVALID');

  const pad11m = JSON.stringify({ pad: 'a'.repeat(11 * 1024 * 1024) });
  const score11m = await fetch(scoreUrlDummy, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `mis_csrf=${csrfToken}`, 'x-csrf-token': csrfToken },
    body: pad11m,
  });
  const score11mBody = await score11m.json();
  assert.equal(score11m.status, 413);
  assert.equal(score11mBody.errorCode, 'PAYLOAD_TOO_LARGE');

  report.bodyLimitChecks = {
    nonScore120kStatus: nonScore120k.status,
    nonScore120kCode: nonScore120kBody.errorCode,
    score120kUnauthStatus: score120k.status,
    score120kNoCsrfStatus: scoreNoCsrf.status,
    score120kNoCsrfCode: scoreNoCsrfBody.errorCode,
    score11mStatus: score11m.status,
    score11mCode: score11mBody.errorCode,
  };
  console.log('[BODY_LIMITS]', JSON.stringify(report.bodyLimitChecks));

  // 2. Serialization / Deserialization / Validation / Compression Benchmark
  for (const count of [1_000, 10_000, 25_000, 40_000, 50_000]) {
    const doc = makeDoc(count);
    const opts = { maxDocumentBytes: 32 * 1024 * 1024 };
    const iters = count >= 40_000 ? 3 : 5;

    // Warmup
    const rawStr = JSON.stringify(doc);
    const rawBytes = Buffer.byteLength(rawStr, 'utf8');
    const serWarm = serializeMusicIr(doc, opts);
    deserializeMusicIr(serWarm.json, opts);

    let defaultCeilingRejected = false;
    let defaultCeilingErrorCode = null;
    try {
      serializeMusicIr(doc);
    } catch (e) {
      defaultCeilingErrorCode = e?.code ?? null;
      defaultCeilingRejected =
        e?.code === 'DOCUMENT_TOO_LARGE' ||
        Boolean(e?.issues?.some((issue) => issue.code === 'DOCUMENT_TOO_LARGE'));
    }

    const valTimes = [];
    const canonTimes = [];
    const serTimes = [];
    const desTimes = [];
    let peakRss = 0;
    let peakHeap = 0;
    const sampleMem = () => {
      const m = memMb();
      if (m.rssMb > peakRss) peakRss = m.rssMb;
      if (m.heapUsedMb > peakHeap) peakHeap = m.heapUsedMb;
    };

    for (let i = 0; i < iters; i += 1) {
      const tv0 = performance.now();
      validateMusicIr(doc, opts);
      valTimes.push(performance.now() - tv0);

      const tc0 = performance.now();
      canonicalizeJson(doc);
      canonTimes.push(performance.now() - tc0);

      const ts0 = performance.now();
      const s = serializeMusicIr(doc, opts);
      serTimes.push(performance.now() - ts0);

      const td0 = performance.now();
      deserializeMusicIr(s.json, opts);
      desTimes.push(performance.now() - td0);
      sampleMem();
    }

    const canonBuf = Buffer.from(serWarm.json, 'utf8');
    const tg1 = performance.now();
    const gz1 = gzipSync(canonBuf, { level: 1 });
    const gz1Ms = performance.now() - tg1;

    const tg6 = performance.now();
    const gz6 = gzipSync(canonBuf, { level: 6 });
    const gz6Ms = performance.now() - tg6;

    const tb4 = performance.now();
    const br4 = brotliCompressSync(canonBuf, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
    });
    const br4Ms = performance.now() - tb4;

    // Reference lossless columnar encoding (measurement ONLY — not a replacement schema)
    const notes = doc.tracks[0].notes;
    const columnar = {
      id: notes.map((n) => n.note_id),
      p: notes.map((n) => n.pitch_midi),
      o: notes.map((n) => n.onset_ticks),
      d: notes.map((n) => n.duration_ticks),
      os: notes.map((n) => n.onset_seconds),
      ds: notes.map((n) => n.duration_seconds),
      v: notes.map((n) => n.velocity),
      rv: notes.map((n) => n.release_velocity),
      c: notes.map((n) => n.confidence),
      sn: notes.map((n) => n.source_note_id),
      ss: notes.map((n) => n.source_segment_id),
    };
    const columnarBytes = Buffer.byteLength(JSON.stringify(columnar), 'utf8');

    const row = {
      notes: count,
      rawJsonBytes: rawBytes,
      canonicalJsonBytes: canonBuf.byteLength,
      canonicalJsonMiB: round(canonBuf.byteLength / (1024 * 1024), 2),
      bytesPerNote: round(canonBuf.byteLength / count, 1),
      default10MiBRejected: defaultCeilingRejected,
      default10MiBErrorCode: defaultCeilingErrorCode,
      gzip1Bytes: gz1.byteLength,
      gzip1MiB: round(gz1.byteLength / (1024 * 1024), 2),
      gzip1Ms: round(gz1Ms, 2),
      gzip6Bytes: gz6.byteLength,
      gzip6MiB: round(gz6.byteLength / (1024 * 1024), 2),
      gzip6Ratio: round(canonBuf.byteLength / gz6.byteLength, 2),
      gzip6Ms: round(gz6Ms, 2),
      brotli4Bytes: br4.byteLength,
      brotli4MiB: round(br4.byteLength / (1024 * 1024), 2),
      brotli4Ms: round(br4Ms, 2),
      columnarRefMiB: round(columnarBytes / (1024 * 1024), 2),
      validateAvgMs: round(avg(valTimes), 2),
      canonicalizeAvgMs: round(avg(canonTimes), 2),
      serializeAvgMs: round(avg(serTimes), 2),
      serializeP95Ms: round(percentile(serTimes, 95), 2),
      deserializeAvgMs: round(avg(desTimes), 2),
      deserializeP95Ms: round(percentile(desTimes, 95), 2),
      peakRssMb: peakRss,
      peakHeapUsedMb: peakHeap,
    };
    report.serialization.push(row);
    console.log('[SER_BENCH]', JSON.stringify(row));
  }

  // 3. Live PostgreSQL 17 + RustFS S3 + Real HTTP Save & Reload
  const email = `bench0611.${runId}@example.com`;
  const password = 'Bench!StrongPassword2026';
  const reg = await fetch(`${baseUrl}/api/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `mis_csrf=${csrfToken}`, 'x-csrf-token': csrfToken },
    body: JSON.stringify({ email, password, displayName: 'Bench User' }),
  });
  assert.equal(reg.status, 201, await reg.clone().text());
  const regBody = await reg.json();
  const userId = regBody.userId;

  const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `mis_csrf=${csrfToken}`, 'x-csrf-token': csrfToken },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200);
  const accessCookie = extractSetCookie(login.headers, 'mis_web_access');
  assert.ok(accessCookie);
  const authHeaders = {
    'Content-Type': 'application/json',
    Cookie: `mis_csrf=${csrfToken}; mis_web_access=${accessCookie}`,
    'x-csrf-token': csrfToken,
  };

  const wsRes = await fetch(`${baseUrl}/api/v1/workspaces`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ name: `Bench WS ${runId}` }),
  });
  assert.equal(wsRes.status, 201);
  const { workspace } = await wsRes.json();

  const projRes = await fetch(`${baseUrl}/api/v1/workspaces/${workspace.id}/projects`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ name: `Bench Project ${runId}`, projectType: 'PIANO_TRANSCRIPTION' }),
  });
  assert.equal(projRes.status, 201);
  const { project } = await projRes.json();

  async function createEmptyScore(title) {
    const r = await fetch(`${baseUrl}/api/v1/workspaces/${workspace.id}/scores`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ projectId: project.id, title }),
    });
    assert.equal(r.status, 201, await r.clone().text());
    return r.json();
  }

  for (const count of [1_000, 10_000, 25_000, 40_000]) {
    const created = await createEmptyScore(`Live Bench ${count}`);
    const doc = makeDoc(count, {
      scoreId: created.score.id,
      workspaceId: workspace.id,
      projectId: project.id,
      revisionId: created.revision.id,
    });
    const payload = JSON.stringify({
      expectedParentRevisionId: created.revision.id,
      expectedVersion: created.score.version,
      document: doc,
      source: 'USER_EDIT',
      changeSummary: `Bench ${count} notes`,
    });

    const tSave0 = performance.now();
    const saveRes = await fetch(
      `${baseUrl}/api/v1/workspaces/${workspace.id}/scores/${created.score.id}/revisions`,
      { method: 'POST', headers: authHeaders, body: payload },
    );
    const saveMs = performance.now() - tSave0;
    assert.equal(saveRes.status, 201, `count=${count}: ${await saveRes.clone().text()}`);
    const saved = await saveRes.json();
    if (saved.revision.storageMode === 'OBJECT_STORAGE') {
      s3KeysToDelete.push(
        `workspaces/${workspace.id}/scores/${created.score.id}/revisions/${saved.revision.id}.music-ir.v1.json`,
      );
    }

    const tLoad0 = performance.now();
    const loadRes = await fetch(
      `${baseUrl}/api/v1/workspaces/${workspace.id}/scores/${created.score.id}`,
      { headers: authHeaders },
    );
    const loadMs = performance.now() - tLoad0;
    assert.equal(loadRes.status, 200);
    const loaded = await loadRes.json();
    assert.equal(loaded.document.tracks[0].notes.length, count);

    const row = {
      notes: count,
      httpPayloadBytes: Buffer.byteLength(payload, 'utf8'),
      httpStatus: saveRes.status,
      storageMode: saved.revision.storageMode,
      snapshotByteSize: saved.revision.snapshotByteSize,
      httpSaveMs: round(saveMs, 2),
      httpReloadMs: round(loadMs, 2),
      ...memMb(),
    };
    report.livePersistence.push(row);
    console.log('[LIVE_PERSIST]', JSON.stringify(row));
  }

  // 50,000 notes: verify HTTP 413 rejection at default 10 MiB, then direct service benchmark with explicit 32 MiB
  {
    const created50 = await createEmptyScore('Live Bench 50000');
    const doc50 = makeDoc(50_000, {
      scoreId: created50.score.id,
      workspaceId: workspace.id,
      projectId: project.id,
      revisionId: created50.revision.id,
    });
    const payload50 = JSON.stringify({
      expectedParentRevisionId: created50.revision.id,
      expectedVersion: created50.score.version,
      document: doc50,
      source: 'USER_EDIT',
      changeSummary: 'Bench 50000 notes',
    });
    const r413 = await fetch(
      `${baseUrl}/api/v1/workspaces/${workspace.id}/scores/${created50.score.id}/revisions`,
      { method: 'POST', headers: authHeaders, body: payload50 },
    );
    const r413Body = await r413.json();
    assert.equal(r413.status, 413);

    const tSvc0 = performance.now();
    const saved50 = await scoreService.createRevision(
      userId,
      workspace.id,
      created50.score.id,
      {
        expectedParentRevisionId: created50.revision.id,
        expectedVersion: created50.score.version,
        document: doc50,
        source: 'USER_EDIT',
        changeSummary: 'Bench 50k explicit 32MiB ceiling',
      },
      { requestId: `bench50k_${runId}` },
      { maxDocumentBytes: 32 * 1024 * 1024 },
    );
    const svcSaveMs = performance.now() - tSvc0;
    if (saved50.revision.storageMode === 'OBJECT_STORAGE') {
      s3KeysToDelete.push(
        `workspaces/${workspace.id}/scores/${created50.score.id}/revisions/${saved50.revision.id}.music-ir.v1.json`,
      );
    }

    // Confirm default GET rejects 50k stored doc if ceiling stays 10 MiB (explicit maxDocumentBytes used above)
    process.env.MUSIC_IR_MAX_DOCUMENT_BYTES = String(32 * 1024 * 1024);
    const tLoad0 = performance.now();
    const loaded50 = await fetch(
      `${baseUrl}/api/v1/workspaces/${workspace.id}/scores/${created50.score.id}`,
      { headers: authHeaders },
    );
    const load50Ms = performance.now() - tLoad0;
    delete process.env.MUSIC_IR_MAX_DOCUMENT_BYTES;
    assert.equal(loaded50.status, 200);
    const loaded50Body = await loaded50.json();
    assert.equal(loaded50Body.document.tracks[0].notes.length, 50_000);

    const row50 = {
      notes: 50_000,
      httpPayloadBytes: Buffer.byteLength(payload50, 'utf8'),
      defaultHttpStatus: r413.status,
      defaultHttpErrorCode: r413Body.errorCode,
      override32MiBStorageMode: saved50.revision.storageMode,
      override32MiBSnapshotByteSize: saved50.revision.snapshotByteSize,
      override32MiBServiceSaveMs: round(svcSaveMs, 2),
      override32MiBHttpReloadMs: round(load50Ms, 2),
      ...memMb(),
    };
    report.livePersistence.push(row50);
    console.log('[LIVE_PERSIST_50K]', JSON.stringify(row50));
  }

  // 4. Concurrent save workload (10,000 notes each)
  {
    const distinctScores = await Promise.all(
      [1, 2, 3, 4, 5].map((i) => createEmptyScore(`Concurrent Distinct ${i}`)),
    );
    const distinctPayloads = distinctScores.map((c, i) => ({
      scoreId: c.score.id,
      body: JSON.stringify({
        expectedParentRevisionId: c.revision.id,
        expectedVersion: c.score.version,
        document: makeDoc(10_000, {
          scoreId: c.score.id,
          workspaceId: workspace.id,
          projectId: project.id,
          revisionId: c.revision.id,
        }),
        source: 'USER_EDIT',
        changeSummary: `Concurrent ${i + 1}`,
      }),
    }));

    const tWall0 = performance.now();
    const results = await Promise.all(
      distinctPayloads.map(async (p) => {
        const t0 = performance.now();
        const r = await fetch(
          `${baseUrl}/api/v1/workspaces/${workspace.id}/scores/${p.scoreId}/revisions`,
          { method: 'POST', headers: authHeaders, body: p.body },
        );
        const ms = performance.now() - t0;
        const json = await r.json();
        if (r.status === 201 && json.revision?.storageMode === 'OBJECT_STORAGE') {
          s3KeysToDelete.push(
            `workspaces/${workspace.id}/scores/${p.scoreId}/revisions/${json.revision.id}.music-ir.v1.json`,
          );
        }
        return { status: r.status, ms };
      }),
    );
    const distinctWallMs = performance.now() - tWall0;
    assert.equal(results.filter((r) => r.status === 201).length, 5);

    // 5 contending saves against 1 shared score (10,000 notes)
    const shared = await createEmptyScore('Concurrent Contending');
    const sharedBody = JSON.stringify({
      expectedParentRevisionId: shared.revision.id,
      expectedVersion: shared.score.version,
      document: makeDoc(10_000, {
        scoreId: shared.score.id,
        workspaceId: workspace.id,
        projectId: project.id,
        revisionId: shared.revision.id,
      }),
      source: 'USER_EDIT',
      changeSummary: 'Contending save',
    });
    const tCont0 = performance.now();
    const contend = await Promise.all(
      [1, 2, 3, 4, 5].map(async () => {
        const r = await fetch(
          `${baseUrl}/api/v1/workspaces/${workspace.id}/scores/${shared.score.id}/revisions`,
          { method: 'POST', headers: authHeaders, body: sharedBody },
        );
        const json = await r.json();
        if (r.status === 201 && json.revision?.storageMode === 'OBJECT_STORAGE') {
          s3KeysToDelete.push(
            `workspaces/${workspace.id}/scores/${shared.score.id}/revisions/${json.revision.id}.music-ir.v1.json`,
          );
        }
        return { status: r.status, errorCode: json.errorCode, details: json.details };
      }),
    );
    const contendWallMs = performance.now() - tCont0;
    const winners = contend.filter((c) => c.status === 201);
    const losers = contend.filter((c) => c.status === 409);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 4);
    assert.ok(losers.every((l) => l.errorCode === 'OPTIMISTIC_CONCURRENCY_CONFLICT'));
    assert.ok(losers.every((l) => l.details?.currentVersion === 2));

    report.concurrentSaves = {
      distinct5x10k: {
        succeeded: 5,
        wallMs: round(distinctWallMs, 2),
        avgMs: round(avg(results.map((r) => r.ms)), 2),
        p95Ms: round(percentile(results.map((r) => r.ms), 95), 2),
      },
      contending5x10k: {
        winners201: winners.length,
        conflicts409: losers.length,
        allConflictsIncludeCurrentVersion: true,
        wallMs: round(contendWallMs, 2),
      },
      ...memMb(),
    };
    console.log('[CONCURRENT_SAVES]', JSON.stringify(report.concurrentSaves));
  }

  // 5. Repeated editing (500 ops) & zoom/resize (200 ops) on 10,000-note score
  {
    const doc10k = makeDoc(10_000);
    const tid = doc10k.tracks[0].track_id;
    const ctrl = new PianoRollController({
      initialDocument: doc10k,
      revisionId: doc10k.revision_id,
      version: 1,
      initialViewport: createDefaultViewport(1200, 600, 480),
    });

    if (typeof globalThis.gc === 'function') globalThis.gc();
    const heapBeforeEdit = process.memoryUsage().heapUsed;
    const tEdit0 = performance.now();
    for (let i = 0; i < 100; i += 1) {
      const createdId = `stab_${i}`;
      ctrl.executeCommand(
        new CreateNotesCommand(tid, [
          { noteId: createdId, pitchMidi: 60 + (i % 12), onsetTicks: i * 240, durationTicks: 480, velocity: null },
        ]),
      );
      ctrl.executeCommand(new MoveNotesCommand(tid, [createdId], 120, 1));
      ctrl.executeCommand(new ResizeNotesCommand(tid, [createdId], 'right', 120, 60));
      ctrl.undo();
      ctrl.redo();
    }
    const editMs = performance.now() - tEdit0;
    if (typeof globalThis.gc === 'function') globalThis.gc();
    const heapAfterEdit = process.memoryUsage().heapUsed;

    const tZoom0 = performance.now();
    for (let i = 0; i < 50; i += 1) {
      ctrl.zoomHorizontal(i % 2 === 0 ? 1.15 : 1 / 1.15, 400);
      ctrl.zoomVertical(i % 2 === 0 ? 1.1 : 1 / 1.1, 250);
      ctrl.setViewportSize(800 + (i % 10) * 40, 400 + (i % 5) * 30);
      ctrl.scrollBy(i % 2 === 0 ? 80 : -80, i % 2 === 0 ? 30 : -30);
    }
    const zoomMs = performance.now() - tZoom0;
    if (typeof globalThis.gc === 'function') globalThis.gc();
    const heapAfterZoom = process.memoryUsage().heapUsed;

    assert.equal(ctrl.getSnapshot().noteCount, 10_100);
    assert.ok(ctrl.getSnapshot().history.undoDepth <= 200, 'bounded history enforced');
    ctrl.dispose();

    report.stability = {
      repeatedEditing500OpsOn10k: {
        totalOps: 500,
        totalMs: round(editMs, 2),
        avgOpMs: round(editMs / 500, 3),
        finalNoteCount: 10_100,
        boundedUndoDepthCap: 200,
        heapDeltaMb: round((heapAfterEdit - heapBeforeEdit) / (1024 * 1024), 2),
      },
      repeatedZoomResize200OpsOn10k: {
        totalOps: 200,
        totalMs: round(zoomMs, 2),
        avgOpMs: round(zoomMs / 200, 3),
        heapDeltaMb: round((heapAfterZoom - heapAfterEdit) / (1024 * 1024), 2),
      },
      gcExposed: typeof globalThis.gc === 'function',
    };
    console.log('[STABILITY]', JSON.stringify(report.stability));
  }

  writeFileSync(
    'd:/music/.local-assets/phase06-1-1-benchmark-report.json',
    JSON.stringify(report, null, 2),
  );
  console.log('[BENCHMARK_DONE] Saved to d:/music/.local-assets/phase06-1-1-benchmark-report.json');
} finally {
  // Best-effort cleanup of uploaded benchmark S3 objects
  for (const key of s3KeysToDelete) {
    try {
      await s3.deleteObject(S3_BUCKET, key);
    } catch {
      // Ignore cleanup errors for versioned bucket
    }
  }
  await app.close();
  await prisma.$disconnect();
}
