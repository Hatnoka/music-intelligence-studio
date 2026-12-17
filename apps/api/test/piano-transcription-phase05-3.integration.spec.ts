import type { INestApplication } from '@nestjs/common';
import {
  AudioPreprocessingJobStatus,
  MediaAssetStatus,
  TranscriptionJobStatus,
} from '@prisma/client';
import { Redis } from 'ioredis';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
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
import {
  INTERNAL_AI_CONTRACT_VERSION,
  type AiJobStatusResponse,
} from '../src/modules/ai-integration/ai-contract.schemas.js';
import { HttpAiTranscriptionClient } from '../src/modules/ai-integration/http-ai-transcription.client.js';
import { AudioPreprocessingService } from '../src/modules/audio-preprocessing/audio-preprocessing.service.js';
import { InMemoryEmailDeliveryAdapter } from '../src/modules/identity-access/email-delivery.port.js';
import { TranscriptionOutboxRelayService } from '../src/modules/transcription/transcription-outbox-relay.service.js';
import { TranscriptionService } from '../src/modules/transcription/transcription.service.js';

const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public';
const SHARED_HMAC_SECRET = 'phase05-3-real-piano-engine-secret-32chars!!';
const REDIS_PASSWORD = 'CHANGE_ME_LOCAL_DEV_ONLY';
const REDIS_URL = `redis://:${REDIS_PASSWORD}@127.0.0.1:6379/0`;

interface SynthNote {
  midiPitch: number;
  onsetSec: number;
  offsetSec: number;
  velocity?: number;
}

/**
 * Deterministic physical-acoustic piano WAV generator (stereo 44.1 kHz PCM16)
 * so tests exercise real FFmpeg stereo->mono 22.05 kHz preprocessing + real Basic Pitch ONNX.
 */
function synthesizePianoWavBuffer(
  notes: SynthNote[],
  opts?: { durationSec?: number; sampleRate?: number; channels?: number },
): Buffer {
  const durationSec = opts?.durationSec ?? 2.6;
  const sampleRate = opts?.sampleRate ?? 44100;
  const channels = opts?.channels ?? 2;
  const numFrames = Math.floor(sampleRate * durationSec);
  const mono = new Float64Array(numFrames);

  for (const n of notes) {
    const f0 = 440.0 * Math.pow(2, (n.midiPitch - 69) / 12);
    const velGain = ((n.velocity ?? 88) / 127) * 0.35;
    const startIdx = Math.max(0, Math.floor(n.onsetSec * sampleRate));
    const relEnd = Math.min(durationSec, n.offsetSec + 0.08);
    const endIdx = Math.min(numFrames, Math.floor(relEnd * sampleRate));
    const noteDur = Math.max(0.05, n.offsetSec - n.onsetSec);
    const inharm = 0.00018 * Math.pow(f0 / 261.63, 1.3);

    for (let i = startIdx; i < endIdx; i += 1) {
      const t = (i - startIdx) / sampleRate;
      const attack = 1 - Math.exp(-t / 0.003);
      const damper = t <= noteDur ? 1.0 : Math.exp(-(t - noteDur) / 0.018);
      let sample = 0;
      for (let h = 1; h <= 6; h += 1) {
        const fh = h * f0 * Math.sqrt(1 + inharm * h * h);
        if (fh >= sampleRate * 0.45) break;
        const amp = 1.0 / Math.pow(h, 1.15);
        const decay = Math.exp(-t / (1.8 / Math.sqrt(h)));
        sample += amp * decay * Math.sin(2 * Math.PI * fh * t);
      }
      mono[i] = (mono[i] ?? 0) + velGain * attack * damper * sample;
    }
  }

  let peak = 0;
  for (let i = 0; i < numFrames; i += 1) {
    const a = Math.abs(mono[i] ?? 0);
    if (a > peak) peak = a;
  }
  const scale = peak > 0.88 ? 0.88 / peak : 1.0;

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
    const clamped = Math.max(-1, Math.min(1, (mono[i] ?? 0) * scale));
    const pcm = Math.round(clamped * 32767);
    for (let ch = 0; ch < channels; ch += 1) {
      buf.writeInt16LE(pcm, offset);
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

async function waitForHealth(baseUrl: string, timeoutMs = 20_000): Promise<void> {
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

function spawnRealPianoPythonInstance(params: {
  pythonBin: string;
  aiServiceDir: string;
  artifactsDir: string;
  port: number;
  workerId: string;
  tmpDir: string;
  enableBasicPitch?: boolean;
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
        AI_ENABLE_BASIC_PITCH_PROVIDER: String(params.enableBasicPitch ?? true),
        AI_ENABLE_MOCK_PROVIDER: 'false',
        AI_MODEL_ARTIFACTS_DIR: params.artifactsDir,
        AI_ONNX_INTRA_OP_THREADS: '4',
        AI_ONNX_INTER_OP_THREADS: '1',
        AI_MIN_AVAILABLE_RAM_MB: '32',
        AI_S3_ENDPOINT: 'http://127.0.0.1:9000',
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

describe('Phase 05.3 — Real Piano Transcription Engine E2E (Live PostgreSQL 17 + Redis 8 + RustFS + FFmpeg + 2x Real ONNX Python Workers)', () => {
  const prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 12 });
  const redis = new Redis({ host: '127.0.0.1', port: 6379, password: REDIS_PASSWORD, db: 0 });
  const emailDelivery = new InMemoryEmailDeliveryAdapter();
  const rateLimiter = new RateLimiterService();

  const aiServiceDir = resolve(process.cwd(), '../../services/ai-transcription');
  const artifactsDir = join(aiServiceDir, '.model_artifacts');
  const venvPython = join(aiServiceDir, '.venv', 'Scripts', 'python.exe');
  const pythonBin = existsSync(venvPython) ? venvPython : 'python';

  const runId = randomUUID().slice(0, 8);
  const isolatedTmpDir = join(tmpdir(), `mis-phase053-piano-${runId}`);
  const emptyArtifactsDir = join(isolatedTmpDir, 'empty-artifacts');
  const pyPort1 = 18091;
  const pyPort2 = 18092;
  const pyPortNoModel = 18093;
  const pyUrl1 = `http://127.0.0.1:${pyPort1}`;
  const pyUrl2 = `http://127.0.0.1:${pyPort2}`;
  const pyUrlNoModel = `http://127.0.0.1:${pyPortNoModel}`;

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
    AI_DISPATCH_TIMEOUT_MS: '8000',
    AI_POLL_TIMEOUT_MS: '8000',
  });
  const queueConfig = loadQueueConfig({
    NODE_ENV: 'test',
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: '6379',
    REDIS_PASSWORD: REDIS_PASSWORD,
    OUTBOX_RELAY_QUEUE_NAME: `mis-phase053-relay-${runId}`,
    OUTBOX_POLL_INTERVAL_MS: '120',
    OUTBOX_LEASE_SECONDS: '2',
    OUTBOX_MAX_RETRIES: '2',
    OUTBOX_BASE_BACKOFF_MS: '80',
    OUTBOX_MAX_BACKOFF_MS: '200',
    JOB_EXECUTION_LEASE_SECONDS: '2',
    JOB_MAX_ATTEMPTS: '3',
    OUTBOX_RELAY_AUTO_START: 'false',
  });

  const s3Adapter = new S3ObjectStorageAdapter(mediaConfig);
  const emailsToSoftDelete: string[] = [];

  let app: INestApplication;
  let pyProc1: ChildProcess | null = null;
  let pyProc2: ChildProcess | null = null;
  let pyProcNoModel: ChildProcess | null = null;

  async function getCsrf(): Promise<{ token: string; cookie: string }> {
    const res = await request(app.getHttpServer()).get('/api/v1/auth/csrf').expect(200);
    const token = res.body.csrfToken as string;
    return { token, cookie: `mis_csrf=${token}` };
  }

  async function createUserWorkspaceAndProject(prefix: string) {
    const csrf = await getCsrf();
    const email = `${prefix}.${runId}.${randomUUID().slice(0, 4)}@example.com`;
    const password = 'PianoEngine!StrongPassword2026';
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
      .send({ name: `Piano Studio ${prefix} ${runId}` })
      .expect(201);
    const wsId = wsRes.body.workspace.id as string;

    const projRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: `Piano Project ${prefix}`, projectType: 'PIANO_TRANSCRIPTION' })
      .expect(201);

    return {
      userId: reg.body.userId as string,
      access,
      wsId,
      projectId: projRes.body.project.id as string,
    };
  }

  async function uploadPianoWavAsset(params: {
    userId: string;
    wsId: string;
    content: Buffer;
    filename: string;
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
          mimeType: 'audio/wav',
          containerFormat: 'wav',
          byteSize: BigInt(params.content.byteLength),
          sha256Hex: digest,
          verifiedSha256Hex: digest,
          status: MediaAssetStatus.UPLOADED,
        },
      });
    });

    return { assetId, storageKey: key, originalSha256: digest };
  }

  async function runPreprocessingToCompleted(params: {
    access: string;
    wsId: string;
    mediaAssetId: string;
  }) {
    const csrf = await getCsrf();
    const prepService = app.get(AudioPreprocessingService);

    const created = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${params.wsId}/audio-preprocessing/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: params.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        mediaAssetId: params.mediaAssetId,
        profileId: 'piano_transcription_v1',
      })
      .expect(202);
    const prepJobId = created.body.jobId as string;

    await prepService.dispatchPreprocessingJob(params.wsId, prepJobId, {
      correlationId: created.body.correlationId as string,
      requestId: `req-prep-${randomUUID().slice(0, 8)}`,
      outboxEventId: created.body.outboxEventId as string,
      profileId: 'piano_transcription_v1',
    });

    for (let i = 0; i < 60; i += 1) {
      const syncRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${params.wsId}/audio-preprocessing/jobs/${prepJobId}/sync`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: params.access }))
        .set('x-csrf-token', csrf.token)
        .expect(200);
      if (syncRes.body.status === AudioPreprocessingJobStatus.COMPLETED) {
        const detail = await request(app.getHttpServer())
          .get(`/api/v1/workspaces/${params.wsId}/audio-preprocessing/jobs/${prepJobId}`)
          .set('Cookie', cookieHeader({ mis_web_access: params.access }))
          .expect(200);
        return { prepJobId, detail: detail.body };
      }
      if (syncRes.body.status === AudioPreprocessingJobStatus.FAILED) {
        throw new Error(`Preprocessing failed unexpectedly: ${JSON.stringify(syncRes.body)}`);
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error('Timed out waiting for preprocessing job to complete');
  }

  async function waitUntilTranscriptionTerminal(access: string, wsId: string, jobId: string) {
    const csrf = await getCsrf();
    for (let i = 0; i < 80; i += 1) {
      const res = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs/${jobId}/sync`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
        .set('x-csrf-token', csrf.token)
        .expect(200);
      if (
        res.body.status === TranscriptionJobStatus.COMPLETED ||
        res.body.status === TranscriptionJobStatus.FAILED
      ) {
        return res.body;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error(`Timed out waiting for transcription job ${jobId} to reach terminal state`);
  }

  beforeAll(async () => {
    mkdirSync(isolatedTmpDir, { recursive: true });
    mkdirSync(emptyArtifactsDir, { recursive: true });
    await prisma.$connect();
    await s3Adapter.ensurePrivateBucket(mediaConfig.s3BucketMedia);

    pyProc1 = spawnRealPianoPythonInstance({
      pythonBin,
      aiServiceDir,
      artifactsDir,
      port: pyPort1,
      workerId: `piano-py-1-${runId}`,
      tmpDir: isolatedTmpDir,
      enableBasicPitch: true,
      leaseSeconds: 2,
    });
    pyProc2 = spawnRealPianoPythonInstance({
      pythonBin,
      aiServiceDir,
      artifactsDir,
      port: pyPort2,
      workerId: `piano-py-2-${runId}`,
      tmpDir: isolatedTmpDir,
      enableBasicPitch: true,
      leaseSeconds: 2,
    });
    pyProcNoModel = spawnRealPianoPythonInstance({
      pythonBin,
      aiServiceDir,
      artifactsDir: emptyArtifactsDir,
      port: pyPortNoModel,
      workerId: `piano-py-nomodel-${runId}`,
      tmpDir: isolatedTmpDir,
      enableBasicPitch: false,
      leaseSeconds: 2,
    });

    await Promise.all([
      waitForHealth(pyUrl1),
      waitForHealth(pyUrl2),
      waitForHealth(pyUrlNoModel),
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
  }, 35_000);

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
    if (pyProcNoModel) pyProcNoModel.kill();
    rmSync(isolatedTmpDir, { recursive: true, force: true });
  });

  it('1. Full E2E Real Piano Pipeline: Upload Stereo WAV -> Phase 05.2 Preprocessing -> Phase 05.3 Basic Pitch ONNX via Unified Outbox Relay', async () => {
    const { userId, access, wsId, projectId } = await createUserWorkspaceAndProject('e2e');
    const csrf = await getCsrf();
    const relay = app.get(TranscriptionOutboxRelayService);

    // 1. Verify model discovery returns real Apache-2.0 Basic Pitch ONNX provider (not mock!)
    const modelsRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/transcriptions/models`)
      .set('Cookie', cookieHeader({ mis_web_access: access }))
      .expect(200);
    const bpModel = (modelsRes.body.models as Array<Record<string, unknown>>).find(
      (m) => m.model_id === 'basic-pitch-piano-v1',
    );
    expect(bpModel).toBeDefined();
    expect(bpModel?.provider_id).toBe('spotify_basic_pitch');
    expect(bpModel?.model_version).toBe('1.0.0');
    expect(bpModel?.is_default).toBe(true);
    expect(bpModel?.is_test_provider).toBe(false);
    expect((bpModel?.capabilities as Record<string, unknown>)?.velocity_estimation).toBe(false);
    expect((bpModel?.capabilities as Record<string, unknown>)?.sustain_pedal_support).toBe(false);

    // 2. Upload real synthesized C-major piano chord + arpeggio (44.1 kHz stereo WAV)
    const pianoWav = synthesizePianoWavBuffer(
      [
        { midiPitch: 60, onsetSec: 0.2, offsetSec: 1.0, velocity: 90 },
        { midiPitch: 64, onsetSec: 0.2, offsetSec: 1.0, velocity: 88 },
        { midiPitch: 67, onsetSec: 0.2, offsetSec: 1.0, velocity: 86 },
        { midiPitch: 72, onsetSec: 1.25, offsetSec: 2.05, velocity: 92 },
      ],
      { durationSec: 2.5, sampleRate: 44100, channels: 2 },
    );
    const uploaded = await uploadPianoWavAsset({
      userId,
      wsId,
      content: pianoWav,
      filename: 'c_major_piano.wav',
    });

    // 3. Run Phase 05.2 audio preprocessing (resamples stereo 44.1kHz -> mono 22.05kHz PCM16 WAV)
    const { prepJobId, detail: prepDetail } = await runPreprocessingToCompleted({
      access,
      wsId,
      mediaAssetId: uploaded.assetId,
    });
    expect(prepDetail.sampleRateHz).toBe(22050);
    expect(prepDetail.channels).toBe(1);
    expect(prepDetail.processedSha256Hex).toMatch(/^[a-f0-9]{64}$/);

    // 4. Create Phase 05.3 real piano transcription job linked to prepJobId
    const created = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({
        projectId,
        mediaAssetId: uploaded.assetId,
        preprocessingJobId: prepJobId,
        instrument: 'piano',
        modelId: 'basic-pitch-piano-v1',
        modelVersion: '1.0.0',
      })
      .expect(202);
    const jobId = created.body.jobId as string;
    expect(created.body.preprocessingJobId).toBe(prepJobId);

    // 5. Dispatch through unified BullMQ Outbox Relay
    await relay.start({
      queueName: `mis-phase053-e2e-${runId}`,
      pollIntervalMs: 100,
      reconcileIntervalMs: 60_000,
    });
    await relay.pollAndEnqueueOnce();

    // 6. Wait for real Basic Pitch ONNX inference to finish & commit to PostgreSQL
    let synced: Record<string, unknown> | null = null;
    for (let i = 0; i < 60; i += 1) {
      const res = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs/${jobId}/sync`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
        .set('x-csrf-token', csrf.token);
      if (res.status === 200 && res.body.status === TranscriptionJobStatus.COMPLETED) {
        synced = res.body as Record<string, unknown>;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    await relay.stop();

    expect(synced).not.toBeNull();
    expect(synced?.status).toBe('COMPLETED');

    const result = synced?.result as {
      provider_id: string;
      model_id: string;
      model_version: string;
      tracks: Array<{
        notes: Array<{
          note_id: string;
          midi_pitch: number;
          onset_ms: number;
          offset_ms: number;
          onset_seconds: number;
          offset_seconds: number;
          duration_seconds: number;
          velocity: number | null;
          confidence: number | null;
          source_segment_id: string | null;
        }>;
      }>;
      processing_metadata: {
        is_mock_output: boolean;
        device: string;
        preprocessing_profile_id: string | null;
        preprocessing_profile_version: string | null;
        source_audio_sha256: string | null;
        processed_audio_sha256: string | null;
        peak_ram_mb: number | null;
        real_time_factor: number | null;
      };
    };

    expect(result.provider_id).toBe('spotify_basic_pitch');
    expect(result.model_id).toBe('basic-pitch-piano-v1');
    expect(result.model_version).toBe('1.0.0');
    expect(result.processing_metadata.is_mock_output).toBe(false);
    expect(result.processing_metadata.device).toBe('cpu');
    expect(result.processing_metadata.preprocessing_profile_id).toBe('piano_transcription_v1');
    expect(result.processing_metadata.preprocessing_profile_version).toBe('1.0.0');
    expect(result.processing_metadata.source_audio_sha256).toBe(uploaded.originalSha256);
    expect(result.processing_metadata.processed_audio_sha256).toBe(prepDetail.processedSha256Hex);
    expect(result.processing_metadata.peak_ram_mb).toBeGreaterThan(0);
    expect(result.processing_metadata.real_time_factor).toBeGreaterThan(0);

    const notes = result.tracks[0]?.notes ?? [];
    const detectedPitches = new Set(notes.map((n) => n.midi_pitch));
    expect(detectedPitches.has(60)).toBe(true);
    expect(detectedPitches.has(64)).toBe(true);
    expect(detectedPitches.has(67)).toBe(true);
    expect(detectedPitches.has(72)).toBe(true);
    for (const n of notes) {
      expect(n.note_id).toMatch(/^n_/);
      expect(n.velocity).toBeNull();
      expect(n.confidence).toBeGreaterThanOrEqual(0);
      expect(n.confidence).toBeLessThanOrEqual(1);
      expect(n.onset_seconds).toBeLessThan(n.offset_seconds);
      expect(n.duration_seconds).toBeGreaterThan(0);
      expect(n.source_segment_id).toBe('seg_0000');
    }

    // Verify PostgreSQL job row & immutable output record
    const jobDetail = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/transcriptions/jobs/${jobId}`)
      .set('Cookie', cookieHeader({ mis_web_access: access }))
      .expect(200);
    expect(jobDetail.body.status).toBe('COMPLETED');
    expect(jobDetail.body.preprocessingJobId).toBe(prepJobId);
    expect(jobDetail.body.outputs).toHaveLength(1);
  }, 45_000);

  it('2. Corrupted Preprocessing Artifact, Model Version Mismatch, Model Unavailable & Insufficient RAM Guard', async () => {
    const { userId, access, wsId, projectId } = await createUserWorkspaceAndProject('faults');
    const csrf = await getCsrf();
    const transcriptionService = app.get(TranscriptionService);

    const pianoWav = synthesizePianoWavBuffer(
      [{ midiPitch: 60, onsetSec: 0.2, offsetSec: 0.9, velocity: 88 }],
      { durationSec: 1.4, sampleRate: 44100, channels: 1 },
    );
    const uploaded = await uploadPianoWavAsset({
      userId,
      wsId,
      content: pianoWav,
      filename: 'fault_piano.wav',
    });
    const { prepJobId, detail: prepDetail } = await runPreprocessingToCompleted({
      access,
      wsId,
      mediaAssetId: uploaded.assetId,
    });

    // A. Model version mismatch -> 409 MODEL_VERSION_MISMATCH (non-retryable)
    const verJob = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({
        projectId,
        mediaAssetId: uploaded.assetId,
        preprocessingJobId: prepJobId,
        modelId: 'basic-pitch-piano-v1',
        modelVersion: '9.9.9',
      })
      .expect(202);
    await expect(
      transcriptionService.dispatchJobToAiService(wsId, verJob.body.jobId as string, {
        correlationId: verJob.body.correlationId as string,
        requestId: `req-ver-${randomUUID().slice(0, 6)}`,
        outboxEventId: verJob.body.outboxEventId as string,
        modelId: 'basic-pitch-piano-v1',
        modelVersion: '9.9.9',
      }),
    ).rejects.toMatchObject({ status: 409 });

    // B. Model unavailable (worker with no piano models registered) -> 404 MODEL_NOT_FOUND
    const noModelClient = new HttpAiTranscriptionClient(
      loadAiIntegrationConfig({
        NODE_ENV: 'test',
        AI_SERVICE_BASE_URL: pyUrlNoModel,
        AI_INTERNAL_AUTH_SECRET: SHARED_HMAC_SECRET,
      }),
    );
    await expect(
      noModelClient.submitJob(
        {
          contract_version: INTERNAL_AI_CONTRACT_VERSION,
          job_id: `no-model-${randomUUID().slice(0, 8)}`,
          correlation_id: 'corr-nomodel',
          request_id: 'req-nomodel',
          instrument: 'piano',
          audio_source: {
            media_asset_id: uploaded.assetId,
            storage_bucket: mediaConfig.s3BucketMedia,
            storage_key: uploaded.storageKey,
            expected_sha256: uploaded.originalSha256,
            byte_size: pianoWav.byteLength,
            audio_format: 'wav',
            duration_ms: 1400,
            sample_rate_hz: 44100,
            channels: 1,
          },
        },
        { requestId: 'req-nomodel', correlationId: 'corr-nomodel' },
      ),
    ).rejects.toMatchObject({ errorCode: 'MODEL_NOT_FOUND' });

    // C. Insufficient RAM guard -> Python fails with INSUFFICIENT_RESOURCES (retryable=true) -> NestJS re-queues!
    const ramJob = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({
        projectId,
        mediaAssetId: uploaded.assetId,
        preprocessingJobId: prepJobId,
        modelId: 'basic-pitch-piano-v1',
        modelVersion: '1.0.0',
        maxAttempts: 3,
        options: { min_required_ram_mb: 999_999 },
      })
      .expect(202);
    await transcriptionService.dispatchJobToAiService(wsId, ramJob.body.jobId as string, {
      correlationId: ramJob.body.correlationId as string,
      requestId: `req-ram-${randomUUID().slice(0, 6)}`,
      outboxEventId: ramJob.body.outboxEventId as string,
      modelId: 'basic-pitch-piano-v1',
      modelVersion: '1.0.0',
      options: { min_required_ram_mb: 999_999 },
    });
    let ramSynced: Record<string, unknown> | null = null;
    for (let i = 0; i < 40; i += 1) {
      const s = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs/${ramJob.body.jobId as string}/sync`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
        .set('x-csrf-token', csrf.token)
        .expect(200);
      if (s.body.requeued === true) {
        ramSynced = s.body as Record<string, unknown>;
        break;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    expect(ramSynced).not.toBeNull();
    expect(ramSynced?.status).toBe('QUEUED');
    expect((ramSynced?.error as Record<string, unknown>)?.error_code).toBe(
      'INSUFFICIENT_RESOURCES',
    );
    expect((ramSynced?.error as Record<string, unknown>)?.retryable).toBe(true);

    // D. Tamper with derived preprocessing artifact in RustFS -> SHA-256 mismatch rejected terminally!
    const corruptedBytes = Buffer.from('TAMPERED_DERIVED_AUDIO_BYTES');
    const overwriteUrl = await s3Adapter.createPresignedPutUrl({
      bucket: mediaConfig.s3BucketMedia,
      key: prepDetail.processedStorageKey as string,
      contentLength: corruptedBytes.byteLength,
      expiresInSeconds: 300,
    });
    const tamperRes = await fetch(overwriteUrl, {
      method: 'PUT',
      headers: { 'Content-Length': String(corruptedBytes.byteLength) },
      body: new Uint8Array(corruptedBytes),
    });
    expect(tamperRes.ok).toBe(true);

    const corruptJob = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({
        projectId,
        mediaAssetId: uploaded.assetId,
        preprocessingJobId: prepJobId,
        modelId: 'basic-pitch-piano-v1',
        modelVersion: '1.0.0',
      })
      .expect(202);
    await transcriptionService.dispatchJobToAiService(wsId, corruptJob.body.jobId as string, {
      correlationId: corruptJob.body.correlationId as string,
      requestId: `req-corrupt-${randomUUID().slice(0, 6)}`,
      outboxEventId: corruptJob.body.outboxEventId as string,
      modelId: 'basic-pitch-piano-v1',
      modelVersion: '1.0.0',
    });
    const corruptTerminal = await waitUntilTranscriptionTerminal(
      access,
      wsId,
      corruptJob.body.jobId as string,
    );
    expect(corruptTerminal.status).toBe('FAILED');
    expect(corruptTerminal.error?.error_code).toBe('INVALID_AUDIO_INPUT');
    expect(corruptTerminal.error?.retryable).toBe(false);
  }, 45_000);

  it('3. Worker Crash (SIGKILL) Mid-Inference, Retry Recovery, 2-Worker Duplicate Dispatch & Stale Fencing Rejection', async () => {
    const { userId, access, wsId, projectId } = await createUserWorkspaceAndProject('crash');
    const csrf = await getCsrf();
    const transcriptionService = app.get(TranscriptionService);

    const pianoWav = synthesizePianoWavBuffer(
      [
        { midiPitch: 60, onsetSec: 0.2, offsetSec: 0.9, velocity: 88 },
        { midiPitch: 67, onsetSec: 0.2, offsetSec: 0.9, velocity: 86 },
      ],
      { durationSec: 1.5, sampleRate: 44100, channels: 1 },
    );
    const uploaded = await uploadPianoWavAsset({
      userId,
      wsId,
      content: pianoWav,
      filename: 'crash_recovery_piano.wav',
    });
    const { prepJobId } = await runPreprocessingToCompleted({
      access,
      wsId,
      mediaAssetId: uploaded.assetId,
    });

    // 1. Create real piano job with controlled test delay so we can SIGKILL pyProc1 mid-inference
    const crashJob = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: access }))
      .set('x-csrf-token', csrf.token)
      .send({
        projectId,
        mediaAssetId: uploaded.assetId,
        preprocessingJobId: prepJobId,
        modelId: 'basic-pitch-piano-v1',
        modelVersion: '1.0.0',
        maxAttempts: 3,
        options: { simulate_delay_ms: 2500 },
      })
      .expect(202);
    const crashJobId = crashJob.body.jobId as string;

    const firstDispatch = await transcriptionService.dispatchJobToAiService(wsId, crashJobId, {
      correlationId: crashJob.body.correlationId as string,
      requestId: `req-crash1-${randomUUID().slice(0, 6)}`,
      outboxEventId: crashJob.body.outboxEventId as string,
      modelId: 'basic-pitch-piano-v1',
      modelVersion: '1.0.0',
      options: { simulate_delay_ms: 2500 },
    });
    expect(firstDispatch.fencingGeneration).toBe(1);

    // 2. Hard-kill pyProc1 mid-inference!
    pyProc1?.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 250));

    // Restart pyProc1 so recovery can run against live instances
    pyProc1 = spawnRealPianoPythonInstance({
      pythonBin,
      aiServiceDir,
      artifactsDir,
      port: pyPort1,
      workerId: `piano-py-1-restarted-${runId}`,
      tmpDir: isolatedTmpDir,
      enableBasicPitch: true,
      leaseSeconds: 2,
    });
    await waitForHealth(pyUrl1);

    // Wait for 2s PostgreSQL + Redis lease to expire
    await new Promise((r) => setTimeout(r, 2300));

    // 3. Reconciler detects abandoned job, preserves modelId + preprocessingJobId, re-enqueues!
    const recSummary = await transcriptionService.reconcileAbandonedJobsForWorkspace(wsId);
    expect(recSummary.recovered).toBeGreaterThanOrEqual(1);

    // 4. Re-dispatch with fencing_generation=2 AND simultaneously race pyProc2 with same generation!
    const retryDispatch = await transcriptionService.dispatchJobToAiService(wsId, crashJobId, {
      correlationId: crashJob.body.correlationId as string,
      requestId: `req-crash2-${randomUUID().slice(0, 6)}`,
      modelId: 'basic-pitch-piano-v1',
      modelVersion: '1.0.0',
      options: { simulate_delay_ms: 400 },
    });
    expect(retryDispatch.fencingGeneration).toBe(2);

    // Concurrent duplicate dispatch to pyProc2 while pyProc1 holds gen=2 Redis lease -> idempotent_replay!
    const client2 = new HttpAiTranscriptionClient(
      loadAiIntegrationConfig({
        NODE_ENV: 'test',
        AI_SERVICE_BASE_URL: pyUrl2,
        AI_INTERNAL_AUTH_SECRET: SHARED_HMAC_SECRET,
      }),
    );
    const dupRes = await client2.submitJob(
      {
        contract_version: INTERNAL_AI_CONTRACT_VERSION,
        job_id: crashJobId,
        correlation_id: crashJob.body.correlationId as string,
        request_id: `req-dup-${randomUUID().slice(0, 6)}`,
        model_id: 'basic-pitch-piano-v1',
        model_version: '1.0.0',
        instrument: 'piano',
        fencing_generation: 2,
        audio_source: {
          media_asset_id: uploaded.assetId,
          storage_bucket: mediaConfig.s3BucketMedia,
          storage_key: uploaded.storageKey,
          expected_sha256: uploaded.originalSha256,
          byte_size: pianoWav.byteLength,
          audio_format: 'wav',
          duration_ms: 1500,
          sample_rate_hz: 44100,
          channels: 1,
        },
      },
      { requestId: `req-dup-${randomUUID().slice(0, 6)}`, correlationId: crashJob.body.correlationId as string },
    );
    expect(dupRes.idempotent_replay).toBe(true);

    // 5. Stale Worker 1 (fencing_generation=1) attempts commit BEFORE gen=2 finishes -> REJECTED!
    const nowIso = new Date().toISOString();
    const stalePayload: AiJobStatusResponse = {
      contract_version: INTERNAL_AI_CONTRACT_VERSION,
      job_id: crashJobId,
      correlation_id: crashJob.body.correlationId as string,
      status: 'SUCCEEDED',
      provider_id: 'spotify_basic_pitch',
      model_id: 'basic-pitch-piano-v1',
      model_version: '1.0.0',
      fencing_generation: 1,
      accepted_at: nowIso,
      started_at: nowIso,
      completed_at: nowIso,
      result: {
        result_schema_version: '1.0.0',
        time_unit: 'milliseconds',
        job_id: crashJobId,
        correlation_id: crashJob.body.correlationId as string,
        provider_id: 'spotify_basic_pitch',
        model_id: 'basic-pitch-piano-v1',
        model_version: '1.0.0',
        audio_duration_ms: 1500,
        sample_rate_hz: 22050,
        channels: 1,
        instrument: 'piano',
        tracks: [
          {
            track_index: 0,
            name: 'Stale Piano',
            instrument: 'piano',
            notes: [
              {
                note_id: 'stale_1',
                onset_ms: 100,
                offset_ms: 400,
                midi_pitch: 21,
                velocity: null,
                confidence: 0.5,
                hand: null,
                staff: null,
              },
            ],
            pedal_events: [],
          },
        ],
        processing_metadata: {
          inference_duration_ms: 10,
          queue_wait_ms: 0,
          device: 'cpu',
          audio_sha256: 'd'.repeat(64),
          is_mock_output: false,
        },
        warnings: [],
      },
      error: null,
    };

    const staleBefore = await transcriptionService.reconcileAiStatus(wsId, crashJobId, stalePayload);
    expect(staleBefore.staleFencingRejected).toBe(true);
    expect(staleBefore.alreadyCommitted).toBe(false);

    // 6. Real gen=2 execution completes cleanly with real piano notes
    const terminal = await waitUntilTranscriptionTerminal(access, wsId, crashJobId);
    expect(terminal.status).toBe('COMPLETED');
    expect(terminal.fencingGeneration).toBe(2);

    // 7. Stale Worker 1 attempts commit AFTER gen=2 committed -> REJECTED; 1 immutable output!
    const staleAfter = await transcriptionService.reconcileAiStatus(wsId, crashJobId, stalePayload);
    expect(staleAfter.staleFencingRejected).toBe(true);
    expect(staleAfter.alreadyCommitted).toBe(true);

    const detail = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/transcriptions/jobs/${crashJobId}`)
      .set('Cookie', cookieHeader({ mis_web_access: access }))
      .expect(200);
    expect(detail.body.status).toBe('COMPLETED');
    expect(detail.body.outputs).toHaveLength(1);
  }, 45_000);

  it('4. Multi-Tenant Workspace Isolation Across Preprocessing & Real Piano Transcription (RLS)', async () => {
    const wsA = await createUserWorkspaceAndProject('isoA');
    const wsB = await createUserWorkspaceAndProject('isoB');
    const csrf = await getCsrf();

    const pianoWav = synthesizePianoWavBuffer(
      [{ midiPitch: 64, onsetSec: 0.2, offsetSec: 0.8, velocity: 85 }],
      { durationSec: 1.2, sampleRate: 44100, channels: 1 },
    );
    const assetA = await uploadPianoWavAsset({
      userId: wsA.userId,
      wsId: wsA.wsId,
      content: pianoWav,
      filename: 'wsA_secret_piano.wav',
    });
    const { prepJobId: prepJobA } = await runPreprocessingToCompleted({
      access: wsA.access,
      wsId: wsA.wsId,
      mediaAssetId: assetA.assetId,
    });

    const jobA = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsA.wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: wsA.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        projectId: wsA.projectId,
        mediaAssetId: assetA.assetId,
        preprocessingJobId: prepJobA,
        modelId: 'basic-pitch-piano-v1',
      })
      .expect(202);
    const jobAId = jobA.body.jobId as string;

    // Workspace B cannot read Workspace A's transcription job (403 non-member on wsA, 404 on wsB)
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsA.wsId}/transcriptions/jobs/${jobAId}`)
      .set('Cookie', cookieHeader({ mis_web_access: wsB.access }))
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsB.wsId}/transcriptions/jobs/${jobAId}`)
      .set('Cookie', cookieHeader({ mis_web_access: wsB.access }))
      .expect(404);

    // Workspace B cannot create a transcription job referencing Workspace A's asset or prepJob!
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsB.wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: wsB.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        projectId: wsB.projectId,
        mediaAssetId: assetA.assetId,
        preprocessingJobId: prepJobA,
      })
      .expect(404);
  }, 30_000);
});
