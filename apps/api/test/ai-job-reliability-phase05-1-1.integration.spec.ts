import type { INestApplication } from '@nestjs/common';
import { OutboxEventStatus, TranscriptionJobStatus } from '@prisma/client';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createConfiguredApp } from '../src/bootstrap-app.js';
import { loadAiIntegrationConfig } from '../src/common/config/ai-integration.config.js';
import { loadAuthConfig } from '../src/common/config/auth.config.js';
import { loadMediaConfig } from '../src/common/config/media.config.js';
import { loadQueueConfig } from '../src/common/config/queue.config.js';
import { RateLimiterService } from '../src/common/security/rate-limiter.service.js';
import { PrismaService } from '../src/infrastructure/database/prisma.service.js';
import { OutboxService } from '../src/infrastructure/outbox/outbox.service.js';
import { S3ObjectStorageAdapter } from '../src/infrastructure/storage/s3-object-storage.adapter.js';
import { computeInternalHmacSignature } from '../src/modules/ai-integration/ai-contract.schemas.js';
import { HttpAiTranscriptionClient } from '../src/modules/ai-integration/http-ai-transcription.client.js';
import { InMemoryEmailDeliveryAdapter } from '../src/modules/identity-access/email-delivery.port.js';
import { TranscriptionMetricsService } from '../src/modules/transcription/transcription-metrics.service.js';
import { TranscriptionOutboxRelayService } from '../src/modules/transcription/transcription-outbox-relay.service.js';
import { TranscriptionService } from '../src/modules/transcription/transcription.service.js';

const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public';
const SHARED_HMAC_SECRET = 'phase05-1-1-reliability-secret-at-least-32-chars';
const REDIS_URL = 'redis://:CHANGE_ME_LOCAL_DEV_ONLY@127.0.0.1:6379/0';

function generateValidWavBuffer(durationSec = 0.4, sampleRate = 44100): Buffer {
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i += 1) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 16000), 44 + i * 2);
  }
  return buf;
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function extractCookie(setCookies: string[] | string | undefined, name: string): string | null {
  if (!setCookies) return null;
  const list = Array.isArray(setCookies) ? setCookies : [setCookies];
  for (const raw of list) {
    const first = raw.split(';')[0] ?? '';
    const idx = first.indexOf('=');
    if (idx > 0 && first.slice(0, idx).trim() === name) {
      return decodeURIComponent(first.slice(idx + 1));
    }
  }
  return null;
}

function cookieHeader(map: Record<string, string>): string {
  return Object.entries(map)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

async function waitForHealth(baseUrl: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health/live`);
      if (res.ok) return;
    } catch {
      // Waiting for uvicorn startup
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Python AI service at ${baseUrl} did not become healthy in ${timeoutMs}ms`);
}

function spawnPythonInstance(
  pythonBin: string,
  aiServiceDir: string,
  port: number,
  workerId: string,
  leaseSeconds = 2,
): ChildProcess {
  return spawn(
    pythonBin,
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
    {
      cwd: aiServiceDir,
      env: {
        ...process.env,
        AI_APP_ENV: 'test',
        AI_WORKER_INSTANCE_ID: workerId,
        AI_INTERNAL_AUTH_SECRET: SHARED_HMAC_SECRET,
        AI_REDIS_URL: REDIS_URL,
        AI_FAIL_CLOSED_ON_REDIS_ERROR: 'true',
        AI_ENABLE_MOCK_PROVIDER: 'true',
        AI_JOB_LEASE_SECONDS: String(leaseSeconds),
        AI_JOB_HEARTBEAT_INTERVAL_SECONDS: '0.5',
      },
      stdio: 'pipe',
    },
  );
}

describe('Phase 05.1.1 — AI Job Reliability, Outbox BullMQ Relay, Process Restart & Redis Replay (Live Postgres + Redis + RustFS + 2x Python)', () => {
  const prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 10 });
  const emailDelivery = new InMemoryEmailDeliveryAdapter();
  const rateLimiter = new RateLimiterService();

  const aiServiceDir = resolve(process.cwd(), '../../services/ai-transcription');
  const venvPython = join(aiServiceDir, '.venv', 'Scripts', 'python.exe');
  const pythonBin = existsSync(venvPython) ? venvPython : 'python';

  const pyPort1 = 18061;
  const pyPort2 = 18062;
  const pyUrl1 = `http://127.0.0.1:${pyPort1}`;
  const pyUrl2 = `http://127.0.0.1:${pyPort2}`;

  const runId = randomUUID().slice(0, 8);
  const authConfig = loadAuthConfig({
    ...process.env,
    NODE_ENV: 'test',
    COOKIE_SECURE: 'false',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000,http://localhost:3001',
  });
  const mediaConfig = loadMediaConfig({
    ...process.env,
    NODE_ENV: 'test',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_BUCKET_MEDIA: 'mis-media-private-dev',
    S3_ACCESS_KEY_ID: 'CHANGE_ME_LOCAL_DEV_ONLY',
    S3_SECRET_ACCESS_KEY: 'CHANGE_ME_LOCAL_DEV_ONLY',
    S3_FORCE_PATH_STYLE: 'true',
  });
  const aiConfig = loadAiIntegrationConfig({
    NODE_ENV: 'test',
    AI_SERVICE_BASE_URL: pyUrl1,
    AI_INTERNAL_AUTH_SECRET: SHARED_HMAC_SECRET,
    AI_DISPATCH_TIMEOUT_MS: '4000',
    AI_POLL_TIMEOUT_MS: '4000',
  });
  const queueConfig = loadQueueConfig({
    NODE_ENV: 'test',
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: '6379',
    REDIS_PASSWORD: 'CHANGE_ME_LOCAL_DEV_ONLY',
    OUTBOX_RELAY_QUEUE_NAME: `mis-test-relay-${runId}`,
    OUTBOX_POLL_INTERVAL_MS: '150',
    OUTBOX_LEASE_SECONDS: '2',
    OUTBOX_MAX_RETRIES: '2',
    OUTBOX_BASE_BACKOFF_MS: '80',
    OUTBOX_MAX_BACKOFF_MS: '200',
    JOB_EXECUTION_LEASE_SECONDS: '3',
    JOB_MAX_ATTEMPTS: '2',
    OUTBOX_RELAY_AUTO_START: 'false',
  });

  const s3Adapter = new S3ObjectStorageAdapter(mediaConfig);
  const emailsToSoftDelete: string[] = [];

  let app: INestApplication;
  let pyProc1: ChildProcess | null = null;
  let pyProc2: ChildProcess | null = null;

  async function getCsrf(): Promise<{ token: string; cookie: string }> {
    const res = await request(app.getHttpServer()).get('/api/v1/auth/csrf').expect(200);
    const token = res.body.csrfToken as string;
    return { token, cookie: `mis_csrf=${token}` };
  }

  async function setupWorkspaceProjectAndReadyWav(prefix: string) {
    const csrf = await getCsrf();
    const email = `${prefix}.${runId}.${randomUUID().slice(0, 4)}@example.com`;
    const password = 'Reliability!StrongPassword2026';
    emailsToSoftDelete.push(email);

    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({ email, password, displayName: prefix })
      .expect(201);

    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({ email, password })
      .expect(200);
    const access = extractCookie(login.headers['set-cookie'], 'mis_web_access')!;

    const wsRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: `Relay Studio ${prefix} ${runId}` })
      .expect(201);
    const wsId = wsRes.body.workspace.id as string;

    const projRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: `Piano Piece ${prefix}`, projectType: 'PIANO_TRANSCRIPTION' })
      .expect(201);
    const projectId = projRes.body.project.id as string;

    const wav = generateValidWavBuffer(0.4, 44100);
    const hash = sha256(wav);
    const sess = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({
        originalFilename: 'etude.wav',
        declaredMimeType: 'audio/wav',
        byteSize: wav.byteLength,
        sha256Hex: hash,
        projectId,
      })
      .expect(201);

    const putRes = await fetch(sess.body.uploadUrl as string, {
      method: 'PUT',
      headers: { 'Content-Length': String(wav.byteLength) },
      body: new Uint8Array(wav),
    });
    expect(putRes.ok).toBe(true);

    const comp = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions/${sess.body.sessionId}/complete`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({})
      .expect(200);
    expect(comp.body.status).toBe('READY');

    return { access, wsId, projectId, mediaAssetId: sess.body.assetId as string };
  }

  beforeAll(async () => {
    await prisma.$connect();
    await s3Adapter.ensurePrivateBucket(mediaConfig.s3BucketMedia);

    pyProc1 = spawnPythonInstance(pythonBin, aiServiceDir, pyPort1, `py-inst-1-${runId}`, 2);
    pyProc2 = spawnPythonInstance(pythonBin, aiServiceDir, pyPort2, `py-inst-2-${runId}`, 2);
    await Promise.all([waitForHealth(pyUrl1), waitForHealth(pyUrl2)]);

    app = await createConfiguredApp({
      config: authConfig,
      mediaConfig,
      queueConfig,
      aiConfig,
      objectStorage: s3Adapter,
      prisma,
      emailDelivery,
      rateLimiter,
    });
    await app.init();
  }, 25_000);

  beforeEach(() => {
    rateLimiter.resetAll();
    emailDelivery.clear();
  });

  afterAll(async () => {
    const relay = app.get(TranscriptionOutboxRelayService);
    await relay.stop();

    if (emailsToSoftDelete.length > 0) {
      await prisma.user.updateMany({
        where: { email: { in: emailsToSoftDelete } },
        data: { deletedAt: new Date(), status: 'DELETED' },
      });
    }
    await app.close();

    if (pyProc1) pyProc1.kill();
    if (pyProc2) pyProc2.kill();
  });

  it('1. NestJS Restart + Outbox BullMQ Relay + Duplicate Delivery + Terminal State Immutability + Live Cross-Instance Redis Nonce Replay', async () => {
    const { access, wsId, projectId, mediaAssetId } =
      await setupWorkspaceProjectAndReadyWav('relay1');
    const csrf = await getCsrf();
    const relay = app.get(TranscriptionOutboxRelayService);
    const outbox = app.get(OutboxService);
    const transcriptionService = app.get(TranscriptionService);

    // 1. Create transcription job -> ACID PENDING + outbox_events UNPUBLISHED
    const created = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ projectId, mediaAssetId, instrument: 'piano' })
      .expect(202);

    const jobId = created.body.jobId as string;
    const outboxEventId = created.body.outboxEventId as string;

    // Simulate NestJS relay crash while event was PROCESSING with an expired lease (#1)
    await prisma.outboxEvent.update({
      where: { id: outboxEventId },
      data: {
        status: OutboxEventStatus.PROCESSING,
        leaseOwner: 'crashed-nest-relay-999',
        leaseExpiresAt: new Date(Date.now() - 5000),
      },
    });

    // Start fresh BullMQ Outbox Relay (simulating restarted NestJS process!)
    await relay.start({ queueName: `mis-test-relay-${runId}-1`, pollIntervalMs: 120 });

    // Wait until outbox event is marked PUBLISHED (ONLY after Python 202 acknowledgement!)
    for (let i = 0; i < 40; i += 1) {
      const evt = await prisma.outboxEvent.findUnique({ where: { id: outboxEventId } });
      if (evt?.status === OutboxEventStatus.PUBLISHED) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const publishedEvt = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: outboxEventId } });
    expect(publishedEvt.status).toBe(OutboxEventStatus.PUBLISHED);
    expect(publishedEvt.publishedAt).not.toBeNull();

    // 2. Duplicate outbox delivery to Python Instance 2 is idempotent (#2 & #6)
    const client2 = new HttpAiTranscriptionClient(
      loadAiIntegrationConfig({
        NODE_ENV: 'test',
        AI_SERVICE_BASE_URL: pyUrl2,
        AI_INTERNAL_AUTH_SECRET: SHARED_HMAC_SECRET,
      }),
    );
    const dupRes = await client2.submitJob(
      {
        contract_version: '1.0',
        job_id: jobId,
        correlation_id: created.body.correlationId as string,
        request_id: 'dup-check-1',
        instrument: 'piano',
        audio_source: {
          media_asset_id: mediaAssetId,
          storage_bucket: mediaConfig.s3BucketMedia,
          storage_key: `workspaces/${wsId}/original/${mediaAssetId}/object.bin`,
          expected_sha256: 'a'.repeat(64),
          byte_size: 44144,
          audio_format: 'wav',
          duration_ms: 400,
          sample_rate_hz: 44100,
          channels: 1,
        },
      },
      { requestId: 'dup-check-1', correlationId: created.body.correlationId as string },
    );
    expect(dupRes.idempotent_replay).toBe(true);

    // 3. Sync result -> COMPLETED, then duplicate result sync & cancel rejected (#8 & #9)
    let syncRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs/${jobId}/sync`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    for (let i = 0; i < 30 && syncRes.body.status !== 'COMPLETED'; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      syncRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs/${jobId}/sync`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
        .set('x-csrf-token', csrf.token)
        .expect(200);
    }
    expect(syncRes.body.status).toBe('COMPLETED');

    // Duplicate result submission -> alreadyCommitted=true, strictly 1 output row
    const dupSync = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs/${jobId}/sync`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);
    expect(dupSync.body.alreadyCommitted).toBe(true);

    // Terminal state immutability: cancel rejected with 409 JOB_ALREADY_TERMINAL
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs/${jobId}/cancel`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .expect(409)
      .expect((r) => expect(r.body.errorCode).toBe('JOB_ALREADY_TERMINAL'));

    const jobDetail = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/transcriptions/jobs/${jobId}`)
      .set('Cookie', cookieHeader({ mis_web_access: access }))
      .expect(200);
    expect(jobDetail.body.outputs).toHaveLength(1);

    // 4. Live HTTP cross-instance Redis nonce replay test across real pyPort1 & pyPort2 (#10)
    const fixedNonce = `cross-live-${randomUUID().slice(0, 12)}`;
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = computeInternalHmacSignature({
      secret: SHARED_HMAC_SECRET,
      method: 'GET',
      path: '/internal/v1/models',
      timestamp: ts,
      nonce: fixedNonce,
      body: '',
    });
    const signedHeaders = {
      'x-mis-service-id': 'mis-api',
      'x-mis-timestamp': ts,
      'x-mis-nonce': fixedNonce,
      'x-mis-signature': sig,
    };

    const inst1Res = await fetch(`${pyUrl1}/internal/v1/models`, { headers: signedHeaders });
    expect(inst1Res.status).toBe(200);
    const inst2Replay = await fetch(`${pyUrl2}/internal/v1/models`, { headers: signedHeaders });
    expect(inst2Replay.status).toBe(401);
    const replayBody = (await inst2Replay.json()) as { detail: { error_code: string } };
    expect(replayBody.detail.error_code).toBe('INTERNAL_AUTH_NONCE_REPLAY');

    await relay.stop();
    const outboxMetrics = await outbox.getMetrics();
    expect(outboxMetrics.backlogCount).toBeGreaterThanOrEqual(0);
    expect(transcriptionService).toBeDefined();
  });

  it('2. Real Python Process Kill & Restart During Inference + Abandoned Job Recovery (#3, #4, #5)', async () => {
    const { access, wsId, projectId, mediaAssetId } =
      await setupWorkspaceProjectAndReadyWav('pykill');
    const csrf = await getCsrf();
    const transcriptionService = app.get(TranscriptionService);

    // Create job with 6s mock delay so it is actively RUNNING when we kill Python Instance 1
    const created = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({
        projectId,
        mediaAssetId,
        instrument: 'piano',
        maxAttempts: 3,
        options: { mock_delay_ms: 6000 },
      })
      .expect(202);
    const jobId = created.body.jobId as string;

    // Dispatch to live Python Instance 1 -> TRANSCRIBING
    await transcriptionService.dispatchJobToAiService(wsId, jobId, {
      correlationId: created.body.correlationId as string,
      requestId: 'req-pre-kill',
      outboxEventId: created.body.outboxEventId as string,
      options: { mock_delay_ms: 6000 },
    });

    // Wait briefly so Python Instance 1 is mid-inference, then KILL Python Instance 1!
    await new Promise((r) => setTimeout(r, 250));
    pyProc1!.kill();
    pyProc1 = null;

    // Restart brand-new Python Instance 1b on the exact same port connected to shared Redis
    pyProc1 = spawnPythonInstance(pythonBin, aiServiceDir, pyPort1, `py-inst-1b-${runId}`, 2);
    await waitForHealth(pyUrl1);

    // Wait 2.3s for the crashed process's Redis lease to expire AND expire PostgreSQL lease
    await new Promise((r) => setTimeout(r, 2300));
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      await tx.transcriptionJob.update({
        where: { id: jobId },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });
    });

    // Reconciler detects abandoned job, resets to QUEUED, emits recovery outbox event
    const rec = await transcriptionService.reconcileAbandonedJobsForWorkspace(wsId);
    expect(rec.recovered).toBe(1);

    // Re-dispatch recovered job (without delay) to restarted Python Instance 1b -> recovers & completes!
    const recoveryDispatch = await transcriptionService.dispatchJobToAiService(wsId, jobId, {
      correlationId: created.body.correlationId as string,
      requestId: 'req-post-restart',
      options: { mock_delay_ms: 0 },
    });
    expect(recoveryDispatch.status).toBe(TranscriptionJobStatus.TRANSCRIBING);

    let finalSync = await transcriptionService.syncJobStatusFromAiService(
      (await prisma.workspace.findUniqueOrThrow({ where: { id: wsId } })).ownerUserId,
      wsId,
      jobId,
      { requestId: 'req-final-sync' },
    );
    for (let i = 0; i < 30 && finalSync.status !== TranscriptionJobStatus.COMPLETED; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      finalSync = await transcriptionService.syncJobStatusFromAiService(
        (await prisma.workspace.findUniqueOrThrow({ where: { id: wsId } })).ownerUserId,
        wsId,
        jobId,
        { requestId: 'req-final-sync' },
      );
    }
    expect(finalSync.status).toBe(TranscriptionJobStatus.COMPLETED);
  }, 25_000);

  it('3. AI Timeout Recovery, Outbox Exponential Backoff Dead-Letter, Permanently Stuck Job Reconciliation & Metrics (#12, #13, #14)', async () => {
    const { access, wsId, projectId, mediaAssetId } =
      await setupWorkspaceProjectAndReadyWav('dlqrec');
    const csrf = await getCsrf();
    const transcriptionService = app.get(TranscriptionService);
    const outbox = app.get(OutboxService);
    const metricsSvc = app.get(TranscriptionMetricsService);

    // A. AI Timeout -> Reconcile re-queues retryable failure (#12)
    const timeoutJob = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({
        projectId,
        mediaAssetId,
        instrument: 'piano',
        maxAttempts: 3,
      })
      .expect(202);
    const tJobId = timeoutJob.body.jobId as string;

    await transcriptionService.dispatchJobToAiService(wsId, tJobId, {
      correlationId: timeoutJob.body.correlationId as string,
      requestId: 'req-timeout-sim',
      outboxEventId: timeoutJob.body.outboxEventId as string,
      timeoutSec: 0.15,
      options: { mock_simulate_timeout: true },
    });

    // Wait for Python's 0.15s timeout to fire, then sync -> re-queued cleanly!
    await new Promise((r) => setTimeout(r, 400));
    const syncAfterTimeout = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs/${tJobId}/sync`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);
    expect(syncAfterTimeout.body.status).toBe('QUEUED');
    expect(syncAfterTimeout.body.requeued).toBe(true);

    // Mark recovery outbox published before next step so backlog stays clean
    await prisma.outboxEvent.updateMany({
      where: { aggregateId: tJobId, status: OutboxEventStatus.UNPUBLISHED },
      data: { status: OutboxEventStatus.PUBLISHED, publishedAt: new Date() },
    });

    // B. Outbox Exponential Backoff + Dead-Letter (#13)
    const dlJob = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ projectId, mediaAssetId, instrument: 'piano', maxAttempts: 2 })
      .expect(202);
    const dlOutboxId = dlJob.body.outboxEventId as string;

    const retry1 = await outbox.markRetryWithExponentialBackoff(dlOutboxId, 'AI_503_TEMP', {
      maxRetries: 2,
      baseBackoffMs: 100,
      maxBackoffMs: 500,
    });
    expect(retry1.deadLettered).toBe(false);
    expect(retry1.delayMs).toBeGreaterThanOrEqual(50);

    const retry2 = await outbox.markRetryWithExponentialBackoff(dlOutboxId, 'AI_503_STILL_DOWN', {
      maxRetries: 2,
      baseBackoffMs: 100,
      maxBackoffMs: 500,
    });
    expect(retry2.deadLettered).toBe(true);
    expect(retry2.event.status).toBe(OutboxEventStatus.DEAD_LETTER);

    // C. Permanently stuck job (attemptCount == maxAttempts + expired lease) -> reconciled to terminal FAILED (#14)
    const stuckJobId = dlJob.body.jobId as string;
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      await tx.transcriptionJob.update({
        where: { id: stuckJobId },
        data: {
          status: TranscriptionJobStatus.TRANSCRIBING,
          attemptCount: 2,
          maxAttempts: 2,
          leaseOwner: 'dead-worker-forever',
          leaseExpiresAt: new Date(Date.now() - 10_000),
        },
      });
    });

    const stuckRec = await transcriptionService.reconcileAbandonedJobsForWorkspace(wsId);
    expect(stuckRec.deadLettered).toBe(1);

    const stuckDetail = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/transcriptions/jobs/${stuckJobId}`)
      .set('Cookie', cookieHeader({ mis_web_access: access }))
      .expect(200);
    expect(stuckDetail.body.status).toBe('FAILED');
    expect(stuckDetail.body.errorCode).toBe('JOB_ABANDONED_MAX_RETRIES');
    expect(stuckDetail.body.deadLetteredAt).not.toBeNull();

    // D. Verify customer workspace metrics endpoint returns strictly workspace-scoped counts (no global leak!)
    const metricsRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/transcriptions/metrics`)
      .set('Cookie', cookieHeader({ mis_web_access: access }))
      .expect(200);
    expect(metricsRes.body.workspaceId).toBe(wsId);
    expect(metricsRes.body.jobs.failed).toBeGreaterThanOrEqual(1);
    expect(metricsRes.body.jobs.deadLettered).toBeGreaterThanOrEqual(1);
    expect(metricsRes.body.outbox.deadLetterCount).toBeGreaterThanOrEqual(1);
    expect(metricsRes.body.orchestration).toBeUndefined();
    expect(metricsSvc.snapshot().dispatchAttempts).toBeGreaterThanOrEqual(1);
    expect(metricsSvc.snapshot().abandonedJobs).toBeGreaterThanOrEqual(1);
    expect(metricsSvc.snapshot().leaseExpirations).toBeGreaterThanOrEqual(1);
    expect(metricsSvc.snapshot().jobRecoveryCount).toBeGreaterThanOrEqual(1);
  });
});
