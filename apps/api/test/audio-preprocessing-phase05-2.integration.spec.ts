import type { INestApplication } from '@nestjs/common';
import {
  AudioPreprocessingJobStatus,
  MediaAssetStatus,
  OutboxEventStatus,
} from '@prisma/client';
import { Redis } from 'ioredis';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
import { S3ObjectStorageAdapter } from '../src/infrastructure/storage/s3-object-storage.adapter.js';
import type { AiPreprocessingJobStatusResponse } from '../src/modules/ai-integration/ai-contract.schemas.js';
import { HttpAiTranscriptionClient } from '../src/modules/ai-integration/http-ai-transcription.client.js';
import { AudioPreprocessingService } from '../src/modules/audio-preprocessing/audio-preprocessing.service.js';
import { InMemoryEmailDeliveryAdapter } from '../src/modules/identity-access/email-delivery.port.js';
import { TranscriptionOutboxRelayService } from '../src/modules/transcription/transcription-outbox-relay.service.js';

const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public';
const SHARED_HMAC_SECRET = 'phase05-2-audio-preprocessing-secret-32chars!!';
const REDIS_PASSWORD = 'CHANGE_ME_LOCAL_DEV_ONLY';
const REDIS_URL = `redis://:${REDIS_PASSWORD}@127.0.0.1:6379/0`;

function generateWavBuffer(opts?: {
  durationSec?: number;
  sampleRate?: number;
  channels?: number;
  amplitude?: number;
  freqHz?: number;
}): Buffer {
  const durationSec = opts?.durationSec ?? 0.5;
  const sampleRate = opts?.sampleRate ?? 44100;
  const channels = opts?.channels ?? 1;
  const amplitude = opts?.amplitude ?? 14000;
  const freqHz = opts?.freqHz ?? 440;

  const numFrames = Math.floor(sampleRate * durationSec);
  const dataSize = numFrames * channels * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < numFrames; i += 1) {
    const raw = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude);
    const sample = Math.max(-32768, Math.min(32767, raw));
    for (let ch = 0; ch < channels; ch += 1) {
      buf.writeInt16LE(sample, offset);
      offset += 2;
    }
  }
  return buf;
}

function sha256(buf: Buffer | Uint8Array): string {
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

function spawnPythonInstance(params: {
  pythonBin: string;
  aiServiceDir: string;
  port: number;
  workerId: string;
  tmpDir: string;
  s3Endpoint?: string;
  leaseSeconds?: number;
}): ChildProcess {
  return spawn(
    params.pythonBin,
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(params.port)],
    {
      cwd: params.aiServiceDir,
      env: {
        ...process.env,
        AI_APP_ENV: 'test',
        AI_WORKER_INSTANCE_ID: params.workerId,
        AI_INTERNAL_AUTH_SECRET: SHARED_HMAC_SECRET,
        AI_REDIS_URL: REDIS_URL,
        AI_FAIL_CLOSED_ON_REDIS_ERROR: 'true',
        AI_ENABLE_MOCK_PROVIDER: 'true',
        AI_S3_ENDPOINT: params.s3Endpoint ?? 'http://127.0.0.1:9000',
        AI_S3_REGION: 'us-east-1',
        AI_S3_ACCESS_KEY_ID: 'CHANGE_ME_LOCAL_DEV_ONLY',
        AI_S3_SECRET_ACCESS_KEY: 'CHANGE_ME_LOCAL_DEV_ONLY',
        AI_S3_FORCE_PATH_STYLE: 'true',
        AI_PREPROCESSING_TMP_DIR: params.tmpDir,
        AI_JOB_LEASE_SECONDS: String(params.leaseSeconds ?? 2),
        AI_JOB_HEARTBEAT_INTERVAL_SECONDS: '0.4',
      },
      stdio: 'pipe',
    },
  );
}

async function readStreamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('Phase 05.2 — Audio Ingestion & Preprocessing Foundation (Live PostgreSQL 17 + Redis 8 + RustFS + FFmpeg + 2x Python)', () => {
  const prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 12 });
  const redis = new Redis({ host: '127.0.0.1', port: 6379, password: REDIS_PASSWORD, db: 0 });
  const emailDelivery = new InMemoryEmailDeliveryAdapter();
  const rateLimiter = new RateLimiterService();

  const aiServiceDir = resolve(process.cwd(), '../../services/ai-transcription');
  const venvPython = join(aiServiceDir, '.venv', 'Scripts', 'python.exe');
  const pythonBin = existsSync(venvPython) ? venvPython : 'python';

  const runId = randomUUID().slice(0, 8);
  const isolatedTmpDir = join(tmpdir(), `mis-phase052-prep-${runId}`);
  const pyPort1 = 18081;
  const pyPort2 = 18082;
  const pyPortDeadS3 = 18083;
  const pyUrl1 = `http://127.0.0.1:${pyPort1}`;
  const pyUrl2 = `http://127.0.0.1:${pyPort2}`;
  const pyUrlDeadS3 = `http://127.0.0.1:${pyPortDeadS3}`;

  const authConfig = loadAuthConfig({
    ...process.env,
    NODE_ENV: 'test',
    COOKIE_SECURE: 'false',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000,http://localhost:3001',
  });
  const mediaConfig = loadMediaConfig({
    ...process.env,
    NODE_ENV: 'test',
    S3_ENDPOINT: 'http://127.0.0.1:9000',
    S3_BUCKET_MEDIA: 'mis-media-private-dev',
    S3_ACCESS_KEY_ID: 'CHANGE_ME_LOCAL_DEV_ONLY',
    S3_SECRET_ACCESS_KEY: 'CHANGE_ME_LOCAL_DEV_ONLY',
    S3_FORCE_PATH_STYLE: 'true',
  });
  const aiConfig = loadAiIntegrationConfig({
    NODE_ENV: 'test',
    AI_SERVICE_BASE_URL: pyUrl1,
    AI_INTERNAL_AUTH_SECRET: SHARED_HMAC_SECRET,
    AI_DISPATCH_TIMEOUT_MS: '5000',
    AI_POLL_TIMEOUT_MS: '5000',
  });
  const queueConfig = loadQueueConfig({
    NODE_ENV: 'test',
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: '6379',
    REDIS_PASSWORD: REDIS_PASSWORD,
    OUTBOX_RELAY_QUEUE_NAME: `mis-phase052-relay-${runId}`,
    OUTBOX_POLL_INTERVAL_MS: '120',
    OUTBOX_LEASE_SECONDS: '2',
    OUTBOX_MAX_RETRIES: '2',
    OUTBOX_BASE_BACKOFF_MS: '80',
    OUTBOX_MAX_BACKOFF_MS: '200',
    JOB_EXECUTION_LEASE_SECONDS: '3',
    JOB_MAX_ATTEMPTS: '3',
    OUTBOX_RELAY_AUTO_START: 'false',
  });

  const s3Adapter = new S3ObjectStorageAdapter(mediaConfig);
  const emailsToSoftDelete: string[] = [];

  let app: INestApplication;
  let pyProc1: ChildProcess | null = null;
  let pyProc2: ChildProcess | null = null;
  let pyProcDeadS3: ChildProcess | null = null;

  async function getCsrf(): Promise<{ token: string; cookie: string }> {
    const res = await request(app.getHttpServer()).get('/api/v1/auth/csrf').expect(200);
    const token = res.body.csrfToken as string;
    return { token, cookie: `mis_csrf=${token}` };
  }

  async function createUserAndWorkspace(prefix: string) {
    const csrf = await getCsrf();
    const email = `${prefix}.${runId}.${randomUUID().slice(0, 4)}@example.com`;
    const password = 'AudioPrep!StrongPassword2026';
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
    const access = extractCookie(login.headers['set-cookie'], 'mis_web_access')!;

    const wsRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: `Prep Studio ${prefix} ${runId}` })
      .expect(201);

    return {
      userId: reg.body.userId as string,
      access,
      wsId: wsRes.body.workspace.id as string,
    };
  }

  async function uploadRawAssetForPreprocessing(params: {
    userId: string;
    wsId: string;
    content: Buffer;
    filename: string;
    declaredMime: string;
    status?: MediaAssetStatus;
  }) {
    const assetId = randomUUID();
    const key = `workspaces/${params.wsId}/original/${assetId}/object.bin`;
    const digest = sha256(params.content);
    const putUrl = await s3Adapter.createPresignedPutUrl({
      bucket: mediaConfig.s3BucketMedia,
      key,
      contentLength: params.content.byteLength,
      expiresInSeconds: 300,
    });
    const putRes = await fetch(putUrl, {
      method: 'PUT',
      headers: { 'Content-Length': String(params.content.byteLength) },
      body: new Uint8Array(params.content),
    });
    expect(putRes.ok).toBe(true);

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${params.wsId}, true)`;
      await tx.mediaAsset.create({
        data: {
          id: assetId,
          workspaceId: params.wsId,
          uploadedByUserId: params.userId,
          storageBucket: mediaConfig.s3BucketMedia,
          storageKey: key,
          originalFilename: params.filename,
          mimeType: params.declaredMime,
          byteSize: BigInt(Math.max(0, params.content.byteLength)),
          sha256Hex: digest,
          verifiedSha256Hex: digest,
          status: params.status ?? MediaAssetStatus.UPLOADED,
        },
      });
    });

    return { assetId, storageKey: key, originalSha256: digest };
  }

  async function waitUntilSyncedTerminal(
    access: string,
    wsId: string,
    jobId: string,
    maxPolls = 60,
  ) {
    const csrf = await getCsrf();
    let res = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs/${jobId}/sync`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);
    for (
      let i = 0;
      i < maxPolls && res.body.status !== 'COMPLETED' && res.body.status !== 'FAILED';
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 120));
      res = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs/${jobId}/sync`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
        .set('x-csrf-token', csrf.token)
        .expect(200);
    }
    return res.body;
  }

  beforeAll(async () => {
    mkdirSync(isolatedTmpDir, { recursive: true });
    await prisma.$connect();
    await s3Adapter.ensurePrivateBucket(mediaConfig.s3BucketMedia);

    pyProc1 = spawnPythonInstance({
      pythonBin,
      aiServiceDir,
      port: pyPort1,
      workerId: `prep-py-1-${runId}`,
      tmpDir: isolatedTmpDir,
      leaseSeconds: 2,
    });
    pyProc2 = spawnPythonInstance({
      pythonBin,
      aiServiceDir,
      port: pyPort2,
      workerId: `prep-py-2-${runId}`,
      tmpDir: isolatedTmpDir,
      leaseSeconds: 2,
    });
    pyProcDeadS3 = spawnPythonInstance({
      pythonBin,
      aiServiceDir,
      port: pyPortDeadS3,
      workerId: `prep-py-deads3-${runId}`,
      tmpDir: isolatedTmpDir,
      s3Endpoint: 'http://127.0.0.1:19994',
      leaseSeconds: 2,
    });
    await Promise.all([
      waitForHealth(pyUrl1),
      waitForHealth(pyUrl2),
      waitForHealth(pyUrlDeadS3),
    ]);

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
  }, 30_000);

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
    if (pyProc1) pyProc1.kill();
    if (pyProc2) pyProc2.kill();
    if (pyProcDeadS3) pyProcDeadS3.kill();
    rmSync(isolatedTmpDir, { recursive: true, force: true });
  });

  it('1. Valid Audio, Mono & Stereo Profiles, Segmentation, Original SHA-256 Immutable, Processed SHA-256 Verified & Temp Cleanup (#1, #8, #16, #17, #18)', async () => {
    const { userId, access, wsId } = await createUserAndWorkspace('valid');
    const csrf = await getCsrf();
    const prepService = app.get(AudioPreprocessingService);

    // List versioned preprocessing profiles
    const profRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/audio-preprocessing/profiles`)
      .set('Cookie', cookieHeader({ mis_web_access: access }))
      .expect(200);
    expect(profRes.body.profiles.length).toBeGreaterThanOrEqual(3);

    // Upload valid 1.8s 44.1kHz stereo WAV
    const stereoWav = generateWavBuffer({ durationSec: 1.8, sampleRate: 44100, channels: 2 });
    const uploaded = await uploadRawAssetForPreprocessing({
      userId,
      wsId,
      content: stereoWav,
      filename: 'nocturne_stereo.wav',
      declaredMime: 'audio/wav',
      status: MediaAssetStatus.READY,
    });

    // A. Normalize stereo -> piano_transcription_v1 (22.05kHz mono) with 0.8s segmentation
    const created = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({
        mediaAssetId: uploaded.assetId,
        profileId: 'piano_transcription_v1',
        profileVersion: '1.0.0',
        maxSegmentDurationSec: 0.8,
        idempotencyKey: `idem-${runId}-1`,
      })
      .expect(202);
    const jobId = created.body.jobId as string;

    // Duplicate idempotencyKey returns existing job without creating duplicate
    const dupCreate = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({
        mediaAssetId: uploaded.assetId,
        profileId: 'piano_transcription_v1',
        idempotencyKey: `idem-${runId}-1`,
      })
      .expect(202);
    expect(dupCreate.body.jobId).toBe(jobId);
    expect(dupCreate.body.idempotentReplay).toBe(true);

    await prepService.dispatchPreprocessingJob(wsId, jobId, {
      correlationId: created.body.correlationId as string,
      requestId: 'req-prep-valid',
      outboxEventId: created.body.outboxEventId as string,
      maxSegmentDurationSec: 0.8,
    });

    const synced = await waitUntilSyncedTerminal(access, wsId, jobId);
    expect(synced.status).toBe('COMPLETED');

    const detail = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs/${jobId}`)
      .set('Cookie', cookieHeader({ mis_web_access: access }))
      .expect(200);
    expect(detail.body.sampleRateHz).toBe(22050);
    expect(detail.body.channels).toBe(1);
    expect(detail.body.codecName).toBe('pcm_s16le');
    expect(detail.body.bitDepth).toBe(16);
    expect(detail.body.segmentCount).toBeGreaterThanOrEqual(2);
    expect(detail.body.originalSha256Hex).toBe(uploaded.originalSha256);
    expect(detail.body.ffmpegVersion).toContain('ffmpeg');

    // #16: Verify original S3 object SHA-256 is 100% unchanged!
    const origStream = await s3Adapter.getObjectStream(
      mediaConfig.s3BucketMedia,
      uploaded.storageKey,
    );
    const origDownloaded = await readStreamToBuffer(origStream);
    expect(sha256(origDownloaded)).toBe(uploaded.originalSha256);

    // #17: Download normalized WAV & segment 0 via authorized presigned URLs & independently verify SHA-256!
    const mainUrlRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs/${jobId}/artifact-url`)
      .set('Cookie', cookieHeader({ mis_web_access: access }))
      .expect(200);
    const mainBytes = Buffer.from(await (await fetch(mainUrlRes.body.downloadUrl as string)).arrayBuffer());
    expect(sha256(mainBytes)).toBe(detail.body.processedSha256Hex);

    const segUrlRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs/${jobId}/artifact-url?segmentIndex=0`)
      .set('Cookie', cookieHeader({ mis_web_access: access }))
      .expect(200);
    const segBytes = Buffer.from(await (await fetch(segUrlRes.body.downloadUrl as string)).arrayBuffer());
    expect(sha256(segBytes)).toBe(segUrlRes.body.expectedSha256);

    // #8: Stereo preservation profile (`piano_stereo_v1` -> 44.1kHz, 2 channels)
    const stereoJob = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({
        mediaAssetId: uploaded.assetId,
        profileId: 'piano_stereo_v1',
        profileVersion: '1.0.0',
      })
      .expect(202);
    await prepService.dispatchPreprocessingJob(wsId, stereoJob.body.jobId as string, {
      correlationId: stereoJob.body.correlationId as string,
      requestId: 'req-prep-stereo',
      outboxEventId: stereoJob.body.outboxEventId as string,
      profileId: 'piano_stereo_v1',
      profileVersion: '1.0.0',
    });
    const stereoDone = await waitUntilSyncedTerminal(access, wsId, stereoJob.body.jobId as string);
    expect(stereoDone.status).toBe('COMPLETED');
    const stereoDetail = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs/${stereoJob.body.jobId}`)
      .set('Cookie', cookieHeader({ mis_web_access: access }))
      .expect(200);
    expect(stereoDetail.body.channels).toBe(2);
    expect(stereoDetail.body.sampleRateHz).toBe(44100);

    // #18: Isolated temporary processing directory is completely cleaned up!
    expect(readdirSync(isolatedTmpDir)).toEqual([]);
  }, 25_000);

  it('2. Audio Validation Matrix: Spoofed MIME, Corrupted Audio, Empty File, Oversized, Over-Duration, Unsupported Sample Rate & Temp Cleanup (#2, #3, #4, #5, #6, #7, #18)', async () => {
    const { userId, access, wsId } = await createUserAndWorkspace('validate');
    const csrf = await getCsrf();
    const prepService = app.get(AudioPreprocessingService);

    const validWav = generateWavBuffer({ durationSec: 1.0, sampleRate: 44100, channels: 1 });
    const cases: Array<{
      label: string;
      content: Buffer;
      filename: string;
      declaredMime: string;
      expectedCode: string;
      maxFileSizeBytes?: number;
      maxDurationSec?: number;
    }> = [
      {
        label: 'spoofed-mime',
        content: Buffer.from('<html><body>Not audio</body></html>', 'utf8'),
        filename: 'fake.wav',
        declaredMime: 'audio/wav',
        expectedCode: 'MIME_SPOOFING_DETECTED',
      },
      {
        label: 'corrupted-truncated',
        content: validWav.subarray(0, 180),
        filename: 'corrupt.wav',
        declaredMime: 'audio/wav',
        expectedCode: 'CORRUPTED_AUDIO',
      },
      {
        label: 'empty-file',
        content: Buffer.alloc(0),
        filename: 'empty.wav',
        declaredMime: 'audio/wav',
        expectedCode: 'EMPTY_AUDIO_FILE',
      },
      {
        label: 'oversized',
        content: validWav,
        filename: 'big.wav',
        declaredMime: 'audio/wav',
        maxFileSizeBytes: 1024,
        expectedCode: 'FILE_TOO_LARGE',
      },
      {
        label: 'over-duration',
        content: validWav,
        filename: 'long.wav',
        declaredMime: 'audio/wav',
        maxDurationSec: 0.25,
        expectedCode: 'DURATION_EXCEEDS_LIMIT',
      },
      {
        label: 'unsupported-sr',
        content: generateWavBuffer({ durationSec: 0.4, sampleRate: 4000, channels: 1 }),
        filename: 'lowsr.wav',
        declaredMime: 'audio/wav',
        expectedCode: 'UNSUPPORTED_SAMPLE_RATE',
      },
    ];

    for (const tc of cases) {
      const uploaded = await uploadRawAssetForPreprocessing({
        userId,
        wsId,
        content: tc.content,
        filename: tc.filename,
        declaredMime: tc.declaredMime,
      });

      const created = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
        .set('x-csrf-token', csrf.token)
        .send({
          mediaAssetId: uploaded.assetId,
          maxFileSizeBytes: tc.maxFileSizeBytes,
          maxDurationSec: tc.maxDurationSec,
        })
        .expect(202);
      const jobId = created.body.jobId as string;

      await prepService.dispatchPreprocessingJob(wsId, jobId, {
        correlationId: created.body.correlationId as string,
        requestId: `req-${tc.label}`,
        outboxEventId: created.body.outboxEventId as string,
        maxFileSizeBytes: tc.maxFileSizeBytes ?? null,
        maxDurationSec: tc.maxDurationSec ?? null,
      });

      const synced = await waitUntilSyncedTerminal(access, wsId, jobId);
      expect(synced.status).toBe('FAILED');
      const detail = await request(app.getHttpServer())
        .get(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs/${jobId}`)
        .set('Cookie', cookieHeader({ mis_web_access: access }))
        .expect(200);
      expect(detail.body.errorCode).toBe(tc.expectedCode);
    }

    // #18: Zero temp directories leaked after all 6 validation failures!
    expect(readdirSync(isolatedTmpDir)).toEqual([]);
  }, 25_000);

  it('3. Signal Analysis: Clipping Detection & Silence Analysis Without Trimming Musical Content (#9, #10)', async () => {
    const { userId, access, wsId } = await createUserAndWorkspace('signal');
    const csrf = await getCsrf();
    const prepService = app.get(AudioPreprocessingService);

    // #9: Clipped audio
    const clipped = await uploadRawAssetForPreprocessing({
      userId,
      wsId,
      content: generateWavBuffer({ durationSec: 0.4, sampleRate: 22050, channels: 1, amplitude: 36000 }),
      filename: 'clipped_piano.wav',
      declaredMime: 'audio/wav',
      status: MediaAssetStatus.READY,
    });
    const clipJob = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ mediaAssetId: clipped.assetId })
      .expect(202);
    await prepService.dispatchPreprocessingJob(wsId, clipJob.body.jobId as string, {
      correlationId: clipJob.body.correlationId as string,
      requestId: 'req-clip-e2e',
      outboxEventId: clipJob.body.outboxEventId as string,
    });
    expect((await waitUntilSyncedTerminal(access, wsId, clipJob.body.jobId as string)).status).toBe(
      'COMPLETED',
    );
    const clipDetail = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs/${clipJob.body.jobId}`)
      .set('Cookie', cookieHeader({ mis_web_access: access }))
      .expect(200);
    expect(clipDetail.body.clippingDetected).toBe(true);
    expect(clipDetail.body.clippedSampleCount).toBeGreaterThan(0);
    expect(clipDetail.body.warningsJson).toContain('AUDIO_CLIPPING_DETECTED');

    // #10: Pure digital silence (1.0s preserved, NOT trimmed!)
    const silent = await uploadRawAssetForPreprocessing({
      userId,
      wsId,
      content: generateWavBuffer({ durationSec: 1.0, sampleRate: 22050, channels: 1, amplitude: 0 }),
      filename: 'silent_rest.wav',
      declaredMime: 'audio/wav',
      status: MediaAssetStatus.READY,
    });
    const silJob = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ mediaAssetId: silent.assetId })
      .expect(202);
    await prepService.dispatchPreprocessingJob(wsId, silJob.body.jobId as string, {
      correlationId: silJob.body.correlationId as string,
      requestId: 'req-sil-e2e',
      outboxEventId: silJob.body.outboxEventId as string,
    });
    expect((await waitUntilSyncedTerminal(access, wsId, silJob.body.jobId as string)).status).toBe(
      'COMPLETED',
    );
    const silDetail = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs/${silJob.body.jobId}`)
      .set('Cookie', cookieHeader({ mis_web_access: access }))
      .expect(200);
    expect(silDetail.body.isMostlySilent).toBe(true);
    expect(silDetail.body.silenceRatio).toBeGreaterThanOrEqual(0.95);
    expect(silDetail.body.durationMs).toBeGreaterThanOrEqual(950);
    expect(silDetail.body.parametersJson.trim_silence).toBe(false);
    expect(silDetail.body.parametersJson.apply_denoise).toBe(false);
    expect(silDetail.body.warningsJson).toContain('AUDIO_MOSTLY_SILENT');
  }, 25_000);

  it('4. Distributed Reliability: Two Workers Claiming Same Job, Worker Crash Mid-Preprocessing + Retry, and Stale Fencing Generation (#11, #12, #13, #14)', async () => {
    const { userId, access, wsId } = await createUserAndWorkspace('distrel');
    const csrf = await getCsrf();
    const prepService = app.get(AudioPreprocessingService);

    const wav = generateWavBuffer({ durationSec: 0.5, sampleRate: 44100, channels: 1 });
    const uploaded = await uploadRawAssetForPreprocessing({
      userId,
      wsId,
      content: wav,
      filename: 'etude_rel.wav',
      declaredMime: 'audio/wav',
      status: MediaAssetStatus.READY,
    });

    // #13: Two separate Python workers receiving the exact same preprocessing job simultaneously!
    const dualJob = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ mediaAssetId: uploaded.assetId })
      .expect(202);
    const dualJobId = dualJob.body.jobId as string;

    const client1 = new HttpAiTranscriptionClient(
      loadAiIntegrationConfig({
        NODE_ENV: 'test',
        AI_SERVICE_BASE_URL: pyUrl1,
        AI_INTERNAL_AUTH_SECRET: SHARED_HMAC_SECRET,
      }),
    );
    const client2 = new HttpAiTranscriptionClient(
      loadAiIntegrationConfig({
        NODE_ENV: 'test',
        AI_SERVICE_BASE_URL: pyUrl2,
        AI_INTERNAL_AUTH_SECRET: SHARED_HMAC_SECRET,
      }),
    );
    const dualPayload = {
      contract_version: '1.0' as const,
      job_id: dualJobId,
      workspace_id: wsId,
      media_asset_id: uploaded.assetId,
      correlation_id: dualJob.body.correlationId as string,
      request_id: 'req-dual-race',
      fencing_generation: 1,
      profile_id: 'piano_transcription_v1',
      profile_version: '1.0.0',
      storage_bucket: mediaConfig.s3BucketMedia,
      source_storage_key: uploaded.storageKey,
      output_storage_prefix: `workspaces/${wsId}/derived/${uploaded.assetId}/preprocessed/piano_transcription_v1/1.0.0/${dualJobId}`,
      expected_original_sha256: uploaded.originalSha256,
      original_filename: 'etude_rel.wav',
      declared_mime_type: 'audio/wav',
      options: { simulate_delay_ms: 400 },
    };
    const [acc1, acc2] = await Promise.all([
      client1.submitPreprocessingJob(dualPayload, { requestId: 'r-w1', correlationId: 'c-dual' }),
      client2.submitPreprocessingJob(dualPayload, { requestId: 'r-w2', correlationId: 'c-dual' }),
    ]);
    expect([acc1.idempotent_replay, acc2.idempotent_replay].sort()).toEqual([false, true]);
    expect((await waitUntilSyncedTerminal(access, wsId, dualJobId)).status).toBe('COMPLETED');

    // #11 & #12: Real Python SIGKILL mid-preprocessing + restart + reconciler recovery + retry same job!
    const crashJob = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ mediaAssetId: uploaded.assetId, maxAttempts: 3 })
      .expect(202);
    const crashJobId = crashJob.body.jobId as string;

    await prepService.dispatchPreprocessingJob(wsId, crashJobId, {
      correlationId: crashJob.body.correlationId as string,
      requestId: 'req-before-crash',
      outboxEventId: crashJob.body.outboxEventId as string,
      options: { simulate_delay_ms: 5000 },
    });
    await new Promise((r) => setTimeout(r, 250));
    pyProc1!.kill();
    pyProc1 = null;

    pyProc1 = spawnPythonInstance({
      pythonBin,
      aiServiceDir,
      port: pyPort1,
      workerId: `prep-py-1b-${runId}`,
      tmpDir: isolatedTmpDir,
      leaseSeconds: 2,
    });
    await waitForHealth(pyUrl1);

    // Wait for dead worker's Redis lock to expire & expire PostgreSQL lease
    await new Promise((r) => setTimeout(r, 2300));
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      await tx.audioPreprocessingJob.update({
        where: { id: crashJobId },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });
    });

    const rec = await prepService.reconcileAbandonedPreprocessingJobsForWorkspace(wsId);
    expect(rec.recovered).toBe(1);

    // Retry the SAME job on recovered Python instance (fencing_generation bumps to 2)
    const retryDisp = await prepService.dispatchPreprocessingJob(wsId, crashJobId, {
      correlationId: crashJob.body.correlationId as string,
      requestId: 'req-after-crash',
      options: { simulate_delay_ms: 0 },
    });
    expect(retryDisp.fencingGeneration).toBe(2);

    // #14: Stale Worker A (fencing_generation=1) tries to commit BEFORE Worker B finishes -> REJECTED!
    const nowIso = new Date().toISOString();
    const stalePayload: AiPreprocessingJobStatusResponse = {
      contract_version: '1.0',
      job_id: crashJobId,
      correlation_id: crashJob.body.correlationId as string,
      status: 'SUCCEEDED',
      profile_id: 'piano_transcription_v1',
      profile_version: '1.0.0',
      fencing_generation: 1,
      accepted_at: nowIso,
      started_at: nowIso,
      completed_at: nowIso,
      result: {
        result_schema_version: '1.0.0',
        job_id: crashJobId,
        workspace_id: wsId,
        media_asset_id: uploaded.assetId,
        correlation_id: crashJob.body.correlationId as string,
        profile_id: 'piano_transcription_v1',
        profile_version: '1.0.0',
        ffmpeg_version: 'stale-ffmpeg',
        original_sha256: uploaded.originalSha256,
        processed_storage_bucket: mediaConfig.s3BucketMedia,
        processed_storage_key: `workspaces/${wsId}/derived/${uploaded.assetId}/preprocessed/stale.wav`,
        processed_sha256: 'c'.repeat(64),
        processed_byte_size: 1234,
        duration_ms: 500,
        sample_rate_hz: 22050,
        channels: 1,
        codec_name: 'pcm_s16le',
        bit_depth: 16,
        signal_analysis: {
          peak_dbfs: -3,
          rms_dbfs: -12,
          clipping_detected: false,
          clipped_sample_count: 0,
          clipped_sample_ratio: 0,
          silence_ratio: 0,
          leading_silence_ms: 0,
          trailing_silence_ms: 0,
          is_mostly_silent: false,
        },
        segments: [],
        validation_report: {
          valid: true,
          file_size_bytes: wav.byteLength,
          audio_stream_count: 1,
          original_sha256_verified: true,
          checks_passed: ['file_size'],
        },
        processing_parameters: {},
        warnings: [],
        started_at: nowIso,
        completed_at: nowIso,
        processing_duration_ms: 10,
      },
      error: null,
    };

    const staleBefore = await prepService.reconcilePreprocessingStatus(
      wsId,
      crashJobId,
      stalePayload,
    );
    expect(staleBefore.staleFencingRejected).toBe(true);
    expect(staleBefore.alreadyCommitted).toBe(false);

    // Worker B completes normally with generation=2
    const workerBDone = await waitUntilSyncedTerminal(access, wsId, crashJobId);
    expect(workerBDone.status).toBe('COMPLETED');
    const detailB = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs/${crashJobId}`)
      .set('Cookie', cookieHeader({ mis_web_access: access }))
      .expect(200);
    expect(detailB.body.processedSha256Hex).not.toBe('c'.repeat(64));

    // Stale Worker A tries again AFTER Worker B committed -> REJECTED, Worker B result intact!
    const staleAfter = await prepService.reconcilePreprocessingStatus(
      wsId,
      crashJobId,
      stalePayload,
    );
    expect(staleAfter.staleFencingRejected).toBe(true);
    expect(staleAfter.alreadyCommitted).toBe(true);
    const detailAfter = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/audio-preprocessing/jobs/${crashJobId}`)
      .set('Cookie', cookieHeader({ mis_web_access: access }))
      .expect(200);
    expect(detailAfter.body.processedSha256Hex).toBe(detailB.body.processedSha256Hex);
  }, 30_000);

  it('5. Workspace Isolation, Full Redis Data Loss Recovery via Unified Outbox Relay & Object Storage Unavailable (#15, #19, #20)', async () => {
    const wsA = await createUserAndWorkspace('isoA');
    const wsB = await createUserAndWorkspace('isoB');
    const csrf = await getCsrf();
    const prepService = app.get(AudioPreprocessingService);
    const relay = app.get(TranscriptionOutboxRelayService);

    const wav = generateWavBuffer({ durationSec: 0.5, sampleRate: 44100, channels: 1 });
    const assetA = await uploadRawAssetForPreprocessing({
      userId: wsA.userId,
      wsId: wsA.wsId,
      content: wav,
      filename: 'wsA_piano.wav',
      declaredMime: 'audio/wav',
      status: MediaAssetStatus.READY,
    });

    // #19: Full Redis Data Loss Recovery (create -> dispatch -> FLUSHALL -> recover -> unified BullMQ relay -> COMPLETED!)
    const lossJob = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsA.wsId}/audio-preprocessing/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: wsA.access }))
      .set('x-csrf-token', csrf.token)
      .send({ mediaAssetId: assetA.assetId, maxAttempts: 3 })
      .expect(202);
    const lossJobId = lossJob.body.jobId as string;

    await prepService.dispatchPreprocessingJob(wsA.wsId, lossJobId, {
      correlationId: lossJob.body.correlationId as string,
      requestId: 'req-pre-flushall',
      outboxEventId: lossJob.body.outboxEventId as string,
      options: { simulate_delay_ms: 4000 },
    });

    // Wipe Redis completely & restart Python cleanly against empty Redis
    pyProc1!.kill();
    pyProc1 = null;
    await redis.flushall();
    expect(await redis.dbsize()).toBe(0);

    pyProc1 = spawnPythonInstance({
      pythonBin,
      aiServiceDir,
      port: pyPort1,
      workerId: `prep-py-postflush-${runId}`,
      tmpDir: isolatedTmpDir,
      leaseSeconds: 2,
    });
    await waitForHealth(pyUrl1);

    // Expire PG lease -> reconciler recovers strictly from PostgreSQL & emits outbox event
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsA.wsId}, true)`;
      await tx.audioPreprocessingJob.update({
        where: { id: lossJobId },
        data: { leaseExpiresAt: new Date(Date.now() - 2000) },
      });
    });

    const lossRec = await prepService.reconcileAbandonedPreprocessingJobsForWorkspace(wsA.wsId);
    expect(lossRec.recovered).toBe(1);

    // Start unified BullMQ Outbox Relay -> automatically picks up `audio.preprocessing.requested`!
    await relay.start({ queueName: `mis-phase052-relay-${runId}-rec`, pollIntervalMs: 120 });
    try {
      for (let i = 0; i < 40; i += 1) {
        const pendingOutbox = await prisma.outboxEvent.count({
          where: {
            aggregateId: lossJobId,
            status: { in: [OutboxEventStatus.UNPUBLISHED, OutboxEventStatus.PROCESSING] },
          },
        });
        if (pendingOutbox === 0) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const syncedPostLoss = await waitUntilSyncedTerminal(wsA.access, wsA.wsId, lossJobId);
      expect(syncedPostLoss.status).toBe('COMPLETED');
    } finally {
      await relay.stop();
    }

    const detailA = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsA.wsId}/audio-preprocessing/jobs/${lossJobId}`)
      .set('Cookie', cookieHeader({ mis_web_access: wsA.access }))
      .expect(200);
    expect(detailA.body.attemptCount).toBe(2);
    expect(detailA.body.processedSha256Hex).toMatch(/^[a-f0-9]{64}$/);

    // #15: Workspace B CANNOT read Workspace A's job OR download Workspace A's processed artifact!
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsA.wsId}/audio-preprocessing/jobs/${lossJobId}`)
      .set('Cookie', cookieHeader({ mis_web_access: wsB.access }))
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('WORKSPACE_ACCESS_DENIED'));

    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsA.wsId}/audio-preprocessing/jobs/${lossJobId}/artifact-url`)
      .set('Cookie', cookieHeader({ mis_web_access: wsB.access }))
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('WORKSPACE_ACCESS_DENIED'));

    // Even querying Workspace B's own route with Workspace A's jobId is blocked by PostgreSQL FORCE RLS -> 404!
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsB.wsId}/audio-preprocessing/jobs/${lossJobId}`)
      .set('Cookie', cookieHeader({ mis_web_access: wsB.access }))
      .expect(404)
      .expect((r) => expect(r.body.errorCode).toBe('PREPROCESSING_JOB_NOT_FOUND'));

    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsB.wsId}/audio-preprocessing/jobs/${lossJobId}/artifact-url`)
      .set('Cookie', cookieHeader({ mis_web_access: wsB.access }))
      .expect(404);

    // #20: Object storage unavailable -> Python fails with retryable OBJECT_STORAGE_UNAVAILABLE & NestJS re-queues cleanly!
    const deadS3Prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 4 });
    await deadS3Prisma.$connect();
    const deadS3App = await createConfiguredApp({
      config: authConfig,
      mediaConfig,
      queueConfig,
      aiConfig: loadAiIntegrationConfig({
        NODE_ENV: 'test',
        AI_SERVICE_BASE_URL: pyUrlDeadS3,
        AI_INTERNAL_AUTH_SECRET: SHARED_HMAC_SECRET,
        AI_DISPATCH_TIMEOUT_MS: '4000',
        AI_POLL_TIMEOUT_MS: '4000',
      }),
      objectStorage: s3Adapter,
      prisma: deadS3Prisma,
      emailDelivery,
      rateLimiter,
    });
    await deadS3App.init();
    try {
      const deadPrepSvc = deadS3App.get(AudioPreprocessingService);
      const s3DownJob = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsA.wsId}/audio-preprocessing/jobs`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: wsA.access }))
        .set('x-csrf-token', csrf.token)
        .send({ mediaAssetId: assetA.assetId, maxAttempts: 3 })
        .expect(202);
      const s3DownJobId = s3DownJob.body.jobId as string;

      await deadPrepSvc.dispatchPreprocessingJob(wsA.wsId, s3DownJobId, {
        correlationId: s3DownJob.body.correlationId as string,
        requestId: 'req-s3-down',
        outboxEventId: s3DownJob.body.outboxEventId as string,
      });

      // Wait for dead-S3 Python worker to detect unreachable S3 and mark retryable FAILED
      let syncDown = await deadPrepSvc.syncPreprocessingJobStatus(wsA.userId, wsA.wsId, s3DownJobId, {
        requestId: 'req-sync-s3-down',
      });
      for (let i = 0; i < 40 && syncDown.status === AudioPreprocessingJobStatus.PREPROCESSING; i += 1) {
        await new Promise((r) => setTimeout(r, 150));
        syncDown = await deadPrepSvc.syncPreprocessingJobStatus(wsA.userId, wsA.wsId, s3DownJobId, {
          requestId: 'req-sync-s3-down',
        });
      }
      expect(syncDown.status).toBe(AudioPreprocessingJobStatus.QUEUED);
      expect('requeued' in syncDown && syncDown.requeued).toBe(true);
      expect('error' in syncDown && syncDown.error?.error_code).toBe('OBJECT_STORAGE_UNAVAILABLE');
      expect('error' in syncDown && syncDown.error?.retryable).toBe(true);
    } finally {
      await deadS3App.close();
    }
  }, 30_000);
});
