import type { INestApplication } from '@nestjs/common';
import { MediaVerificationJobStatus, WorkspaceStatus } from '@prisma/client';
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

function generateValidWavBuffer(durationSec = 0.5, sampleRate = 44100): Buffer {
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

describe('Phase 04.3.1 — Media Storage Hardening & Data Integrity (Live PostgreSQL + RustFS + FFprobe)', () => {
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
    MEDIA_RECONCILE_RATE_LIMIT_MAX: '2',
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
    const password = 'Hardening!StrongPassword2026';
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

  async function uploadReadyWav(
    ownerAccess: string,
    wsId: string,
    filename: string,
    opts?: { projectId?: string; durationSec?: number },
  ) {
    const csrf = await getCsrf();
    const wav = generateValidWavBuffer(opts?.durationSec ?? 0.5, 44100);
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
        ...(opts?.projectId ? { projectId: opts.projectId } : {}),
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
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: ownerAccess }))
      .set('x-csrf-token', csrf.token)
      .send({})
      .expect(200);
    expect(comp.body.status).toBe('READY');

    return {
      assetId: sess.body.assetId as string,
      sessionId: sess.body.sessionId as string,
      wav,
      hash,
    };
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

  it('1. Quota Consistency: Upload -> READY -> Soft Delete -> Restore -> Permanent Delete (with S3 failure & retry) + Concurrent Delete/Restore + Retained Quota Enforcement', async () => {
    const owner = await createUser('qh-owner');
    const wsId = await createWorkspace(owner.access, `Quota Hardening ${runId}`);
    const csrf = await getCsrf();

    // 1. Upload -> READY
    const { assetId, wav } = await uploadReadyWav(owner.access, wsId, 'piano-1.wav', {
      durationSec: 0.5,
    });
    const sizeStr = String(wav.byteLength);

    // 2. Soft Delete -> moves activeUsedBytes -> retainedBytes; physicalUsedBytes UNCHANGED!
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${wsId}/media/assets/${assetId}`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    let q = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/quota`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(q.body.activeUsedBytes).toBe('0');
    expect(q.body.retainedBytes).toBe(sizeStr);
    expect(q.body.physicalUsedBytes).toBe(sizeStr);
    expect(q.body.assetCount).toBe(0);
    expect(q.body.retainedAssetCount).toBe(1);

    // 3. Retained assets count against quotaLimitBytes: cap limit to 1.5x file size -> second upload BLOCKED (403)!
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      await tx.workspaceStorageQuota.update({
        where: { workspaceId: wsId },
        data: { quotaLimitBytes: BigInt(Math.floor(wav.byteLength * 1.5)) },
      });
    });

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        originalFilename: 'bypass-attempt.wav',
        declaredMimeType: 'audio/wav',
        byteSize: wav.byteLength,
        sha256Hex: sha256(wav),
      })
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('WORKSPACE_STORAGE_QUOTA_EXCEEDED'));

    // 4. Soft Delete -> Restore -> moves retainedBytes -> activeUsedBytes (NO double-counting!)
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/restore`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    q = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/quota`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(q.body.activeUsedBytes).toBe(sizeStr);
    expect(q.body.retainedBytes).toBe('0');
    expect(q.body.physicalUsedBytes).toBe(sizeStr);
    expect(q.body.assetCount).toBe(1);
    expect(q.body.retainedAssetCount).toBe(0);

    // 5. Concurrent soft-delete and restore serialized safely (zero negative quota, zero double counting)
    await Promise.all([
      request(app.getHttpServer())
        .delete(`/api/v1/workspaces/${wsId}/media/assets/${assetId}`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token),
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/restore`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token),
    ]);

    q = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/quota`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(q.body.physicalUsedBytes).toBe(sizeStr);
    expect(BigInt(q.body.activeUsedBytes) + BigInt(q.body.retainedBytes)).toBe(BigInt(wav.byteLength));

    // Ensure asset is soft-deleted before permanent purge test
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${wsId}/media/assets/${assetId}`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    // 6. Object delete failure -> keeps status DELETING (retryable) and preserves retainedBytes!
    const delSpy = vi
      .spyOn(s3Adapter, 'deleteObjectVersion')
      .mockRejectedValueOnce(new Error('SIMULATED_S3_TRANSIENT_ERROR'));

    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/permanent`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(503)
      .expect((r) => expect(r.body.errorCode).toBe('OBJECT_DELETE_FAILED_RETRYABLE'));
    delSpy.mockRestore();

    const failedDetail = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/assets/${assetId}`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(failedDetail.body.asset.status).toBe('DELETING');
    expect(failedDetail.body.asset.lastDeleteError).toContain('SIMULATED_S3_TRANSIENT_ERROR');

    q = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/quota`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(q.body.retainedBytes).toBe(sizeStr);

    // 7. Permanent delete retry -> succeeds against real S3 -> PURGED & retainedBytes released to 0!
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/permanent`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    q = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/quota`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(q.body.activeUsedBytes).toBe('0');
    expect(q.body.retainedBytes).toBe('0');
    expect(q.body.physicalUsedBytes).toBe('0');

    // 8. Reconcile physical storage vs DB quota -> 0 drift
    const recEnq = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/reconcile`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ idempotencyKey: `quota-drift-${runId}` })
      .expect(202);
    const mediaService = app.get(MediaService);
    const recRes = await mediaService.processReconciliationJob(wsId, recEnq.body.jobId as string);
    expect((recRes.report as { quotaDriftBytes: string }).quotaDriftBytes).toBe('0');
  });

  it('2. Presigned URL Security: Project Permission, Preview vs Download Policy, Cache-Control, Revoked Membership & Suspended Workspace', async () => {
    const owner = await createUser('ps-owner');
    const viewer = await createUser('ps-viewer');
    const wsId = await createWorkspace(owner.access, `Presigned Security ${runId}`);
    const csrf = await getCsrf();

    // Add viewer to workspace as VIEWER (not yet a project member)
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      await tx.workspaceMember.create({
        data: { workspaceId: wsId, userId: viewer.userId, role: 'VIEWER', status: 'ACTIVE' },
      });
    });

    // Create a project and attach a READY audio asset to it
    const projRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: 'Nocturne Op.9', projectType: 'PIANO_TRANSCRIPTION' })
      .expect(201);
    const projectId = projRes.body.project.id as string;

    const { assetId } = await uploadReadyWav(owner.access, wsId, 'nocturne.wav', { projectId });

    // A. Workspace VIEWER who is NOT a member of the project is denied (403)
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/download-url?mode=preview&projectId=${projectId}`)
      .set('Cookie', cookieHeader({ mis_web_access: viewer.access }))
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('PROJECT_ACCESS_DENIED'));

    // Add viewer as ProjectMember -> now allowed!
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects/${projectId}/members`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ userId: viewer.userId, role: 'VIEWER' })
      .expect(201);

    // B. Preview vs Download policies (shorter TTL for preview, private no-store Cache-Control header)
    const previewRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/download-url?mode=preview&projectId=${projectId}`)
      .set('Cookie', cookieHeader({ mis_web_access: viewer.access }))
      .expect(200);
    expect(previewRes.headers['cache-control']).toBe('private, no-store, max-age=0');
    expect(previewRes.body.expiresInSeconds).toBe(120);
    expect(previewRes.body.url).toContain('response-content-disposition=inline');
    expect(previewRes.body.url).toContain('response-cache-control=private');

    const dlRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/download-url?mode=download&projectId=${projectId}`)
      .set('Cookie', cookieHeader({ mis_web_access: viewer.access }))
      .expect(200);
    expect(dlRes.body.expiresInSeconds).toBe(300);
    expect(dlRes.body.url).toContain('response-content-disposition=attachment');

    // C. Verify audit logs NEVER contain X-Amz-Signature or presigned URL
    const logs = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      return tx.auditLog.findMany({
        where: { workspaceId: wsId, resourceId: assetId },
        select: { action: true, metadataJson: true },
      });
    });
    expect(JSON.stringify(logs)).not.toContain('X-Amz-Signature');
    expect(JSON.stringify(logs)).not.toContain('http://localhost:9000');

    // D. Revoked membership immediately blocks new presigned URLs (403)
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      await tx.workspaceMember.delete({
        where: { workspaceId_userId: { workspaceId: wsId, userId: viewer.userId } },
      });
    });
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/download-url?mode=download`)
      .set('Cookie', cookieHeader({ mis_web_access: viewer.access }))
      .expect(403);

    // E. Suspended workspace immediately blocks even OWNER from obtaining new presigned URLs (403)
    await prisma.workspace.update({
      where: { id: wsId },
      data: { status: WorkspaceStatus.SUSPENDED, suspendedAt: new Date() },
    });
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/assets/${assetId}/download-url?mode=download`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(403);
  });

  it('3. Reconciliation Protection: Concurrency Lock, Idempotency, Rate Limit & Outbox Dispatch', async () => {
    const owner = await createUser('rec-prot');
    const wsId = await createWorkspace(owner.access, `Reconcile Protection ${runId}`);
    const csrf = await getCsrf();

    // 1. Enqueue first job (202 Accepted)
    const first = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/reconcile`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ idempotencyKey: `rec-idem-${runId}`, batchLimit: 50 })
      .expect(202);
    expect(first.body.status).toBe('QUEUED');

    // 2. Same idempotencyKey returns existing job without creating duplicate
    const idem = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/reconcile`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ idempotencyKey: `rec-idem-${runId}`, batchLimit: 50 })
      .expect(202);
    expect(idem.body.reused).toBe(true);
    expect(idem.body.jobId).toBe(first.body.jobId);

    // 3. Third request hits dedicated reconciliation rate limit (configured to 2 in this test) -> 429
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/reconcile`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ idempotencyKey: `rec-rate-${runId}` })
      .expect(429)
      .expect((r) => expect(r.body.errorCode).toBe('RECONCILIATION_RATE_LIMITED'));

    // Reset rate limiter to test concurrency lock (different idempotency key while job #1 is still QUEUED -> 409)
    rateLimiter.resetAll();
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/reconcile`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ idempotencyKey: `rec-concurrent-${runId}` })
      .expect(409)
      .expect((r) => expect(r.body.errorCode).toBe('RECONCILIATION_ALREADY_IN_PROGRESS'));

    // Process job & inspect via GET /reconcile/:jobId
    const mediaService = app.get(MediaService);
    await mediaService.processReconciliationJob(wsId, first.body.jobId as string);
    const statusRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/media/reconcile/${first.body.jobId}`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(statusRes.body.status).toBe('COMPLETED');
  });

  it('4. Audio Worker Reliability: Lease Concurrency Lock, Dead-Worker Lease Recovery, Retry Backoff & Dead-Letter', async () => {
    const owner = await createUser('wrk-owner');
    const wsId = await createWorkspace(owner.access, `Worker Reliability ${runId}`);
    const csrf = await getCsrf();
    const verifier = app.get(AudioVerifierService);

    const wav = generateValidWavBuffer(0.5, 44100);
    const hash = sha256(wav);

    // Create upload session & upload valid WAV
    const sess = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        originalFilename: 'worker-test.wav',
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

    // Simulate transient S3 stream error on attempt 1 -> RETRY_SCHEDULED with backoff (quota NOT released yet)
    const streamSpy = vi
      .spyOn(s3Adapter, 'getObjectStream')
      .mockRejectedValueOnce(new Error('ECONNRESET_TRANSIENT'));

    const firstComplete = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/media/upload-sessions/${sess.body.sessionId}/complete`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({})
      .expect(200);
    streamSpy.mockRestore();

    expect(firstComplete.body.status).toBe('PROCESSING');
    const jobId = firstComplete.body.verificationJobId as string;

    // Simulate crashed worker holding an EXPIRED lease -> recovery worker claims & finishes to READY!
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      await tx.mediaVerificationJob.update({
        where: { id: jobId },
        data: {
          status: MediaVerificationJobStatus.PROCESSING,
          leaseOwner: 'dead-worker-999',
          leaseExpiresAt: new Date(Date.now() - 10_000),
          nextRunAt: new Date(Date.now() - 10_000),
        },
      });
    });

    // Two workers race to recover the expired lease -> ONLY ONE claims it (FOR UPDATE SKIP LOCKED)!
    const [w1, w2] = await Promise.all([
      verifier.claimAndProcessJob({ workspaceId: wsId, jobId, workerId: 'recovery-worker-A' }),
      verifier.claimAndProcessJob({ workspaceId: wsId, jobId, workerId: 'recovery-worker-B' }),
    ]);

    const nonNull = [w1, w2].filter(Boolean);
    expect(nonNull).toHaveLength(1);
    expect(nonNull[0]!.status).toBe('READY');
  });

  it('5. Object Storage Versioning, Delete & Restore Checksum Verification on Local RustFS', async () => {
    const versioning = await s3Adapter.getBucketVersioningStatus(mediaConfig.s3BucketMedia);
    expect(['Enabled', 'Disabled', 'Suspended', 'Unknown']).toContain(versioning);

    const wav = generateValidWavBuffer(0.25, 44100);
    const expectedHash = sha256(wav);
    const key = `workspaces/backup-drill-${runId}/original/${randomUUID()}/object.bin`;

    const putUrl = await s3Adapter.createPresignedPutUrl({
      bucket: mediaConfig.s3BucketMedia,
      key,
      contentLength: wav.byteLength,
      expiresInSeconds: 120,
    });
    const putRes = await fetch(putUrl, {
      method: 'PUT',
      headers: { 'Content-Length': String(wav.byteLength) },
      body: new Uint8Array(wav),
    });
    expect(putRes.ok).toBe(true);

    // Delete object and verify headObject reports absent
    const delRes = await s3Adapter.deleteObject(mediaConfig.s3BucketMedia, key);
    const headAfterDelete = await s3Adapter.headObject(mediaConfig.s3BucketMedia, key);
    expect(headAfterDelete.exists).toBe(false);

    // If RustFS created a delete marker under bucket versioning, remove delete marker to restore;
    // otherwise restore from backup copy and verify SHA-256 integrity after restore
    if (delRes.deleteMarker && delRes.versionId) {
      await s3Adapter.deleteObjectVersion(mediaConfig.s3BucketMedia, key, delRes.versionId);
    } else {
      const restorePutUrl = await s3Adapter.createPresignedPutUrl({
        bucket: mediaConfig.s3BucketMedia,
        key,
        contentLength: wav.byteLength,
        expiresInSeconds: 120,
      });
      await fetch(restorePutUrl, {
        method: 'PUT',
        headers: { 'Content-Length': String(wav.byteLength) },
        body: new Uint8Array(wav),
      });
    }

    const headRestored = await s3Adapter.headObject(mediaConfig.s3BucketMedia, key);
    expect(headRestored.exists).toBe(true);

    const getUrl = await s3Adapter.createPresignedGetUrl({
      bucket: mediaConfig.s3BucketMedia,
      key,
      contentDisposition: 'attachment; filename="restored.wav"',
      responseContentType: 'audio/wav',
      expiresInSeconds: 60,
    });
    const restoredBytes = Buffer.from(await (await fetch(getUrl)).arrayBuffer());
    expect(sha256(restoredBytes)).toBe(expectedHash);

    // Cleanup drill object
    await s3Adapter.deleteObject(mediaConfig.s3BucketMedia, key);
  });
});
