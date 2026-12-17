import type { INestApplication } from '@nestjs/common';
import { ScoreRevisionSource } from '@prisma/client';
import { createEmptyPianoScore, synchronizeDerivedSeconds, type MusicIrScoreDocument } from '@mis/music-ir';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createConfiguredApp } from '../src/bootstrap-app.js';
import { loadAiIntegrationConfig } from '../src/common/config/ai-integration.config.js';
import { loadAuthConfig } from '../src/common/config/auth.config.js';
import { loadMediaConfig } from '../src/common/config/media.config.js';
import { loadQueueConfig } from '../src/common/config/queue.config.js';
import { RateLimiterService } from '../src/common/security/rate-limiter.service.js';
import { PrismaService } from '../src/infrastructure/database/prisma.service.js';
import { S3ObjectStorageAdapter } from '../src/infrastructure/storage/s3-object-storage.adapter.js';
import { InMemoryEmailDeliveryAdapter } from '../src/modules/identity-access/email-delivery.port.js';
import { ScoreService } from '../src/modules/music/score.service.js';

const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public&connect_timeout=2';

function extractCookie(setCookies: string[] | string | undefined, name: string): string | null {
  if (!setCookies) return null;
  const list = Array.isArray(setCookies) ? setCookies : [setCookies];
  for (const raw of list) {
    const first = raw.split(';')[0] ?? '';
    const idx = first.indexOf('=');
    if (idx > 0 && first.slice(0, idx).trim() === name) {
      return decodeURIComponent(first.slice(idx + 1).trim());
    }
  }
  return null;
}

describe('Phase 06.4 — Revision History, Diff, Restore, Concurrency, RBAC & Immutability', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let emailDelivery: InMemoryEmailDeliveryAdapter;
  let scoreService: ScoreService;
  const emailsToCleanup: string[] = [];

  beforeAll(async () => {
    emailDelivery = new InMemoryEmailDeliveryAdapter();
    prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 10 });
    const mediaConfig = loadMediaConfig({
      NODE_ENV: 'test',
      S3_ENDPOINT: 'http://127.0.0.1:9000',
      S3_BUCKET_MEDIA: 'mis-media-private-dev',
      S3_ACCESS_KEY_ID: 'CHANGE_ME_LOCAL_DEV_ONLY',
      S3_SECRET_ACCESS_KEY: 'CHANGE_ME_LOCAL_DEV_ONLY',
      S3_FORCE_PATH_STYLE: 'true',
    });
    const s3 = new S3ObjectStorageAdapter(mediaConfig);
    app = await createConfiguredApp({
      config: loadAuthConfig({
        NODE_ENV: 'test',
        JWT_ACCESS_SECRET: 'phase06-4-integration-secret-must-be-32-chars!!',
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
      objectStorage: s3,
      emailDelivery,
      rateLimiter: new RateLimiterService(),
    });
    await app.init();
    scoreService = app.get(ScoreService);
  }, 30_000);

  afterAll(async () => {
    if (emailsToCleanup.length > 0 && prisma) {
      await prisma.user
        .updateMany({ where: { email: { in: emailsToCleanup } }, data: { deletedAt: new Date() } })
        .catch(() => undefined);
    }
    if (app) await app.close().catch(() => undefined);
    if (prisma) await prisma.$disconnect().catch(() => undefined);
  });

  async function getCsrf(): Promise<string> {
    const res = await request(app.getHttpServer()).get('/api/v1/auth/csrf').expect(200);
    return res.body.csrfToken as string;
  }

  async function registerUser(prefix: string, displayName: string) {
    const email = `p064.${prefix}.${randomUUID().slice(0, 8)}@example.com`;
    emailsToCleanup.push(email);
    const password = 'Strong!Password2026';
    const csrf = await getCsrf();
    const reg = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Cookie', `mis_csrf=${csrf}`)
      .set('x-csrf-token', csrf)
      .send({ email, password, displayName })
      .expect(201);
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Cookie', `mis_csrf=${csrf}`)
      .set('x-csrf-token', csrf)
      .send({ email, password })
      .expect(200);
    const access = extractCookie(login.headers['set-cookie'], 'mis_web_access');
    expect(access).toBeTruthy();
    return { userId: reg.body.userId as string, email, displayName, csrf, access: access! };
  }

  function cookie(u: { csrf: string; access: string }): string {
    return `mis_csrf=${u.csrf}; mis_web_access=${u.access}`;
  }

  async function createWorkspaceAndProject(owner: Awaited<ReturnType<typeof registerUser>>, tag: string) {
    const ws = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Cookie', cookie(owner))
      .set('x-csrf-token', owner.csrf)
      .send({ name: `P064 WS ${tag}` })
      .expect(201);
    const wsId = ws.body.workspace.id as string;
    const proj = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects`)
      .set('Cookie', cookie(owner))
      .set('x-csrf-token', owner.csrf)
      .send({ name: `P064 Proj ${tag}`, projectType: 'PIANO_TRANSCRIPTION' })
      .expect(201);
    return { wsId, projectId: proj.body.project.id as string };
  }

  function makeDoc(wsId: string, projectId: string, scoreId: string, title: string, bpm = 120): MusicIrScoreDocument {
    return createEmptyPianoScore({
      scoreId,
      workspaceId: wsId,
      projectId,
      title,
      tempoBpm: bpm,
      timeSignature: { numerator: 3, denominator: 4 },
    });
  }

  it('1. Paginated revision listing (desc/asc), scalar projection, metadata, MIDI_IMPORT on S3, and zero sensitive leaks', async () => {
    const owner = await registerUser('list', 'Alice Pianist');
    const { wsId, projectId } = await createWorkspaceAndProject(owner, 'list');

    const created = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/scores`)
      .set('Cookie', cookie(owner))
      .set('x-csrf-token', owner.csrf)
      .send({ projectId, title: 'Waltz in C', tempoBpm: 108, timeSignature: { numerator: 3, denominator: 4 } })
      .expect(201);
    const scoreId = created.body.score.id as string;
    let headId = created.body.revision.id as string;

    // Rev 2: USER_EDIT with note + CC64
    let doc2 = makeDoc(wsId, projectId, scoreId, 'Waltz in C', 108);
    doc2.tracks[0]!.notes = [
      {
        note_id: 'n1',
        pitch_midi: 60,
        onset_ticks: 0,
        duration_ticks: 480,
        onset_seconds: null,
        duration_seconds: null,
        velocity: 84,
        release_velocity: null,
        confidence: null,
        source_note_id: null,
        source_segment_id: null,
      },
    ];
    doc2.tracks[0]!.control_events = [
      { event_id: 'c1', type: 'sustain_pedal', tick: 0, value: 127, controller_number: 64 },
    ];
    doc2 = synchronizeDerivedSeconds(doc2);
    const rev2 = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions`)
      .set('Cookie', cookie(owner))
      .set('x-csrf-token', owner.csrf)
      .send({ expectedParentRevisionId: headId, expectedVersion: 1, document: doc2, changeSummary: 'Added 1 note' })
      .expect(201);
    headId = rev2.body.revision.id as string;

    // Rev 3: OBJECT_STORAGE MIDI_IMPORT (force inlineMaxBytes=64 via service so snapshot spills to S3!)
    let doc3 = makeDoc(wsId, projectId, scoreId, 'Imported MIDI Waltz', 132);
    doc3.source_provenance = {
      source_type: 'MIDI_IMPORT',
      transcription_job_id: null,
      transcription_output_sha256: null,
      provider_id: 'mis-midi-io',
      model_id: null,
      model_version: null,
      preprocessing_profile_id: null,
      preprocessing_profile_version: null,
      source_audio_sha256: null,
      processed_audio_sha256: null,
      result_schema_version: 'smf-1',
      converted_at: '2026-12-16T05:00:00.000Z',
      conversion_warnings: [],
    };
    doc3.time_signature_map = [{ tick: 0, numerator: 6, denominator: 8 }];
    doc3 = synchronizeDerivedSeconds(doc3);
    const rev3 = await scoreService.createRevision(
      owner.userId,
      wsId,
      scoreId,
      { expectedParentRevisionId: headId, expectedVersion: 2, document: doc3, changeSummary: 'Import MIDI' },
      { requestId: 'req_test' },
      { inlineMaxBytes: 64 },
    );
    expect(rev3.revision.storageMode).toBe('OBJECT_STORAGE');
    headId = rev3.revision.id;

    // Page 1 (default desc, limit=2) -> Rev #3, #2
    const page1 = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions?limit=2`)
      .set('Cookie', cookie(owner))
      .expect(200);
    expect(page1.body.totalCount).toBe(3);
    expect(page1.body.hasMore).toBe(true);
    expect(page1.body.nextCursor).toBe(2);
    expect(page1.body.order).toBe('desc');
    expect(page1.body.revisions.map((r: { revisionNumber: number }) => r.revisionNumber)).toEqual([3, 2]);

    const r3 = page1.body.revisions[0];
    expect(r3.isCurrent).toBe(true);
    expect(r3.source).toBe(ScoreRevisionSource.USER_EDIT);
    expect(r3.documentSourceType).toBe('MIDI_IMPORT');
    expect(r3.authorDisplayName).toBe('Alice Pianist');
    expect(r3.initialTempoBpm).toBe(132);
    expect(r3.initialTimeSignature).toEqual({ numerator: 6, denominator: 8 });
    expect(r3.parentRevisionNumber).toBe(2);
    // Security: never leak raw snapshot, internal S3 bucket/key, or user email
    expect(r3.snapshotInlineJson).toBeUndefined();
    expect(r3.snapshotStorageBucket).toBeUndefined();
    expect(r3.snapshotStorageKey).toBeUndefined();
    expect(r3.email).toBeUndefined();
    expect(JSON.stringify(page1.body)).not.toContain(owner.email);

    // Page 2 using keyset cursor beforeRevisionNumber=2 -> Rev #1
    const page2 = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions?limit=2&beforeRevisionNumber=2`)
      .set('Cookie', cookie(owner))
      .expect(200);
    expect(page2.body.hasMore).toBe(false);
    expect(page2.body.nextCursor).toBeNull();
    expect(page2.body.revisions.map((r: { revisionNumber: number }) => r.revisionNumber)).toEqual([1]);
    expect(page2.body.revisions[0].parentRevisionNumber).toBeNull();
    expect(page2.body.revisions[0].isCurrent).toBe(false);

    // Structured diff query (?format=structured)
    const diffRes = await request(app.getHttpServer())
      .get(
        `/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions/diff?fromRevisionId=${rev2.body.revision.id}&toRevisionId=${headId}&format=structured&limit=10`,
      )
      .set('Cookie', cookie(owner))
      .expect(200);
    expect(diffRes.body.structuredDiff.summary.cc64Changes).toBe(1);
    expect(diffRes.body.structuredDiff.summary.tempoChanges).toBe(1);
    expect(diffRes.body.structuredDiff.summary.timeSignatureChanges).toBe(1);

    // Malformed UUID -> 400 (never 500)
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions/not-a-uuid`)
      .set('Cookie', cookie(owner))
      .expect(400);
  }, 30_000);

  it('2. Restore creates new immutable revision, checks expectedVersion + concurrency 409, blocks current-head & cross-score restore', async () => {
    const owner = await registerUser('rest', 'Bob Composer');
    const { wsId, projectId } = await createWorkspaceAndProject(owner, 'rest');

    const s1 = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/scores`)
      .set('Cookie', cookie(owner))
      .set('x-csrf-token', owner.csrf)
      .send({ projectId, title: 'Score One' })
      .expect(201);
    const s2 = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/scores`)
      .set('Cookie', cookie(owner))
      .set('x-csrf-token', owner.csrf)
      .send({ projectId, title: 'Score Two' })
      .expect(201);

    const scoreId = s1.body.score.id as string;
    const rev1Id = s1.body.revision.id as string;

    // Restoring current head returns 409 REVISION_ALREADY_CURRENT
    const sameHead = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions/${rev1Id}/restore`)
      .set('Cookie', cookie(owner))
      .set('x-csrf-token', owner.csrf)
      .send({ expectedParentRevisionId: rev1Id, expectedVersion: 1 })
      .expect(409);
    expect(sameHead.body.errorCode).toBe('REVISION_ALREADY_CURRENT');

    // Cross-score revision ID in same workspace -> 404 SCORE_REVISION_NOT_FOUND
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions/${s2.body.revision.id}/restore`)
      .set('Cookie', cookie(owner))
      .set('x-csrf-token', owner.csrf)
      .send({ expectedParentRevisionId: rev1Id, expectedVersion: 1 })
      .expect(404);

    // Create Rev #2
    const doc2 = makeDoc(wsId, projectId, scoreId, 'Score One Edited', 140);
    const rev2 = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions`)
      .set('Cookie', cookie(owner))
      .set('x-csrf-token', owner.csrf)
      .send({ expectedParentRevisionId: rev1Id, expectedVersion: 1, document: doc2 })
      .expect(201);
    const rev2Id = rev2.body.revision.id as string;

    // Missing CSRF -> 403
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions/${rev1Id}/restore`)
      .set('Cookie', cookie(owner))
      .send({ expectedParentRevisionId: rev2Id, expectedVersion: 2 })
      .expect(403);

    // Stale expectedVersion (1 instead of 2) -> 409 OPTIMISTIC_CONCURRENCY_CONFLICT
    const staleVer = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions/${rev1Id}/restore`)
      .set('Cookie', cookie(owner))
      .set('x-csrf-token', owner.csrf)
      .send({ expectedParentRevisionId: rev2Id, expectedVersion: 1 })
      .expect(409);
    expect(staleVer.body.errorCode).toBe('OPTIMISTIC_CONCURRENCY_CONFLICT');

    // Concurrent restore race: strictly 1 succeeds (201), 1 conflicts (409)
    const [resA, resB] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions/${rev1Id}/restore`)
        .set('Cookie', cookie(owner))
        .set('x-csrf-token', owner.csrf)
        .send({ expectedParentRevisionId: rev2Id, expectedVersion: 2, changeSummary: 'Restore A' }),
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions/${rev1Id}/restore`)
        .set('Cookie', cookie(owner))
        .set('x-csrf-token', owner.csrf)
        .send({ expectedParentRevisionId: rev2Id, expectedVersion: 2, changeSummary: 'Restore B' }),
    ]);
    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([201, 409]);
    const winner = resA.status === 201 ? resA : resB;
    expect(winner.body.revision.revisionNumber).toBe(3);
    expect(winner.body.revision.source).toBe(ScoreRevisionSource.RESTORE);
    expect(winner.body.revision.parentRevisionId).toBe(rev2Id);
    expect(winner.body.revision.restoredFromRevisionId).toBe(rev1Id);
    expect(winner.body.revision.restoredFromRevisionNumber).toBe(1);
    expect(winner.body.version).toBe(3);

    // Confirm audit_logs recorded SCORE_REVISION_RESTORED
    const audits = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
      return tx.auditLog.findMany({
        where: { workspaceId: wsId, action: 'SCORE_REVISION_RESTORED', resourceId: winner.body.revision.id },
      });
    });
    expect(audits).toHaveLength(1);

    // Immutability: DELETE on score_revisions AND UPDATE on score_metadata blocked for mis_app
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
        await tx.scoreRevision.delete({ where: { id: rev1Id } });
      }),
    ).rejects.toThrow(/permission denied|append-only/i);

    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsId}, true)`;
        await tx.scoreMetadata.update({ where: { scoreRevisionId: rev1Id }, data: { title: 'FORGED' } });
      }),
    ).rejects.toThrow(/permission denied|append-only/i);
  }, 30_000);

  it('3. VIEWER restrictions, cross-workspace isolation, and archived project rejection', async () => {
    const owner = await registerUser('own3', 'Owner Three');
    const viewer = await registerUser('view3', 'Viewer Three');
    const outsider = await registerUser('out3', 'Outsider Three');
    const { wsId, projectId } = await createWorkspaceAndProject(owner, 'rbac');

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/invitations`)
      .set('Cookie', cookie(owner))
      .set('x-csrf-token', owner.csrf)
      .send({ email: viewer.email, role: 'VIEWER' })
      .expect(201);
    const mail = emailDelivery.sent.slice().reverse().find((m) => m.to === viewer.email && m.template === 'WORKSPACE_INVITATION');
    expect(mail?.token).toBeTruthy();
    await request(app.getHttpServer())
      .post(`/api/v1/invitations/${mail!.token}/accept`)
      .set('Cookie', cookie(viewer))
      .set('x-csrf-token', viewer.csrf)
      .send({})
      .expect(200);

    const created = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/scores`)
      .set('Cookie', cookie(owner))
      .set('x-csrf-token', owner.csrf)
      .send({ projectId, title: 'RBAC Score' })
      .expect(201);
    const scoreId = created.body.score.id as string;
    const rev1Id = created.body.revision.id as string;

    // Create Rev 2 so restoring Rev 1 is valid for authorized users
    const rev2 = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions`)
      .set('Cookie', cookie(owner))
      .set('x-csrf-token', owner.csrf)
      .send({
        expectedParentRevisionId: rev1Id,
        expectedVersion: 1,
        document: makeDoc(wsId, projectId, scoreId, 'RBAC Score v2'),
      })
      .expect(201);
    const rev2Id = rev2.body.revision.id as string;

    // VIEWER can list, read, diff, but CANNOT restore (403)
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions`)
      .set('Cookie', cookie(viewer))
      .expect(200);
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions/${rev1Id}`)
      .set('Cookie', cookie(viewer))
      .expect(200);
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions/diff?fromRevisionId=${rev1Id}&toRevisionId=${rev2Id}`)
      .set('Cookie', cookie(viewer))
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions/${rev1Id}/restore`)
      .set('Cookie', cookie(viewer))
      .set('x-csrf-token', viewer.csrf)
      .send({ expectedParentRevisionId: rev2Id, expectedVersion: 2 })
      .expect(403);

    // Outsider cannot access any endpoint (403)
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions/${rev1Id}`)
      .set('Cookie', cookie(outsider))
      .expect(403);
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions/${rev1Id}/restore`)
      .set('Cookie', cookie(outsider))
      .set('x-csrf-token', outsider.csrf)
      .send({ expectedParentRevisionId: rev2Id, expectedVersion: 2 })
      .expect(403);

    // Archive project -> restore blocked with 409 PROJECT_NOT_ACTIVE
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects/${projectId}/archive`)
      .set('Cookie', cookie(owner))
      .set('x-csrf-token', owner.csrf)
      .send({})
      .expect(200);
    const archRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/scores/${scoreId}/revisions/${rev1Id}/restore`)
      .set('Cookie', cookie(owner))
      .set('x-csrf-token', owner.csrf)
      .send({ expectedParentRevisionId: rev2Id, expectedVersion: 2 })
      .expect(409);
    expect(archRes.body.errorCode).toBe('PROJECT_NOT_ACTIVE');
  }, 30_000);
});
