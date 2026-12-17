import type { INestApplication } from '@nestjs/common';
import { MediaVerificationJobStatus } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConfiguredApp } from '../src/bootstrap-app.js';
import { loadAuthConfig } from '../src/common/config/auth.config.js';
import { loadMediaConfig } from '../src/common/config/media.config.js';
import { RateLimiterService } from '../src/common/security/rate-limiter.service.js';
import { PrismaService } from '../src/infrastructure/database/prisma.service.js';
import { S3ObjectStorageAdapter } from '../src/infrastructure/storage/s3-object-storage.adapter.js';
import { InMemoryEmailDeliveryAdapter } from '../src/modules/identity-access/email-delivery.port.js';
import { AudioVerifierService } from '../src/modules/media/audio-verifier.service.js';
import { MediaService } from '../src/modules/media/media.service.js';

const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public';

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

describe('Phase 04.3.2 — Final Storage Integrity: S3 Versioning Purge, Dead-Letter Quota & Versioned Reconciliation', () => {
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
    MEDIA_WORKER_MAX_ATTEMPTS: '2',
    MEDIA_WORKER_BASE_BACKOFF_MS: '100',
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

  async function createUser(prefix: string) {
    const csrf = await getCsrf();
    const email = `${prefix}.${runId}.${randomUUID().slice(0, 4)}@example.com`;
    const password = 'Integrity!StrongPassword2026';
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

  async function uploadReadyWav(ownerAccess: string, wsId: string, filename: string) {
    const csrf = await getCsrf();
    const wav = generateValidWavBuffer(0.4, 44100);
    const hash = sha256(wav);
    const sess = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: ownerAccess }))
      .set('x-csrf-token', csrf.token)
      .send({
        originalFilename: filename,
        declaredMimeType: 'audio/wav',
        byteSize: wav.byteLength,
        sha256Hex: hash,
      })
      .expect(201);

    await fetch(sess.body.uploadUrl as string, {
      method: 'PUT',
      headers: { 'Content-Length': String(wav.byteLength) },
      body: new Uint8Array(wav),
    });

    const comp = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions/${sess.body.sessionId}/complete`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: ownerAccess }))
      .set('x-csrf-token', csrf.token)
      .send({})
      .expect(200);
    expect(comp.body.status).toBe('READY');

    const assetRow = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      return tx.mediaAsset.findUniqueOrThrow({
        where: { id: sess.body.assetId as string },
        select: { id: true, storageKey: true, storageBucket: true, byteSize: true },
      });
    });

    return { assetId: assetRow.id, storageKey: assetRow.storageKey, wav, hash };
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
    vi.restoreAllMocks();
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

  it('1. S3 Versioning & Permanent Delete: Multi-version, Delete Marker, Restore behind Delete Marker, Mid-Purge Failure + Retry, and Prefix-Sibling Isolation', async () => {
    expect(await s3Adapter.getBucketVersioningStatus(mediaConfig.s3BucketMedia)).toBe('Enabled');

    const owner = await createUser('ver-owner');
    const wsId = await createWorkspace(owner.access, `Versioning Studio ${runId}`);
    const csrf = await getCsrf();

    // Upload v1 via normal flow -> READY
    const { assetId, storageKey, wav, hash } = await uploadReadyWav(owner.access, wsId, 'chopin.wav');

    // Upload a 2nd version of the EXACT same key (creates 2 real S3 versions!)
    const putV2 = await s3Adapter.createPresignedPutUrl({
      bucket: mediaConfig.s3BucketMedia,
      key: storageKey,
      contentLength: wav.byteLength,
      expiresInSeconds: 120,
    });
    expect((await fetch(putV2, { method: 'PUT', body: new Uint8Array(wav) })).ok).toBe(true);

    // Upload a SIBLING object sharing the exact key as a prefix (`storageKey + '.sibling'`)
    // to prove permanent delete NEVER deletes versions of any other key!
    const siblingKey = `${storageKey}.sibling`;
    const putSibling = await s3Adapter.createPresignedPutUrl({
      bucket: mediaConfig.s3BucketMedia,
      key: siblingKey,
      contentLength: 7,
      expiresInSeconds: 120,
    });
    expect((await fetch(putSibling, { method: 'PUT', body: 'sibling' })).ok).toBe(true);

    // Soft-delete asset in DB
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${wsId}/media/assets/${assetId}`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    // Put a Delete Marker (DeleteObject WITHOUT VersionId) -> HeadObject returns 404,
    // yet 2 non-current versions + 1 delete marker still exist in ListObjectVersions!
    const dmRes = await s3Adapter.deleteObject(mediaConfig.s3BucketMedia, storageKey);
    expect(dmRes.deleteMarker).toBe(true);
    expect((await s3Adapter.headObject(mediaConfig.s3BucketMedia, storageKey)).exists).toBe(false);

    const beforeRestoreVers = (
      await s3Adapter.listObjectVersions(mediaConfig.s3BucketMedia, storageKey)
    ).filter((v) => v.key === storageKey);
    expect(beforeRestoreVers.filter((v) => !v.isDeleteMarker).length).toBe(2);
    expect(beforeRestoreVers.filter((v) => v.isDeleteMarker).length).toBe(1);

    // Restore asset even while hidden behind a Delete Marker -> removes Delete Marker & restores READY!
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/restore`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    expect((await s3Adapter.headObject(mediaConfig.s3BucketMedia, storageKey)).exists).toBe(true);
    const dlRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/download-url?mode=download`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(sha256(Buffer.from(await (await fetch(dlRes.body.url as string)).arrayBuffer()))).toBe(hash);

    // Soft-delete again, add another Delete Marker, then test MID-PURGE FAILURE!
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${wsId}/media/assets/${assetId}`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);
    await s3Adapter.deleteObject(mediaConfig.s3BucketMedia, storageKey);

    // Allow 1st deleteObjectVersion to succeed, fail on 2nd -> partial failure!
    const realDelVer = s3Adapter.deleteObjectVersion.bind(s3Adapter);
    let callCount = 0;
    const partialSpy = vi
      .spyOn(s3Adapter, 'deleteObjectVersion')
      .mockImplementation(async (b, k, vid) => {
        callCount += 1;
        if (callCount === 2) throw new Error('SIMULATED_MID_PURGE_FAILURE');
        return realDelVer(b, k, vid);
      });

    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/permanent`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(503)
      .expect((r) => expect(r.body.errorCode).toBe('OBJECT_DELETE_FAILED_RETRYABLE'));
    partialSpy.mockRestore();

    // Retained quota MUST NOT be released yet & asset stays DELETING!
    let q = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/quota`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(q.body.retainedBytes).toBe(String(wav.byteLength));

    // Retry permanent delete -> deletes ALL remaining versions & delete markers -> PURGED!
    const purgeRes = await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/permanent`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);
    expect(purgeRes.body.purged).toBe(true);

    // Verify 0 remaining versions/markers in ListObjectVersions for exact key
    const afterPurge = (
      await s3Adapter.listObjectVersions(mediaConfig.s3BucketMedia, storageKey)
    ).filter((v) => v.key === storageKey);
    expect(afterPurge).toHaveLength(0);

    // Verify retainedBytes released strictly once (and duplicate purge does NOT decrement again!)
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/permanent`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200)
      .expect((r) => expect(r.body.alreadyPurged).toBe(true));

    q = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/quota`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(q.body.retainedBytes).toBe('0');
    expect(q.body.physicalUsedBytes).toBe('0');

    // CRITICAL: Sibling object sharing the prefix MUST still exist untouched!
    expect((await s3Adapter.headObject(mediaConfig.s3BucketMedia, siblingKey)).exists).toBe(true);

    // Cleanup sibling versions
    const sibVers = (
      await s3Adapter.listObjectVersions(mediaConfig.s3BucketMedia, siblingKey)
    ).filter((v) => v.key === siblingKey);
    for (const v of sibVers) {
      await s3Adapter.deleteObjectVersion(mediaConfig.s3BucketMedia, siblingKey, v.versionId);
    }
  });

  it('2. Dead-Letter Quota Consistency: Retries -> DEAD_LETTER -> Retained Quota -> Manual Retry -> Concurrent Retry vs Permanent Delete', async () => {
    const owner = await createUser('dl-owner');
    const wsId = await createWorkspace(owner.access, `DeadLetter Studio ${runId}`);
    const csrf = await getCsrf();
    const verifier = app.get(AudioVerifierService);

    async function createDeadLetteredAsset(name: string) {
      const wav = generateValidWavBuffer(0.4, 44100);
      const hash = sha256(wav);
      const sess = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/media/upload-sessions`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token)
        .send({
          originalFilename: name,
          declaredMimeType: 'audio/wav',
          byteSize: wav.byteLength,
          sha256Hex: hash,
        })
        .expect(201);

      await fetch(sess.body.uploadUrl as string, {
        method: 'PUT',
        headers: { 'Content-Length': String(wav.byteLength) },
        body: new Uint8Array(wav),
      });

      // Fail attempt 1 (RETRY_SCHEDULED) and attempt 2 (DEAD_LETTER)
      const spy = vi
        .spyOn(s3Adapter, 'getObjectStream')
        .mockRejectedValueOnce(new Error('TRANSIENT_S3_ERR_1'))
        .mockRejectedValueOnce(new Error('TRANSIENT_S3_ERR_2'));

      const comp = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/media/upload-sessions/${sess.body.sessionId}/complete`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token)
        .send({})
        .expect(200);
      expect(comp.body.status).toBe('PROCESSING');

      const jobId = comp.body.verificationJobId as string;

      // Advance nextRunAt so attempt 2 runs immediately -> DEAD_LETTER!
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
        await tx.mediaVerificationJob.update({
          where: { id: jobId },
          data: { nextRunAt: new Date(Date.now() - 1000) },
        });
      });

      const attempt2 = await verifier.claimAndProcessJob({
        workspaceId: wsId,
        jobId,
        workerId: 'dl-worker-2',
      });
      spy.mockRestore();
      expect(attempt2?.status).toBe('FAILED');

      const jobRow = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
        return tx.mediaVerificationJob.findUniqueOrThrow({ where: { id: jobId } });
      });
      expect(jobRow.status).toBe(MediaVerificationJobStatus.DEAD_LETTER);

      return { assetId: sess.body.assetId as string, wav };
    }

    // A. Asset #1 hits DEAD_LETTER -> object STILL exists in S3 -> bytes moved to retainedBytes!
    const dl1 = await createDeadLetteredAsset('dl-retry.wav');

    let q = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/quota`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(q.body.reservedBytes).toBe('0');
    expect(q.body.activeUsedBytes).toBe('0');
    expect(q.body.retainedBytes).toBe(String(dl1.wav.byteLength));
    expect(q.body.physicalUsedBytes).toBe(String(dl1.wav.byteLength));

    // Manual retry on DEAD_LETTER asset -> succeeds -> READY (retainedBytes -> activeUsedBytes, zero double count!)
    const retryRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/assets/${dl1.assetId}/retry-verification`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);
    expect(retryRes.body.status).toBe('READY');

    q = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/quota`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(q.body.activeUsedBytes).toBe(String(dl1.wav.byteLength));
    expect(q.body.retainedBytes).toBe('0');
    expect(q.body.reservedBytes).toBe('0');

    // B. Asset #2 hits DEAD_LETTER -> Concurrent retry vs permanent delete serialized cleanly via FOR UPDATE!
    const dl2 = await createDeadLetteredAsset('dl-race.wav');

    const [raceRetry, racePurge] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/media/assets/${dl2.assetId}/retry-verification`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token),
      request(app.getHttpServer())
        .delete(`/api/v1/workspaces/${wsId}/media/assets/${dl2.assetId}/permanent`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token),
    ]);

    // Exactly ONE succeeds (200) and the other gets 409 Conflict!
    expect([raceRetry.status, racePurge.status].sort()).toEqual([200, 409]);

    q = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/quota`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    const expectedPhysical =
      racePurge.status === 200
        ? BigInt(dl1.wav.byteLength)
        : BigInt(dl1.wav.byteLength + dl2.wav.byteLength);
    expect(BigInt(q.body.physicalUsedBytes)).toBe(expectedPhysical);
    expect(q.body.reservedBytes).toBe('0');
  });

  it('3. Versioned Reconciliation: Detects Residual Versions Hidden Behind Delete Markers & Quota Drift Without Auto-Deleting', async () => {
    const owner = await createUser('vrec-owner');
    const wsId = await createWorkspace(owner.access, `Version Reconcile ${runId}`);
    const csrf = await getCsrf();

    const { storageKey, wav } = await uploadReadyWav(owner.access, wsId, 'reconcile-ver.wav');

    // Create a Delete Marker without VersionId on a READY asset -> HeadObject is 404,
    // yet non-current version still consumes real physical bytes in S3!
    await s3Adapter.deleteObject(mediaConfig.s3BucketMedia, storageKey);

    const enq = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/reconcile`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ idempotencyKey: `ver-rec-${runId}` })
      .expect(202);

    const mediaService = app.get(MediaService);
    const rec = await mediaService.processReconciliationJob(wsId, enq.body.jobId as string);
    const report = rec.report as {
      deleteMarkerResidualVersions: Array<{
        storageKey: string;
        versionCount: number;
        residualBytes: string;
      }>;
      observedVersionedPhysicalBytes: string;
      quotaDriftBytes: string;
    };

    expect(report.deleteMarkerResidualVersions).toHaveLength(1);
    expect(report.deleteMarkerResidualVersions[0]!.storageKey).toBe(storageKey);
    expect(report.deleteMarkerResidualVersions[0]!.versionCount).toBe(1);
    expect(report.deleteMarkerResidualVersions[0]!.residualBytes).toBe(String(wav.byteLength));
    expect(report.observedVersionedPhysicalBytes).toBe(String(wav.byteLength));
    expect(report.quotaDriftBytes).toBe('0');

    // Verify reconciliation NEVER auto-deleted the residual version!
    const stillThere = (
      await s3Adapter.listObjectVersions(mediaConfig.s3BucketMedia, storageKey)
    ).filter((v) => v.key === storageKey && !v.isDeleteMarker);
    expect(stillThere).toHaveLength(1);
  });
});
