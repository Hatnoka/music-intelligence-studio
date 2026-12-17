import type { INestApplication } from '@nestjs/common';
import { OutboxEventStatus, TranscriptionJobStatus, WorkspaceMemberRole } from '@prisma/client';
import { Redis } from 'ioredis';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as OTPAuth from 'otpauth';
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
import type { AiJobStatusResponse } from '../src/modules/ai-integration/ai-contract.schemas.js';
import { InMemoryEmailDeliveryAdapter } from '../src/modules/identity-access/email-delivery.port.js';
import { TranscriptionOutboxRelayService } from '../src/modules/transcription/transcription-outbox-relay.service.js';
import { TranscriptionService } from '../src/modules/transcription/transcription.service.js';

const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public';
const SHARED_HMAC_SECRET = 'phase05-1-2-distributed-reliability-secret-32c';
const REDIS_PASSWORD = 'CHANGE_ME_LOCAL_DEV_ONLY';
const REDIS_URL = `redis://:${REDIS_PASSWORD}@127.0.0.1:6379/0`;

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

function sha256(buf: Buffer | string): string {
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

function generateTotp(secretBase32: string, timestampMs = Date.now()): string {
  const totp = new OTPAuth.TOTP({
    issuer: 'Music Intelligence Studio',
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
  return totp.generate({ timestamp: timestampMs });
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
        AI_JOB_HEARTBEAT_INTERVAL_SECONDS: '0.4',
      },
      stdio: 'pipe',
    },
  );
}

function buildCanonicalStatus(
  jobId: string,
  fencingGeneration: number,
  midiPitch: number,
): AiJobStatusResponse {
  const now = new Date().toISOString();
  return {
    contract_version: '1.0',
    job_id: jobId,
    correlation_id: `corr_${jobId}`,
    status: 'SUCCEEDED',
    provider_id: 'mock_piano',
    model_id: 'mock-piano-v1',
    model_version: '1.0.0',
    fencing_generation: fencingGeneration,
    lease_owner: null,
    lease_expires_at: null,
    heartbeat_at: now,
    accepted_at: now,
    started_at: now,
    completed_at: now,
    result: {
      result_schema_version: '1.0.0',
      time_unit: 'milliseconds',
      job_id: jobId,
      correlation_id: `corr_${jobId}`,
      provider_id: 'mock_piano',
      model_id: 'mock-piano-v1',
      model_version: '1.0.0',
      audio_duration_ms: 400,
      sample_rate_hz: 44100,
      channels: 1,
      instrument: 'piano',
      tracks: [
        {
          track_index: 0,
          name: 'Piano',
          instrument: 'piano',
          notes: [
            {
              onset_ms: 0,
              offset_ms: 250,
              midi_pitch: midiPitch,
              velocity: 90,
              confidence: 0.99,
              hand: 'right',
              staff: 1,
            },
          ],
          pedal_events: [],
        },
      ],
      processing_metadata: {
        inference_duration_ms: 15,
        queue_wait_ms: 2,
        device: 'mock',
        audio_sha256: 'b'.repeat(64),
        is_mock_output: true,
      },
      warnings: [],
    },
    error: null,
  };
}

describe('Phase 05.1.2 — Final Distributed Job Reliability Review (Live Postgres + Redis 8 + RustFS + Python)', () => {
  const prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 12 });
  const redis = new Redis({
    host: '127.0.0.1',
    port: 6379,
    password: REDIS_PASSWORD,
    db: 0,
  });
  const emailDelivery = new InMemoryEmailDeliveryAdapter();
  const rateLimiter = new RateLimiterService();

  const aiServiceDir = resolve(process.cwd(), '../../services/ai-transcription');
  const venvPython = join(aiServiceDir, '.venv', 'Scripts', 'python.exe');
  const pythonBin = existsSync(venvPython) ? venvPython : 'python';

  const pyPort = 18071;
  const pyUrl = `http://127.0.0.1:${pyPort}`;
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
    AI_SERVICE_BASE_URL: pyUrl,
    AI_INTERNAL_AUTH_SECRET: SHARED_HMAC_SECRET,
    AI_DISPATCH_TIMEOUT_MS: '4000',
    AI_POLL_TIMEOUT_MS: '4000',
  });
  const queueConfig = loadQueueConfig({
    NODE_ENV: 'test',
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: '6379',
    REDIS_PASSWORD: REDIS_PASSWORD,
    OUTBOX_RELAY_QUEUE_NAME: `mis-phase0512-relay-${runId}`,
    OUTBOX_POLL_INTERVAL_MS: '150',
    OUTBOX_LEASE_SECONDS: '2',
    OUTBOX_MAX_RETRIES: '2',
    OUTBOX_BASE_BACKOFF_MS: '80',
    OUTBOX_MAX_BACKOFF_MS: '200',
    JOB_EXECUTION_LEASE_SECONDS: '3',
    JOB_MAX_ATTEMPTS: '3',
    JOB_RECONCILE_INTERVAL_MS: '500',
    OUTBOX_RELAY_AUTO_START: 'false',
  });

  const s3Adapter = new S3ObjectStorageAdapter(mediaConfig);
  const emailsToSoftDelete: string[] = [];

  let app: INestApplication;
  let pyProc: ChildProcess | null = null;

  async function getCsrf(): Promise<{ token: string; cookie: string }> {
    const res = await request(app.getHttpServer()).get('/api/v1/auth/csrf').expect(200);
    const token = res.body.csrfToken as string;
    return { token, cookie: `mis_csrf=${token}` };
  }

  async function registerAndLogin(prefix: string) {
    const csrf = await getCsrf();
    const email = `${prefix}.${runId}.${randomUUID().slice(0, 4)}@example.com`;
    const password = 'DistReliability!Strong2026';
    emailsToSoftDelete.push(email);

    const reg = await request(app.getHttpServer())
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

    return {
      userId: reg.body.userId as string,
      email,
      password,
      access: extractCookie(login.headers['set-cookie'], 'mis_web_access')!,
    };
  }

  async function setupWorkspaceProjectAndReadyWav(prefix: string) {
    const user = await registerAndLogin(prefix);
    const csrf = await getCsrf();

    const wsRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: user.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: `Phase0512 Studio ${prefix} ${runId}` })
      .expect(201);
    const wsId = wsRes.body.workspace.id as string;

    const projRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: user.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: `Piano Work ${prefix}`, projectType: 'PIANO_TRANSCRIPTION' })
      .expect(201);
    const projectId = projRes.body.project.id as string;

    const wav = generateValidWavBuffer(0.4, 44100);
    const hash = sha256(wav);
    const sess = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: user.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        originalFilename: 'sonata.wav',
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
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: user.access }))
      .set('x-csrf-token', csrf.token)
      .send({})
      .expect(200);
    expect(comp.body.status).toBe('READY');

    return {
      ...user,
      wsId,
      projectId,
      mediaAssetId: sess.body.assetId as string,
    };
  }

  beforeAll(async () => {
    await prisma.$connect();
    await s3Adapter.ensurePrivateBucket(mediaConfig.s3BucketMedia);

    pyProc = spawnPythonInstance(pythonBin, aiServiceDir, pyPort, `py-0512-${runId}`, 2);
    await waitForHealth(pyUrl);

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
    await redis.quit();
    if (pyProc) pyProc.kill();
  });

  it('1. Full Redis Data Loss Recovery (Live FLUSHALL): recovers job strictly from PostgreSQL and commits exactly one result', async () => {
    const { access, userId, wsId, projectId, mediaAssetId } =
      await setupWorkspaceProjectAndReadyWav('redisloss');
    const csrf = await getCsrf();
    const transcriptionService = app.get(TranscriptionService);

    // 1. Create job in PostgreSQL (attemptCount=0, PENDING)
    const created = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ projectId, mediaAssetId, instrument: 'piano', maxAttempts: 3 })
      .expect(202);
    const jobId = created.body.jobId as string;

    // 2. Dispatch to live Python -> TRANSCRIBING (fencing_generation=1)
    const firstDispatch = await transcriptionService.dispatchJobToAiService(wsId, jobId, {
      correlationId: created.body.correlationId as string,
      requestId: 'req-before-redis-loss',
      outboxEventId: created.body.outboxEventId as string,
      options: { mock_delay_ms: 4000 },
    });
    expect(firstDispatch.status).toBe(TranscriptionJobStatus.TRANSCRIBING);
    expect(firstDispatch.fencingGeneration).toBe(1);

    // 3. Simulate total volatile Redis data loss (FLUSHALL) + restart Python cleanly against empty Redis
    pyProc!.kill();
    pyProc = null;
    await redis.flushall();
    expect(await redis.dbsize()).toBe(0);

    pyProc = spawnPythonInstance(pythonBin, aiServiceDir, pyPort, `py-0512-postloss-${runId}`, 2);
    await waitForHealth(pyUrl);

    // 4. Expire PostgreSQL lease and run reconciliation -> MUST recover strictly from PostgreSQL!
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      await tx.transcriptionJob.update({
        where: { id: jobId },
        data: { leaseExpiresAt: new Date(Date.now() - 2000) },
      });
    });

    const rec = await transcriptionService.reconcileAbandonedJobsForWorkspace(wsId);
    expect(rec.recovered).toBe(1);
    expect(rec.deadLettered).toBe(0);

    // Verify recovery outbox event was enqueued in PostgreSQL
    const recoveryOutbox = await prisma.outboxEvent.findFirst({
      where: { aggregateId: jobId, status: OutboxEventStatus.UNPUBLISHED },
      orderBy: { createdAt: 'desc' },
    });
    expect(recoveryOutbox).not.toBeNull();

    // 5. Re-dispatch recovered job -> fencing_generation bumps monotonically to 2 even though Redis was empty!
    const secondDispatch = await transcriptionService.dispatchJobToAiService(wsId, jobId, {
      correlationId: created.body.correlationId as string,
      requestId: 'req-after-redis-loss',
      outboxEventId: recoveryOutbox!.id,
      options: { mock_delay_ms: 0 },
    });
    expect(secondDispatch.status).toBe(TranscriptionJobStatus.TRANSCRIBING);
    expect(secondDispatch.fencingGeneration).toBe(2);

    // 6. Sync completion -> COMPLETED with strictly ONE transcription_outputs row!
    let synced = await transcriptionService.syncJobStatusFromAiService(userId, wsId, jobId, {
      requestId: 'req-sync-post-loss',
    });
    for (let i = 0; i < 30 && synced.status !== TranscriptionJobStatus.COMPLETED; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      synced = await transcriptionService.syncJobStatusFromAiService(userId, wsId, jobId, {
        requestId: 'req-sync-post-loss',
      });
    }
    expect(synced.status).toBe(TranscriptionJobStatus.COMPLETED);

    const detail = await transcriptionService.getTranscriptionJob(userId, wsId, jobId);
    expect(detail.status).toBe(TranscriptionJobStatus.COMPLETED);
    expect(detail.attemptCount).toBe(2);
    expect(detail.outputs).toHaveLength(1);
  }, 25_000);

  it('2. Split-Brain Worker Recovery & Stale Fencing Token Rejection (Live Redis + Live PostgreSQL)', async () => {
    const { access, userId, wsId, projectId, mediaAssetId } =
      await setupWorkspaceProjectAndReadyWav('splitbrain');
    const csrf = await getCsrf();
    const transcriptionService = app.get(TranscriptionService);

    const created = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ projectId, mediaAssetId, instrument: 'piano', maxAttempts: 3 })
      .expect(202);
    const jobId = created.body.jobId as string;

    // 1. Worker A claims job J (fencing_generation = 1)
    const workerADispatch = await transcriptionService.dispatchJobToAiService(wsId, jobId, {
      correlationId: created.body.correlationId as string,
      requestId: 'req-worker-a',
      outboxEventId: created.body.outboxEventId as string,
      leaseOwner: 'worker-A',
      options: { mock_delay_ms: 4000 },
    });
    expect(workerADispatch.fencingGeneration).toBe(1);

    // 2. Worker A pauses/stops renewing lease -> BOTH Redis lock and PG lease expire!
    await redis.del(`mis:ai:lock:${jobId}`);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      await tx.transcriptionJob.update({
        where: { id: jobId },
        data: { leaseExpiresAt: new Date(Date.now() - 2000) },
      });
    });

    // 3. Reconciler recovers job and Worker B claims job J with newer fencing_generation = 2!
    const rec = await transcriptionService.reconcileAbandonedJobsForWorkspace(wsId);
    expect(rec.recovered).toBe(1);

    const workerBDispatch = await transcriptionService.dispatchJobToAiService(wsId, jobId, {
      correlationId: created.body.correlationId as string,
      requestId: 'req-worker-b',
      leaseOwner: 'worker-B',
      options: { mock_delay_ms: 2000 },
    });
    expect(workerBDispatch.fencingGeneration).toBe(2);

    // 4. BEFORE Worker B commits, stalled Worker A wakes up and tries to commit stale generation=1 (pitch=60)
    const staleWorkerAStatus = buildCanonicalStatus(jobId, 1, 60);
    const staleBeforeB = await transcriptionService.reconcileAiStatus(
      wsId,
      jobId,
      staleWorkerAStatus,
    );
    expect(staleBeforeB.staleFencingRejected).toBe(true);
    expect(staleBeforeB.alreadyCommitted).toBe(false);
    expect(staleBeforeB.status).toBe(TranscriptionJobStatus.TRANSCRIBING);

    // Confirm ZERO outputs were written by stale Worker A!
    const midDetail = await transcriptionService.getTranscriptionJob(userId, wsId, jobId);
    expect(midDetail.outputs).toHaveLength(0);

    // 5. Worker B completes inference and commits generation=2 (pitch=72)
    const workerBStatus = buildCanonicalStatus(jobId, 2, 72);
    const workerBCommit = await transcriptionService.reconcileAiStatus(wsId, jobId, workerBStatus);
    expect(workerBCommit.status).toBe(TranscriptionJobStatus.COMPLETED);
    expect(workerBCommit.alreadyCommitted).toBe(false);
    expect(workerBCommit.staleFencingRejected).toBe(false);

    const detailAfterB = await transcriptionService.getTranscriptionJob(userId, wsId, jobId);
    expect(detailAfterB.outputs).toHaveLength(1);
    const workerBDigest = detailAfterB.outputs[0]!.sha256Hex;

    // 6. AFTER Worker B committed, stale Worker A tries again -> REJECTED & Worker B's result unchanged!
    const staleAfterB = await transcriptionService.reconcileAiStatus(
      wsId,
      jobId,
      staleWorkerAStatus,
    );
    expect(staleAfterB.alreadyCommitted).toBe(true);
    expect(staleAfterB.staleFencingRejected).toBe(true);
    expect(staleAfterB.status).toBe(TranscriptionJobStatus.COMPLETED);

    const finalDetail = await transcriptionService.getTranscriptionJob(userId, wsId, jobId);
    expect(finalDetail.status).toBe(TranscriptionJobStatus.COMPLETED);
    expect(finalDetail.outputs).toHaveLength(1);
    expect(finalDetail.outputs[0]!.sha256Hex).toBe(workerBDigest);
  }, 25_000);

  it('3. Atomic Result Commit: Concurrent Promise.all Commits & Duplicate Result Submissions Produce Strictly One Immutable Output', async () => {
    const { access, userId, wsId, projectId, mediaAssetId } =
      await setupWorkspaceProjectAndReadyWav('atomcommit');
    const csrf = await getCsrf();
    const transcriptionService = app.get(TranscriptionService);

    const created = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ projectId, mediaAssetId, instrument: 'piano', maxAttempts: 2 })
      .expect(202);
    const jobId = created.body.jobId as string;

    await transcriptionService.dispatchJobToAiService(wsId, jobId, {
      correlationId: created.body.correlationId as string,
      requestId: 'req-atomic-race',
      outboxEventId: created.body.outboxEventId as string,
      options: { mock_delay_ms: 0 },
    });

    const payloadA = buildCanonicalStatus(jobId, 1, 64);
    const payloadB = buildCanonicalStatus(jobId, 1, 67);

    // Race two simultaneous SUCCEEDED commits against the same job row in live PostgreSQL!
    const [resA, resB] = await Promise.all([
      transcriptionService.reconcileAiStatus(wsId, jobId, payloadA),
      transcriptionService.reconcileAiStatus(wsId, jobId, payloadB),
    ]);

    const committedFlags = [resA.alreadyCommitted, resB.alreadyCommitted].sort();
    expect(committedFlags).toEqual([false, true]);
    expect(resA.status).toBe(TranscriptionJobStatus.COMPLETED);
    expect(resB.status).toBe(TranscriptionJobStatus.COMPLETED);

    const afterRace = await transcriptionService.getTranscriptionJob(userId, wsId, jobId);
    expect(afterRace.outputs).toHaveLength(1);
    const winningDigest = afterRace.outputs[0]!.sha256Hex;

    // Duplicate third result submission cannot overwrite winning output or insert a second row!
    const dupThird = await transcriptionService.reconcileAiStatus(
      wsId,
      jobId,
      buildCanonicalStatus(jobId, 2, 81),
    );
    expect(dupThird.alreadyCommitted).toBe(true);
    const afterDup = await transcriptionService.getTranscriptionJob(userId, wsId, jobId);
    expect(afterDup.outputs).toHaveLength(1);
    expect(afterDup.outputs[0]!.sha256Hex).toBe(winningDigest);
  });

  it('4. Reconciler Safety: Protects Healthy Long-Running Inference, Concurrent Reconcilers, Python Unavailable & Periodic Scheduler', async () => {
    const { access, userId, wsId, projectId, mediaAssetId } =
      await setupWorkspaceProjectAndReadyWav('recsafe');
    const csrf = await getCsrf();
    const transcriptionService = app.get(TranscriptionService);
    const relay = app.get(TranscriptionOutboxRelayService);

    // 4A. Healthy long-running inference (live Python heartbeat) MUST have PG lease extended, NOT failed!
    const healthyJob = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ projectId, mediaAssetId, instrument: 'piano', maxAttempts: 2 })
      .expect(202);
    const healthyJobId = healthyJob.body.jobId as string;

    await transcriptionService.dispatchJobToAiService(wsId, healthyJobId, {
      correlationId: healthyJob.body.correlationId as string,
      requestId: 'req-healthy-slow',
      outboxEventId: healthyJob.body.outboxEventId as string,
      options: { mock_delay_ms: 4000 },
    });
    // Wait briefly so Python enters RUNNING & keeps renewing Redis lease
    await new Promise((r) => setTimeout(r, 250));

    // Expire ONLY the PostgreSQL lease while Python is still actively healthy & heartbeating
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      await tx.transcriptionJob.update({
        where: { id: healthyJobId },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });
    });

    const healthyRec = await transcriptionService.reconcileAbandonedJobsForWorkspace(wsId);
    expect(healthyRec.extendedHealthy).toBe(1);
    expect(healthyRec.recovered).toBe(0);
    expect(healthyRec.deadLettered).toBe(0);

    const healthyAfter = await transcriptionService.getTranscriptionJob(userId, wsId, healthyJobId);
    expect(healthyAfter.status).toBe(TranscriptionJobStatus.TRANSCRIBING);
    expect(healthyAfter.leaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());

    // 4B. Concurrent reconcilers racing on the same expired abandoned job -> strictly ONE recovery!
    const raceJob = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ projectId, mediaAssetId, instrument: 'piano', maxAttempts: 3 })
      .expect(202);
    const raceJobId = raceJob.body.jobId as string;

    await prisma.outboxEvent.update({
      where: { id: raceJob.body.outboxEventId as string },
      data: { status: OutboxEventStatus.PUBLISHED, publishedAt: new Date() },
    });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      await tx.transcriptionJob.update({
        where: { id: raceJobId },
        data: {
          status: TranscriptionJobStatus.TRANSCRIBING,
          attemptCount: 1,
          leaseOwner: 'dead-worker-race',
          leaseExpiresAt: new Date(Date.now() - 5000),
        },
      });
    });

    const [recA, recB] = await Promise.all([
      transcriptionService.reconcileAbandonedJobsForWorkspace(wsId, { workerId: 'rec-A' }),
      transcriptionService.reconcileAbandonedJobsForWorkspace(wsId, { workerId: 'rec-B' }),
    ]);
    expect(recA.recovered + recB.recovered).toBe(1);

    const raceOutboxCount = await prisma.outboxEvent.count({
      where: { aggregateId: raceJobId, status: OutboxEventStatus.UNPUBLISHED },
    });
    expect(raceOutboxCount).toBe(1);

    // 4C. Python unavailable during reconciliation -> bounded recovery / deferral without crashing!
    const deadAiConfig = loadAiIntegrationConfig({
      NODE_ENV: 'test',
      AI_SERVICE_BASE_URL: 'http://127.0.0.1:19997', // Unreachable port
      AI_INTERNAL_AUTH_SECRET: SHARED_HMAC_SECRET,
      AI_DISPATCH_TIMEOUT_MS: '500',
      AI_POLL_TIMEOUT_MS: '500',
    });
    const downPrisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 4 });
    await downPrisma.$connect();
    const downApp = await createConfiguredApp({
      config: authConfig,
      mediaConfig,
      queueConfig,
      aiConfig: deadAiConfig,
      objectStorage: s3Adapter,
      prisma: downPrisma,
      emailDelivery,
      rateLimiter,
    });
    await downApp.init();
    try {
      const downTranscription = downApp.get(TranscriptionService);

      // Exhausted attempt job during transient Python outage -> DEFERRED (not falsely failed!)
      const deferJob = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
        .set('x-csrf-token', csrf.token)
        .send({ projectId, mediaAssetId, instrument: 'piano', maxAttempts: 2 })
        .expect(202);
      const deferJobId = deferJob.body.jobId as string;

      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
        await tx.transcriptionJob.update({
          where: { id: deferJobId },
          data: {
            status: TranscriptionJobStatus.TRANSCRIBING,
            attemptCount: 2,
            maxAttempts: 2,
            startedAt: new Date(),
            leaseOwner: 'worker-during-outage',
            leaseExpiresAt: new Date(Date.now() - 5000),
          },
        });
      });

      const downRec = await downTranscription.reconcileAbandonedJobsForWorkspace(wsId);
      expect(downRec.unavailableDeferred).toBe(1);
      expect(downRec.deadLettered).toBe(0);

      // Clean up deferred job so subsequent sweep doesn't touch it
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
        await tx.transcriptionJob.update({
          where: { id: deferJobId },
          data: { status: TranscriptionJobStatus.CANCELLED, leaseExpiresAt: null },
        });
      });
    } finally {
      await downApp.close();
    }

    // 4D. Continuous bounded periodic reconciler sweep across active workspaces (under RLS!)
    const periodicJob = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ projectId, mediaAssetId, instrument: 'piano', maxAttempts: 3 })
      .expect(202);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      await tx.transcriptionJob.update({
        where: { id: periodicJob.body.jobId as string },
        data: {
          status: TranscriptionJobStatus.TRANSCRIBING,
          attemptCount: 1,
          leaseOwner: 'crashed-periodic',
          leaseExpiresAt: new Date(Date.now() - 5000),
        },
      });
    });

    // Sweep until our workspace is covered by the bounded round-robin cursor
    let totalPeriodicRecovered = 0;
    for (let i = 0; i < 10 && totalPeriodicRecovered === 0; i += 1) {
      const sweep = await relay.reconcileActiveWorkspacesOnce(50, 25);
      expect(sweep.workspacesScanned).toBeGreaterThanOrEqual(1);
      totalPeriodicRecovered += sweep.recovered;
    }
    expect(totalPeriodicRecovered).toBeGreaterThanOrEqual(1);
  }, 25_000);

  it('5. Metrics Security: Strict Workspace Isolation, Role Authorization & Independent Admin Operational Metrics', async () => {
    const wsA = await setupWorkspaceProjectAndReadyWav('metricsA');
    const wsB = await setupWorkspaceProjectAndReadyWav('metricsB');
    const editorUser = await registerAndLogin('metricsA-editor');
    const viewerUser = await registerAndLogin('metricsA-viewer');
    const adminUser = await registerAndLogin('metrics-superadmin');
    const csrf = await getCsrf();
    const outbox = app.get(OutboxService);

    // Add EDITOR and VIEWER to Workspace A
    await prisma.workspaceMember.createMany({
      data: [
        { workspaceId: wsA.wsId, userId: editorUser.userId, role: WorkspaceMemberRole.EDITOR },
        { workspaceId: wsA.wsId, userId: viewerUser.userId, role: WorkspaceMemberRole.VIEWER },
      ],
    });

    // Create 1 PENDING job in Workspace A
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsA.wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: wsA.access }))
      .set('x-csrf-token', csrf.token)
      .send({ projectId: wsA.projectId, mediaAssetId: wsA.mediaAssetId, instrument: 'piano' })
      .expect(202);

    // Create 1 FAILED + DEAD_LETTER job & DEAD_LETTER outbox in Workspace B!
    const jobB = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsB.wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: wsB.access }))
      .set('x-csrf-token', csrf.token)
      .send({ projectId: wsB.projectId, mediaAssetId: wsB.mediaAssetId, instrument: 'piano' })
      .expect(202);

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsB.wsId}, true)`;
      await tx.transcriptionJob.update({
        where: { id: jobB.body.jobId as string },
        data: {
          status: TranscriptionJobStatus.FAILED,
          errorCode: 'TEST_WS_B_FAILURE',
          completedAt: new Date(),
          deadLetteredAt: new Date(),
        },
      });
    });
    await outbox.markRetryWithExponentialBackoff(jobB.body.outboxEventId as string, 'WS_B_DLQ', {
      maxRetries: 1,
      baseBackoffMs: 50,
      maxBackoffMs: 100,
      forceDeadLetter: true,
    });

    // 1. Workspace A OWNER sees ONLY Workspace A counts (ZERO leakage from Workspace B, ZERO global orchestration!)
    const metricsA = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsA.wsId}/transcriptions/metrics`)
      .set('Cookie', cookieHeader({ mis_web_access: wsA.access }))
      .expect(200);
    expect(metricsA.body.workspaceId).toBe(wsA.wsId);
    expect(metricsA.body.jobs.total).toBe(1);
    expect(metricsA.body.jobs.pending).toBe(1);
    expect(metricsA.body.jobs.failed).toBe(0);
    expect(metricsA.body.jobs.deadLettered).toBe(0);
    expect(metricsA.body.outbox.deadLetterCount).toBe(0);
    expect(metricsA.body.orchestration).toBeUndefined();

    // Workspace B OWNER sees Workspace B's dead-lettered job & outbox
    const metricsB = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsB.wsId}/transcriptions/metrics`)
      .set('Cookie', cookieHeader({ mis_web_access: wsB.access }))
      .expect(200);
    expect(metricsB.body.workspaceId).toBe(wsB.wsId);
    expect(metricsB.body.jobs.failed).toBe(1);
    expect(metricsB.body.jobs.deadLettered).toBe(1);
    expect(metricsB.body.outbox.deadLetterCount).toBe(1);
    expect(metricsB.body.orchestration).toBeUndefined();

    // 2. Unauthorized workspace roles (EDITOR, VIEWER) denied with 403!
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsA.wsId}/transcriptions/metrics`)
      .set('Cookie', cookieHeader({ mis_web_access: editorUser.access }))
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('INSUFFICIENT_WORKSPACE_ROLE'));

    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsA.wsId}/transcriptions/metrics`)
      .set('Cookie', cookieHeader({ mis_web_access: viewerUser.access }))
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('INSUFFICIENT_WORKSPACE_ROLE'));

    // 3. Cross-tenant outsider (Workspace B owner querying Workspace A metrics) denied with 403!
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsA.wsId}/transcriptions/metrics`)
      .set('Cookie', cookieHeader({ mis_web_access: wsB.access }))
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('WORKSPACE_ACCESS_DENIED'));

    // 4. Customer Web session CANNOT access global Admin operational metrics!
    await request(app.getHttpServer())
      .get('/api/v1/admin/transcription-metrics')
      .set('Cookie', cookieHeader({ mis_web_access: wsA.access }))
      .expect(401);

    // 5. Independent Admin session (SUPER_ADMIN + MFA + admin.audit.read) CAN access global operational metrics!
    const superRole = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
    await prisma.userRole.create({ data: { userId: adminUser.userId, roleId: superRole.id } });

    const boot = await request(app.getHttpServer())
      .post('/api/v1/admin/auth/login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({ email: adminUser.email, password: adminUser.password })
      .expect(200);
    const setup = await request(app.getHttpServer())
      .post('/api/v1/admin/auth/mfa/bootstrap-setup')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({ bootstrapToken: boot.body.bootstrapToken })
      .expect(200);
    const verify = await request(app.getHttpServer())
      .post('/api/v1/admin/auth/mfa/bootstrap-verify')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({
        bootstrapToken: boot.body.bootstrapToken,
        code: generateTotp(setup.body.manualSecret as string),
      })
      .expect(200);
    const adminAccess = extractCookie(verify.headers['set-cookie'], 'mis_admin_access')!;

    const adminMetrics = await request(app.getHttpServer())
      .get('/api/v1/admin/transcription-metrics')
      .set('Cookie', cookieHeader({ mis_admin_access: adminAccess }))
      .expect(200);
    expect(adminMetrics.body.outbox.deadLetterCount).toBeGreaterThanOrEqual(1);
    expect(typeof adminMetrics.body.orchestration.dispatchAttempts).toBe('number');
    expect(typeof adminMetrics.body.orchestration.pythonWorkerAvailability).toBe('number');
  }, 25_000);
});
