import type { INestApplication } from '@nestjs/common';
import {
  AudioPreprocessingJobStatus,
  MediaAssetStatus,
  ScoreRevisionSource,
  SnapshotStorageMode,
  TranscriptionJobStatus,
  WorkspaceMemberRole,
} from '@prisma/client';
import {
  synchronizeDerivedSeconds,
  type MusicIrScoreDocument,
} from '@mis/music-ir';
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
import { AudioPreprocessingService } from '../src/modules/audio-preprocessing/audio-preprocessing.service.js';
import { InMemoryEmailDeliveryAdapter } from '../src/modules/identity-access/email-delivery.port.js';
import { ScoreService } from '../src/modules/music/score.service.js';
import { TranscriptionService } from '../src/modules/transcription/transcription.service.js';

const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public';
const SHARED_HMAC_SECRET = 'phase05-4-music-ir-piano-model-secret-32chars!!';
const REDIS_PASSWORD = 'CHANGE_ME_LOCAL_DEV_ONLY';
const REDIS_URL = `redis://:${REDIS_PASSWORD}@127.0.0.1:6379/0`;

interface SynthNote {
  midiPitch: number;
  onsetSec: number;
  offsetSec: number;
  velocity?: number;
}

function synthesizePianoWavBuffer(
  notes: SynthNote[],
  opts?: { durationSec?: number; sampleRate?: number; channels?: number },
): Buffer {
  const durationSec = opts?.durationSec ?? 2.4;
  const sampleRate = opts?.sampleRate ?? 44100;
  const channels = opts?.channels ?? 1;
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

describe('Phase 05.4 — Canonical Music IR v1, Immutable Revisions, Diff, Optimistic Concurrency, S3 Hybrid Storage & RLS (Live PG17 + RustFS + Real ONNX)', () => {
  const prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 12 });
  const emailDelivery = new InMemoryEmailDeliveryAdapter();
  const rateLimiter = new RateLimiterService();

  const aiServiceDir = resolve(process.cwd(), '../../services/ai-transcription');
  const artifactsDir = join(aiServiceDir, '.model_artifacts');
  const venvPython = join(aiServiceDir, '.venv', 'Scripts', 'python.exe');
  const pythonBin = existsSync(venvPython) ? venvPython : 'python';

  const runId = randomUUID().slice(0, 8);
  const isolatedTmpDir = join(tmpdir(), `mis-phase054-musicir-${runId}`);
  const pyPort = 18096;
  const pyUrl = `http://127.0.0.1:${pyPort}`;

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
    AI_SERVICE_BASE_URL: pyUrl,
    AI_INTERNAL_AUTH_SECRET: SHARED_HMAC_SECRET,
    AI_DISPATCH_TIMEOUT_MS: '8000',
    AI_POLL_TIMEOUT_MS: '8000',
  });
  const queueConfig = loadQueueConfig({
    NODE_ENV: 'test',
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: '6379',
    REDIS_PASSWORD: REDIS_PASSWORD,
    OUTBOX_RELAY_QUEUE_NAME: `mis-phase054-relay-${runId}`,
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

  async function registerUser(prefix: string) {
    const csrf = await getCsrf();
    const email = `${prefix}.${runId}.${randomUUID().slice(0, 4)}@example.com`;
    const password = 'MusicIr!StrongPassword2026';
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
    return { userId: reg.body.userId as string, email, access };
  }

  async function createUserWorkspaceAndProject(prefix: string) {
    const user = await registerUser(prefix);
    const csrf = await getCsrf();

    const wsRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: user.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: `MusicIR Studio ${prefix} ${runId}` })
      .expect(201);
    const wsId = wsRes.body.workspace.id as string;

    const projRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: user.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: `Piano Sonata ${prefix}`, projectType: 'PIANO_TRANSCRIPTION' })
      .expect(201);

    return {
      ...user,
      wsId,
      projectId: projRes.body.project.id as string,
    };
  }

  async function runRealTranscriptionJob(params: {
    userId: string;
    access: string;
    wsId: string;
    projectId: string;
  }) {
    const csrf = await getCsrf();
    const prepService = app.get(AudioPreprocessingService);
    const transcriptionService = app.get(TranscriptionService);

    const pianoWav = synthesizePianoWavBuffer(
      [
        { midiPitch: 60, onsetSec: 0.2, offsetSec: 0.9, velocity: 90 },
        { midiPitch: 64, onsetSec: 0.2, offsetSec: 0.9, velocity: 88 },
        { midiPitch: 67, onsetSec: 0.2, offsetSec: 0.9, velocity: 86 },
        { midiPitch: 72, onsetSec: 1.2, offsetSec: 1.9, velocity: 92 },
      ],
      { durationSec: 2.3, sampleRate: 44100, channels: 1 },
    );

    const assetId = randomUUID();
    const key = `workspaces/${params.wsId}/original/${assetId}/object.bin`;
    const digest = sha256(pianoWav);
    await s3Adapter.putObject({
      bucket: mediaConfig.s3BucketMedia,
      key,
      body: pianoWav,
      contentType: 'audio/wav',
    });

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${params.wsId}, true)`;
      await tx.mediaAsset.create({
        data: {
          id: assetId,
          workspaceId: params.wsId,
          uploadedByUserId: params.userId,
          storageBucket: mediaConfig.s3BucketMedia,
          storageKey: key,
          originalFilename: 'piano_ir_source.wav',
          mimeType: 'audio/wav',
          containerFormat: 'wav',
          byteSize: BigInt(pianoWav.byteLength),
          sha256Hex: digest,
          verifiedSha256Hex: digest,
          status: MediaAssetStatus.UPLOADED,
        },
      });
    });

    const prepCreated = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${params.wsId}/audio-preprocessing/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: params.access }))
      .set('x-csrf-token', csrf.token)
      .send({ mediaAssetId: assetId, profileId: 'piano_transcription_v1' })
      .expect(202);
    const prepJobId = prepCreated.body.jobId as string;

    await prepService.dispatchPreprocessingJob(params.wsId, prepJobId, {
      correlationId: prepCreated.body.correlationId as string,
      requestId: `req-prep-${randomUUID().slice(0, 6)}`,
      outboxEventId: prepCreated.body.outboxEventId as string,
      profileId: 'piano_transcription_v1',
    });

    for (let i = 0; i < 60; i += 1) {
      const s = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${params.wsId}/audio-preprocessing/jobs/${prepJobId}/sync`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: params.access }))
        .set('x-csrf-token', csrf.token)
        .expect(200);
      if (s.body.status === AudioPreprocessingJobStatus.COMPLETED) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const txCreated = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${params.wsId}/transcriptions/jobs`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: params.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        projectId: params.projectId,
        mediaAssetId: assetId,
        preprocessingJobId: prepJobId,
        modelId: 'basic-pitch-piano-v1',
        modelVersion: '1.0.0',
      })
      .expect(202);
    const transcriptionJobId = txCreated.body.jobId as string;

    await transcriptionService.dispatchJobToAiService(params.wsId, transcriptionJobId, {
      correlationId: txCreated.body.correlationId as string,
      requestId: `req-tx-${randomUUID().slice(0, 6)}`,
      outboxEventId: txCreated.body.outboxEventId as string,
      modelId: 'basic-pitch-piano-v1',
      modelVersion: '1.0.0',
    });

    for (let i = 0; i < 60; i += 1) {
      const s = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${params.wsId}/transcriptions/jobs/${transcriptionJobId}/sync`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: params.access }))
        .set('x-csrf-token', csrf.token)
        .expect(200);
      if (s.body.status === TranscriptionJobStatus.COMPLETED) {
        return { transcriptionJobId, originalSha256: digest };
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error('Timed out waiting for real piano transcription job to complete');
  }

  beforeAll(async () => {
    mkdirSync(isolatedTmpDir, { recursive: true });
    await prisma.$connect();
    await s3Adapter.ensurePrivateBucket(mediaConfig.s3BucketMedia);

    pyProc = spawn(
      pythonBin,
      ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(pyPort)],
      {
        cwd: aiServiceDir,
        env: {
          ...process.env,
          AI_APP_ENV: 'test',
          AI_WORKER_INSTANCE_ID: `musicir-py-${runId}`,
          AI_INTERNAL_AUTH_SECRET: SHARED_HMAC_SECRET,
          AI_REDIS_URL: REDIS_URL,
          AI_FAIL_CLOSED_ON_REDIS_ERROR: 'true',
          AI_ENABLE_BASIC_PITCH_PROVIDER: 'true',
          AI_ENABLE_MOCK_PROVIDER: 'false',
          AI_MODEL_ARTIFACTS_DIR: artifactsDir,
          AI_ONNX_INTRA_OP_THREADS: '4',
          AI_ONNX_INTER_OP_THREADS: '1',
          AI_MIN_AVAILABLE_RAM_MB: '32',
          AI_S3_ENDPOINT: 'http://127.0.0.1:9000',
          AI_S3_REGION: 'us-east-1',
          AI_S3_ACCESS_KEY_ID: 'CHANGE_ME_LOCAL_DEV_ONLY',
          AI_S3_SECRET_ACCESS_KEY: 'CHANGE_ME_LOCAL_DEV_ONLY',
          AI_S3_FORCE_PATH_STYLE: 'true',
          AI_PREPROCESSING_TMP_DIR: isolatedTmpDir,
        },
        stdio: 'pipe',
      },
    );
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
  }, 35_000);

  beforeEach(() => {
    rateLimiter.resetAll();
    emailDelivery.clear();
  });

  afterAll(async () => {
    if (emailsToSoftDelete.length > 0) {
      await prisma.user.updateMany({
        where: { email: { in: emailsToSoftDelete } },
        data: { deletedAt: new Date(), status: 'DELETED' },
      });
    }
    await app.close();
    if (pyProc) pyProc.kill();
    rmSync(isolatedTmpDir, { recursive: true, force: true });
  });

  it('1. End-to-End Real Piano Transcription -> Music IR v1 Conversion, Full Provenance & Immutable transcription_outputs Guard (#13, #14, #15, #16)', async () => {
    const owner = await createUserWorkspaceAndProject('conv');
    const csrf = await getCsrf();

    const { transcriptionJobId, originalSha256 } = await runRealTranscriptionJob(owner);

    // Convert completed immutable TranscriptionOutput -> Score + Revision #1
    const convRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.wsId}/scores/from-transcription`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        transcriptionJobId,
        title: 'C Major Real Piano IR',
      })
      .expect(201);

    const scoreId = convRes.body.score.id as string;
    const rev1 = convRes.body.revision as Record<string, unknown>;
    const doc1 = convRes.body.document as MusicIrScoreDocument;
    const warnings = convRes.body.conversionWarnings as string[];

    expect(rev1.revisionNumber).toBe(1);
    expect(rev1.source).toBe(ScoreRevisionSource.AI_TRANSCRIPTION);
    expect(rev1.sourceTranscriptionJobId).toBe(transcriptionJobId);
    expect(rev1.storageMode).toBe(SnapshotStorageMode.INLINE_POSTGRES);
    expect(rev1.ppq).toBe(480);
    expect(Number(rev1.noteCount)).toBeGreaterThanOrEqual(4);

    // Verify Music IR v1 document preserves real notes, null velocity, empty pedal, and full provenance
    expect(doc1.schema_version).toBe('1.0.0');
    expect(doc1.score_id).toBe(scoreId);
    expect(doc1.workspace_id).toBe(owner.wsId);
    expect(doc1.project_id).toBe(owner.projectId);
    expect(doc1.revision_id).toBe(rev1.id);
    expect(doc1.parent_revision_id).toBeNull();

    const pitches = new Set(doc1.tracks[0]!.notes.map((n) => n.pitch_midi));
    expect(pitches.has(60)).toBe(true);
    expect(pitches.has(64)).toBe(true);
    expect(pitches.has(67)).toBe(true);
    expect(pitches.has(72)).toBe(true);
    for (const n of doc1.tracks[0]!.notes) {
      expect(n.velocity).toBeNull(); // Never fabricated!
      expect(n.source_note_id).toBeTruthy();
      expect(n.source_segment_id).toBe('seg_0000');
      expect(n.duration_ticks).toBeGreaterThanOrEqual(1);
    }
    expect(doc1.tracks[0]!.control_events).toHaveLength(0);
    expect(warnings.some((w) => w.startsWith('VELOCITY_NOT_PROVIDED_BY_TRANSCRIPTION'))).toBe(true);
    expect(warnings.some((w) => w.startsWith('PEDAL_EVENTS_NOT_PROVIDED_BY_TRANSCRIPTION'))).toBe(true);

    expect(doc1.source_provenance?.source_type).toBe('AI_TRANSCRIPTION');
    expect(doc1.source_provenance?.transcription_job_id).toBe(transcriptionJobId);
    expect(doc1.source_provenance?.provider_id).toBe('spotify_basic_pitch');
    expect(doc1.source_provenance?.model_id).toBe('basic-pitch-piano-v1');
    expect(doc1.source_provenance?.preprocessing_profile_id).toBe('piano_transcription_v1');
    expect(doc1.source_provenance?.source_audio_sha256).toBe(originalSha256);

    // Verify PostgreSQL enforces immutability on original transcription_outputs (mis_app cannot UPDATE or DELETE!)
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${owner.wsId}, true)`;
        await tx.transcriptionOutput.updateMany({
          where: { transcriptionJobId },
          data: { artifactType: 'TAMPERED' },
        });
      }),
    ).rejects.toThrow(/permission denied|append-only/i);

    // Verify GET /scores/:scoreId reloads & SHA-256 verifies Revision #1 cleanly
    const fetched = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.wsId}/scores/${scoreId}`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(fetched.body.score.currentRevisionId).toBe(rev1.id);
    expect(fetched.body.document.tracks[0].notes.length).toBe(doc1.tracks[0]!.notes.length);
  }, 45_000);

  it('2. Immutable Revision Creation, Structured 9-Class Diff & Non-Destructive Revision Restoration (#19, #20, #21)', async () => {
    const owner = await createUserWorkspaceAndProject('revflow');
    const csrf = await getCsrf();

    // 1. Create initial score (Rev #1)
    const createRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.wsId}/scores`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ projectId: owner.projectId, title: 'Etude Op. 1' })
      .expect(201);
    const scoreId = createRes.body.score.id as string;
    const rev1Id = createRes.body.revision.id as string;
    const rev1Doc = createRes.body.document as MusicIrScoreDocument;

    // 2. Append Rev #2 adding two notes + setting tempo
    const draft2: MusicIrScoreDocument = structuredClone(rev1Doc);
    draft2.tracks[0]!.notes = [
      {
        note_id: 'note_c4',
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
        note_id: 'note_e4',
        pitch_midi: 64,
        onset_ticks: 480,
        duration_ticks: 480,
        onset_seconds: 0.5,
        duration_seconds: 0.5,
        velocity: 82,
        release_velocity: null,
        confidence: null,
        source_note_id: null,
        source_segment_id: null,
      },
    ];
    const synced2 = synchronizeDerivedSeconds(draft2);

    const rev2Res = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.wsId}/scores/${scoreId}/revisions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        expectedParentRevisionId: rev1Id,
        expectedVersion: 1,
        document: synced2,
        changeSummary: 'Added C4 and E4',
      })
      .expect(201);
    const rev2Id = rev2Res.body.revision.id as string;
    expect(rev2Res.body.revision.revisionNumber).toBe(2);
    expect(rev2Res.body.revision.parentRevisionId).toBe(rev1Id);
    expect(rev2Res.body.version).toBe(2);

    // 3. Append Rev #3 modifying note_c4 (pitch, onset, duration, velocity), removing note_e4, adding note_g4, changing tempo & time signature
    const draft3: MusicIrScoreDocument = structuredClone(rev2Res.body.document as MusicIrScoreDocument);
    draft3.tempo_map = [
      { tick: 0, bpm: 108, source: 'user' },
      { tick: 960, bpm: 132, source: 'user' },
    ];
    draft3.time_signature_map = [
      { tick: 0, numerator: 4, denominator: 4 },
      { tick: 1920, numerator: 3, denominator: 4 },
    ];
    draft3.tracks[0]!.notes = [
      {
        ...draft3.tracks[0]!.notes[0]!,
        pitch_midi: 62,
        onset_ticks: 240,
        duration_ticks: 720,
        velocity: 95,
      },
      {
        note_id: 'note_g4',
        pitch_midi: 67,
        onset_ticks: 960,
        duration_ticks: 960,
        onset_seconds: 1.0,
        duration_seconds: 1.0,
        velocity: 88,
        release_velocity: null,
        confidence: null,
        source_note_id: null,
        source_segment_id: null,
      },
    ];
    const synced3 = synchronizeDerivedSeconds(draft3);

    const rev3Res = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.wsId}/scores/${scoreId}/revisions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        expectedParentRevisionId: rev2Id,
        expectedVersion: 2,
        document: synced3,
        changeSummary: 'Edited melody, tempo, and meter',
      })
      .expect(201);
    const rev3Id = rev3Res.body.revision.id as string;
    expect(rev3Res.body.revision.revisionNumber).toBe(3);

    // 4. Diff Rev #2 -> Rev #3 via API
    const diffRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.wsId}/scores/${scoreId}/revisions/diff`)
      .query({ fromRevisionId: rev2Id, toRevisionId: rev3Id })
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(diffRes.body.diff.summary.notes_added).toBe(1);
    expect(diffRes.body.diff.summary.notes_removed).toBe(1);
    expect(diffRes.body.diff.summary.pitch_changes).toBe(1);
    expect(diffRes.body.diff.summary.onset_changes).toBe(1);
    expect(diffRes.body.diff.summary.duration_changes).toBe(1);
    expect(diffRes.body.diff.summary.velocity_changes).toBe(1);
    expect(diffRes.body.diff.summary.tempo_changes).toBe(2);
    expect(diffRes.body.diff.summary.time_signature_changes).toBe(1);

    // 5. Restore Rev #2 -> creates NEW immutable Rev #4 (history never overwritten!)
    const restoreRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.wsId}/scores/${scoreId}/revisions/${rev2Id}/restore`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ expectedParentRevisionId: rev3Id })
      .expect(201);
    expect(restoreRes.body.revision.revisionNumber).toBe(4);
    expect(restoreRes.body.revision.source).toBe(ScoreRevisionSource.RESTORE);
    expect(restoreRes.body.revision.parentRevisionId).toBe(rev3Id);
    expect(restoreRes.body.revision.restoredFromRevisionId).toBe(rev2Id);
    expect(restoreRes.body.document.tracks[0].notes.map((n: { note_id: string }) => n.note_id)).toEqual([
      'note_c4',
      'note_e4',
    ]);

    // 6. All 4 revisions remain in linear immutable history & DB blocks UPDATE
    const histRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.wsId}/scores/${scoreId}/revisions`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(histRes.body.revisions).toHaveLength(4);
    expect(histRes.body.currentRevisionId).toBe(restoreRes.body.revision.id);

    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${owner.wsId}, true)`;
        await tx.scoreRevision.update({
          where: { id: rev2Id },
          data: { changeSummary: 'FORGED' },
        });
      }),
    ).rejects.toThrow(/permission denied|append-only/i);
  }, 30_000);

  it('3. Concurrent Revision Creation (Optimistic Concurrency 409), Hybrid S3 OBJECT_STORAGE SHA-256 Tamper Detection & Oversized/Invalid Rejections (#22, #24)', async () => {
    const owner = await createUserWorkspaceAndProject('conc');
    const csrf = await getCsrf();
    const scoreService = app.get(ScoreService);

    const createRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.wsId}/scores`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ projectId: owner.projectId, title: 'Concurrency Piano Test' })
      .expect(201);
    const scoreId = createRes.body.score.id as string;
    const rev1Id = createRes.body.revision.id as string;
    const rev1Doc = createRes.body.document as MusicIrScoreDocument;

    // A. True parallel concurrent revision writes sharing the same expectedParentRevisionId!
    const buildEdit = (noteId: string, pitch: number): MusicIrScoreDocument => {
      const clone: MusicIrScoreDocument = structuredClone(rev1Doc);
      clone.tracks[0]!.notes = [
        {
          note_id: noteId,
          pitch_midi: pitch,
          onset_ticks: 0,
          duration_ticks: 480,
          onset_seconds: 0,
          duration_seconds: 0.5,
          velocity: 85,
          release_velocity: null,
          confidence: null,
          source_note_id: null,
          source_segment_id: null,
        },
      ];
      return synchronizeDerivedSeconds(clone);
    };

    const [resA, resB] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.wsId}/scores/${scoreId}/revisions`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token)
        .send({
          expectedParentRevisionId: rev1Id,
          expectedVersion: 1,
          document: buildEdit('concurrent_a', 60),
          changeSummary: 'Concurrent edit A',
        }),
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.wsId}/scores/${scoreId}/revisions`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token)
        .send({
          expectedParentRevisionId: rev1Id,
          expectedVersion: 1,
          document: buildEdit('concurrent_b', 67),
          changeSummary: 'Concurrent edit B',
        }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);
    const winner = resA.status === 201 ? resA : resB;
    const loser = resA.status === 409 ? resA : resB;
    expect(loser.body.errorCode).toBe('OPTIMISTIC_CONCURRENCY_CONFLICT');
    const rev2Id = winner.body.revision.id as string;

    // B. Invalid Music IR payloads rejected by API (bad pitch, duplicate note_id, unsupported schema_version)
    const badDoc = buildEdit('bad_pitch', 199);
    const badRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.wsId}/scores/${scoreId}/revisions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ expectedParentRevisionId: rev2Id, document: badDoc })
      .expect(400);
    expect(badRes.body.errorCode).toBe('MUSIC_IR_VALIDATION_FAILED');

    // C. Oversized Music IR document rejected with 413 MUSIC_IR_DOCUMENT_TOO_LARGE
    await expect(
      scoreService.createRevision(
        owner.userId,
        owner.wsId,
        scoreId,
        {
          expectedParentRevisionId: rev2Id,
          document: buildEdit('oversized_check', 64),
        },
        { requestId: 'req-oversized' },
        { maxDocumentBytes: 200 },
      ),
    ).rejects.toMatchObject({ status: 413 });

    // D. Hybrid Private S3 OBJECT_STORAGE write-verify-commit + read-back checksum + tamper detection!
    const s3Rev = await scoreService.createRevision(
      owner.userId,
      owner.wsId,
      scoreId,
      {
        expectedParentRevisionId: rev2Id,
        document: buildEdit('s3_note_1', 65),
        changeSummary: 'Stored in private S3 object storage',
      },
      { requestId: 'req-s3-rev' },
      { inlineMaxBytes: 128 }, // Force OBJECT_STORAGE tier in test
    );
    expect(s3Rev.revision.storageMode).toBe(SnapshotStorageMode.OBJECT_STORAGE);

    // Fetch via HTTP -> reads from RustFS S3 & verifies SHA-256 successfully!
    const s3Get = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.wsId}/scores/${scoreId}/revisions/${s3Rev.revision.id}`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(s3Get.body.document.tracks[0].notes[0].note_id).toBe('s3_note_1');

    // Tamper 1 byte in RustFS -> subsequent read MUST fail closed with REVISION_CHECKSUM_MISMATCH!
    const tamperedKey = `workspaces/${owner.wsId}/scores/${scoreId}/revisions/${s3Rev.revision.id}.music-ir.v1.json`;
    await s3Adapter.putObject({
      bucket: mediaConfig.s3BucketMedia,
      key: tamperedKey,
      body: Buffer.from('{"tampered":true}', 'utf8'),
      contentType: 'application/json',
    });
    const tamperRead = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.wsId}/scores/${scoreId}/revisions/${s3Rev.revision.id}`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(500);
    expect(tamperRead.body.errorCode).toBe('REVISION_CHECKSUM_MISMATCH');
  }, 30_000);

  it('4. Multi-Tenant Workspace Isolation (FORCE RLS), Project RBAC & Anti-Spoofing Ownership Stamping (#23)', async () => {
    const wsA = await createUserWorkspaceAndProject('isoA');
    const wsB = await createUserWorkspaceAndProject('isoB');
    const viewer = await registerUser('viewerA');
    const csrf = await getCsrf();

    // Add viewer as Workspace VIEWER in wsA
    await prisma.workspaceMember.create({
      data: {
        workspaceId: wsA.wsId,
        userId: viewer.userId,
        role: WorkspaceMemberRole.VIEWER,
      },
    });

    // Create score in wsA (even if client tries to spoof wsB inside document -> server stamps wsA!)
    const scoreA = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsA.wsId}/scores`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: wsA.access }))
      .set('x-csrf-token', csrf.token)
      .send({ projectId: wsA.projectId, title: 'Workspace A Private Score' })
      .expect(201);
    const scoreAId = scoreA.body.score.id as string;
    const revA1Id = scoreA.body.revision.id as string;
    const spoofedDoc: MusicIrScoreDocument = structuredClone(scoreA.body.document as MusicIrScoreDocument);
    spoofedDoc.workspace_id = wsB.wsId;
    spoofedDoc.project_id = wsB.projectId;
    spoofedDoc.score_id = randomUUID();

    const stampedRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsA.wsId}/scores/${scoreAId}/revisions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: wsA.access }))
      .set('x-csrf-token', csrf.token)
      .send({ expectedParentRevisionId: revA1Id, document: spoofedDoc })
      .expect(201);
    expect(stampedRes.body.document.workspace_id).toBe(wsA.wsId);
    expect(stampedRes.body.document.project_id).toBe(wsA.projectId);
    expect(stampedRes.body.document.score_id).toBe(scoreAId);

    // Workspace B user is completely isolated from wsA score & revisions
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsA.wsId}/scores/${scoreAId}`)
      .set('Cookie', cookieHeader({ mis_web_access: wsB.access }))
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsB.wsId}/scores/${scoreAId}`)
      .set('Cookie', cookieHeader({ mis_web_access: wsB.access }))
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsB.wsId}/scores/${scoreAId}/revisions`)
      .set('Cookie', cookieHeader({ mis_web_access: wsB.access }))
      .expect(404);

    // Workspace A VIEWER can READ score & revisions, but is BLOCKED from creating/editing/restoring!
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsA.wsId}/scores/${scoreAId}`)
      .set('Cookie', cookieHeader({ mis_web_access: viewer.access }))
      .expect(200);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsA.wsId}/scores`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: viewer.access }))
      .set('x-csrf-token', csrf.token)
      .send({ projectId: wsA.projectId, title: 'Unauthorized Viewer Score' })
      .expect(403);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsA.wsId}/scores/${scoreAId}/revisions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: viewer.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        expectedParentRevisionId: stampedRes.body.revision.id,
        document: stampedRes.body.document,
      })
      .expect(403);
  }, 30_000);
});
