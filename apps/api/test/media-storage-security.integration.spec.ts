import type { INestApplication } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createConfiguredApp } from '../src/bootstrap-app.js';
import { loadAuthConfig } from '../src/common/config/auth.config.js';
import { loadMediaConfig } from '../src/common/config/media.config.js';
import { RateLimiterService } from '../src/common/security/rate-limiter.service.js';
import { PrismaService } from '../src/infrastructure/database/prisma.service.js';
import { S3ObjectStorageAdapter } from '../src/infrastructure/storage/s3-object-storage.adapter.js';
import { MediaService } from '../src/modules/media/media.service.js';
import { InMemoryEmailDeliveryAdapter } from '../src/modules/identity-access/email-delivery.port.js';

const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public';

/**
 * Generates a real, spec-compliant 1-second 44.1 kHz 16-bit mono PCM WAV buffer (440 Hz A4 sine).
 */
function generateValidWavBuffer(durationSec = 1, sampleRate = 44100): Buffer {
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 16000);
    buf.writeInt16LE(sample, 44 + i * 2);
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

describe('Phase 04.3 — Media Management, Real S3/RustFS, Streaming SHA-256, FFprobe & Quota Security', () => {
  const prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 10 });
  const emailDelivery = new InMemoryEmailDeliveryAdapter();
  const rateLimiter = new RateLimiterService();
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
    MEDIA_MAX_FILE_SIZE_BYTES: String(5 * 1024 * 1024),
  });
  const s3Adapter = new S3ObjectStorageAdapter(mediaConfig);

  let app: INestApplication;
  const runId = randomUUID().slice(0, 8);
  const emailsToSoftDelete: string[] = [];

  async function getCsrf(): Promise<{ token: string; cookie: string }> {
    const res = await request(app.getHttpServer()).get('/api/v1/auth/csrf').expect(200);
    const token = res.body.csrfToken as string;
    return { token, cookie: `mis_csrf=${token}` };
  }

  async function createUser(prefix: string): Promise<{
    userId: string;
    email: string;
    access: string;
  }> {
    const csrf = await getCsrf();
    const email = `${prefix}.${runId}.${randomUUID().slice(0, 4)}@example.com`;
    const password = 'Media!StrongPassword2026';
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
      access: extractCookie(login.headers['set-cookie'], 'mis_web_access')!,
    };
  }

  async function createWorkspace(ownerAccess: string, name: string): Promise<string> {
    const csrf = await getCsrf();
    const res = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: ownerAccess }))
      .set('x-csrf-token', csrf.token)
      .send({ name })
      .expect(201);
    return res.body.workspace.id as string;
  }

  beforeAll(async () => {
    await prisma.$connect();
    await s3Adapter.ensurePrivateBucket(mediaConfig.s3BucketMedia);
    app = await createConfiguredApp({
      config: authConfig,
      mediaConfig,
      objectStorage: s3Adapter,
      prisma,
      emailDelivery,
      rateLimiter,
    });
    await app.init();
  });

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
  });

  it('1. End-to-End Real S3 Upload -> Streaming SHA-256 -> Real FFprobe -> READY -> Presigned Download -> Duplicate Complete Idempotency -> Soft Delete', async () => {
    const owner = await createUser('med-e2e');
    const outsider = await createUser('med-out');
    const wsId = await createWorkspace(owner.access, `Media Studio ${runId}`);
    const csrf = await getCsrf();

    const wavBuf = generateValidWavBuffer(1, 44100);
    const wavHash = sha256(wavBuf);

    // 1. Create upload session with path-traversal malicious filename -> server sanitizes & uses canonical key
    const sessionRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        originalFilename: '../../etc/passwd;chopin.wav',
        declaredMimeType: 'audio/wav',
        byteSize: wavBuf.byteLength,
        sha256Hex: wavHash,
        idempotencyKey: `idem-wav-${runId}`,
      })
      .expect(201);

    const { sessionId, assetId, uploadUrl } = sessionRes.body as {
      sessionId: string;
      assetId: string;
      uploadUrl: string;
    };
    expect(uploadUrl).toContain('http://localhost:9000/');
    expect(uploadUrl).not.toContain('passwd');

    // 2. Upload real WAV binary directly to private S3/RustFS using presigned PUT URL
    const putRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Length': String(wavBuf.byteLength) },
      body: new Uint8Array(wavBuf),
    });
    expect(putRes.ok).toBe(true);

    // 3. Complete upload -> real streaming SHA-256 + real FFprobe -> READY
    const completeRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions/${sessionId}/complete`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({})
      .expect(200);
    expect(completeRes.body.status).toBe('READY');

    // 4. Duplicate completion is idempotent & does NOT double-count quota
    const dupRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions/${sessionId}/complete`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({})
      .expect(200);
    expect(dupRes.body.alreadyCompleted).toBe(true);

    // 5. Verify real FFprobe metadata & SHA-256 stored in DB
    const detail = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/assets/${assetId}`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);

    expect(detail.body.asset.containerFormat).toBe('wav');
    expect(detail.body.asset.codecName).toBe('pcm_s16le');
    expect(detail.body.asset.sampleRateHz).toBe(44100);
    expect(detail.body.asset.channels).toBe(1);
    expect(detail.body.asset.durationMs).toBeGreaterThanOrEqual(950);
    expect(detail.body.asset.verifiedSha256Hex).toBe(wavHash);

    // 6. Verify quota accurately reflects single file (usedBytes == wavBuf.byteLength, reservedBytes == 0)
    const quota = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/quota`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(quota.body.usedBytes).toBe(String(wavBuf.byteLength));
    expect(quota.body.reservedBytes).toBe('0');
    expect(quota.body.assetCount).toBe(1);

    // 7. Presigned GET download URL returns exact bytes; outsider is blocked (403)
    const dlRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/download-url?mode=download`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);

    const downloaded = Buffer.from(await (await fetch(dlRes.body.url as string)).arrayBuffer());
    expect(sha256(downloaded)).toBe(wavHash);

    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/download-url`)
      .set('Cookie', cookieHeader({ mis_web_access: outsider.access }))
      .expect(403);

    // 8. Soft delete moves usedBytes -> retainedBytes (physical quota preserved) & blocks subsequent downloads
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${wsId}/media/assets/${assetId}`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    const quotaAfterSoftDel = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/quota`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(quotaAfterSoftDel.body.activeUsedBytes).toBe('0');
    expect(quotaAfterSoftDel.body.retainedBytes).toBe(String(wavBuf.byteLength));
    expect(quotaAfterSoftDel.body.physicalUsedBytes).toBe(String(wavBuf.byteLength));

    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/download-url`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(400)
      .expect((r) => expect(r.body.errorCode).toBe('MEDIA_ASSET_NOT_READY'));
  });

  it('2. Security Rejections: Extension/MIME spoofing, corrupt WAV, SHA-256 mismatch, missing S3 object, oversized file & expired session', async () => {
    const owner = await createUser('med-sec');
    const wsId = await createWorkspace(owner.access, `Media Security Studio ${runId}`);
    const csrf = await getCsrf();

    // A. Oversized upload rejected upfront (400)
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        originalFilename: 'huge.wav',
        declaredMimeType: 'audio/wav',
        byteSize: 999_999_999,
        sha256Hex: 'a'.repeat(64),
      })
      .expect(400)
      .expect((r) => expect(r.body.errorCode).toBe('FILE_SIZE_OUT_OF_BOUNDS'));

    // B. Extension/MIME spoofing (plain text pretending to be WAV) -> REJECTED + quota released
    const fakeTxt = Buffer.from('This is malicious HTML/text pretending to be a WAV file!', 'utf8');
    const spoofSess = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        originalFilename: 'spoofed.wav',
        declaredMimeType: 'audio/wav',
        byteSize: fakeTxt.byteLength,
        sha256Hex: sha256(fakeTxt),
      })
      .expect(201);

    await fetch(spoofSess.body.uploadUrl as string, {
      method: 'PUT',
      headers: { 'Content-Length': String(fakeTxt.byteLength) },
      body: new Uint8Array(fakeTxt),
    });

    const spoofComplete = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions/${spoofSess.body.sessionId}/complete`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({})
      .expect(200);
    expect(spoofComplete.body.status).toBe('REJECTED');

    // C. SHA-256 mismatch -> REJECTED + quota released
    const realWav = generateValidWavBuffer(0.5, 44100);
    const badHashSess = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        originalFilename: 'tampered.wav',
        declaredMimeType: 'audio/wav',
        byteSize: realWav.byteLength,
        sha256Hex: 'f'.repeat(64), // Deliberately wrong hash
      })
      .expect(201);

    await fetch(badHashSess.body.uploadUrl as string, {
      method: 'PUT',
      headers: { 'Content-Length': String(realWav.byteLength) },
      body: new Uint8Array(realWav),
    });

    const hashComplete = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions/${badHashSess.body.sessionId}/complete`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({})
      .expect(200);
    expect(hashComplete.body.status).toBe('REJECTED');
    expect(hashComplete.body.rejectionReason).toBe('SHA256_MISMATCH');

    // D. Missing object in S3 -> 422 OBJECT_NOT_FOUND_IN_STORAGE
    const missingSess = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        originalFilename: 'never-uploaded.wav',
        declaredMimeType: 'audio/wav',
        byteSize: 1024,
        sha256Hex: 'b'.repeat(64),
      })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions/${missingSess.body.sessionId}/complete`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({})
      .expect(422)
      .expect((r) => expect(r.body.errorCode).toBe('OBJECT_NOT_FOUND_IN_STORAGE'));

    // Abort missingSess cleanly -> reservedBytes returns to 0
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions/${missingSess.body.sessionId}/abort`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    const quotaAfter = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/quota`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(quotaAfter.body.reservedBytes).toBe('0');
    expect(quotaAfter.body.usedBytes).toBe('0');
  });

  it('3. Quota Race Condition (Promise.all) & Storage Reconciliation (Orphan Objects + Expired Session Cleanup)', async () => {
    const owner = await createUser('med-race');
    const wsId = await createWorkspace(owner.access, `Quota Race Studio ${runId}`);
    const csrf = await getCsrf();

    // Initialize quota row & cap workspace quota strictly to 150,000 bytes
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/quota`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      await tx.workspaceStorageQuota.update({
        where: { workspaceId: wsId },
        data: { quotaLimitBytes: 150_000n },
      });
    });

    // Race two simultaneous 100,000-byte upload sessions -> ONLY ONE may succeed (201), other 403!
    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/media/upload-sessions`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token)
        .send({
          originalFilename: 'race-1.wav',
          declaredMimeType: 'audio/wav',
          byteSize: 100_000,
          sha256Hex: '1'.repeat(64),
        }),
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/media/upload-sessions`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token)
        .send({
          originalFilename: 'race-2.wav',
          declaredMimeType: 'audio/wav',
          byteSize: 100_000,
          sha256Hex: '2'.repeat(64),
        }),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([201, 403]);
    const winner = r1.status === 201 ? r1 : r2;

    // Expire the winning session in DB and place an orphan object in S3 -> run reconciliation
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      await tx.mediaUploadSession.update({
        where: { id: winner.body.sessionId },
        data: { presignedExpiresAt: new Date(Date.now() - 60_000) },
      });
    });

    const orphanKey = `workspaces/${wsId}/original/orphan-${runId}/object.bin`;
    const orphanPutUrl = await s3Adapter.createPresignedPutUrl({
      bucket: mediaConfig.s3BucketMedia,
      key: orphanKey,
      contentLength: 5,
      expiresInSeconds: 120,
    });
    await fetch(orphanPutUrl, { method: 'PUT', body: 'hello' });

    const recEnqueue = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/reconcile`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({})
      .expect(202);

    const mediaService = app.get(MediaService);
    const recResult = await mediaService.processReconciliationJob(
      wsId,
      recEnqueue.body.jobId as string,
    );
    const report = recResult.report as {
      expiredSessionsCleaned: number;
      orphanObjects: Array<{ storageKey: string }>;
    };

    expect(report.expiredSessionsCleaned).toBe(1);
    expect(report.orphanObjects.map((o) => o.storageKey)).toContain(orphanKey);

    // Confirm orphan object was NOT blindly deleted by reconciliation
    const headOrphan = await s3Adapter.headObject(mediaConfig.s3BucketMedia, orphanKey);
    expect(headOrphan.exists).toBe(true);
    await s3Adapter.deleteObject(mediaConfig.s3BucketMedia, orphanKey);
  });
});
