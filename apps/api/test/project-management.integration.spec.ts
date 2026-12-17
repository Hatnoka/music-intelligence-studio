import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createConfiguredApp } from '../src/bootstrap-app.js';
import { loadAuthConfig } from '../src/common/config/auth.config.js';
import { RateLimiterService } from '../src/common/security/rate-limiter.service.js';
import { PrismaService } from '../src/infrastructure/database/prisma.service.js';
import { InMemoryEmailDeliveryAdapter } from '../src/modules/identity-access/email-delivery.port.js';

const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public';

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

describe('Phase 04.2 — Project Management, RBAC Ceiling, Collaboration & Concurrency (Live PostgreSQL)', () => {
  const prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 10 });
  const emailDelivery = new InMemoryEmailDeliveryAdapter();
  const rateLimiter = new RateLimiterService();
  const config = loadAuthConfig({
    ...process.env,
    NODE_ENV: 'test',
    COOKIE_SECURE: 'false',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000,http://localhost:3001',
  });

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
    const password = 'Project!StrongPassword2026';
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

  async function addWorkspaceMember(
    ownerAccess: string,
    workspaceId: string,
    user: { email: string; access: string },
    role: 'ADMIN' | 'EDITOR' | 'MEMBER' | 'VIEWER',
  ): Promise<string> {
    const csrf = await getCsrf();
    emailDelivery.clear();

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/invitations`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: ownerAccess }))
      .set('x-csrf-token', csrf.token)
      .send({ email: user.email, role })
      .expect(201);

    const sent = emailDelivery.sent.find(
      (m) => m.template === 'WORKSPACE_INVITATION' && m.to === user.email,
    )!;

    const accepted = await request(app.getHttpServer())
      .post(`/api/v1/invitations/${sent.token}/accept`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: user.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    return accepted.body.membership.id as string;
  }

  beforeAll(async () => {
    await prisma.$connect();
    app = await createConfiguredApp({ config, prisma, emailDelivery, rateLimiter });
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

  // =========================================================================
  // 1. PROJECT LIFECYCLE, PAGINATION, FILTERING & SEARCH
  // =========================================================================

  it('Project CRUD Lifecycle: Create, validation, update, archive (blocks edit), soft-delete (retention), restore, pagination, search & filter', async () => {
    const owner = await createUser('prj-owner');
    const wsId = await createWorkspace(owner.access, `Project Studio ${runId}`);
    const csrf = await getCsrf();

    // Invalid short name rejected
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: 'A' })
      .expect(400);

    // Create 3 projects of different types
    const p1 = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({
        name: 'Chopin Ballade No. 1',
        description: 'Solo piano transcription',
        projectType: 'PIANO_TRANSCRIPTION',
      })
      .expect(201);
    const p1Id = p1.body.project.id as string;

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: 'Jazz Voicing Study', projectType: 'MUSIC_ANALYSIS' })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: 'Debussy Arabesque Arrangement', projectType: 'PIANO_ARRANGEMENT' })
      .expect(201);

    // Search + Filter + Pagination
    const searchRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/projects?search=Chopin&projectType=PIANO_TRANSCRIPTION&page=1&limit=2`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(searchRes.body.projects).toHaveLength(1);
    expect(searchRes.body.pagination.total).toBe(1);

    const pageRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/projects?page=1&limit=2&sortBy=title&sortOrder=asc`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(pageRes.body.projects).toHaveLength(2);
    expect(pageRes.body.pagination.totalPages).toBe(2);

    // Update active project
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${wsId}/projects/${p1Id}`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: 'Chopin Ballade No. 1 in G minor' })
      .expect(200)
      .expect((r) => expect(r.body.project.name).toBe('Chopin Ballade No. 1 in G minor'));

    // Archive project -> subsequent update blocked (400 PROJECT_NOT_ACTIVE)
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects/${p1Id}/archive`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${wsId}/projects/${p1Id}`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: 'Should Fail While Archived' })
      .expect(400)
      .expect((r) => expect(r.body.errorCode).toBe('PROJECT_NOT_ACTIVE'));

    // Soft-delete -> sets retentionExpiresAt -> Restore brings it back to ACTIVE
    const delRes = await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${wsId}/projects/${p1Id}`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);
    expect(delRes.body.project.status).toBe('DELETED');
    expect(delRes.body.project.retentionExpiresAt).toBeTruthy();

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects/${p1Id}/restore`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200)
      .expect((r) => expect(r.body.project.status).toBe('ACTIVE'));

    // Activity feed recorded lifecycle events
    const detail = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/projects/${p1Id}`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    expect(detail.body.project.activities.length).toBeGreaterThanOrEqual(4);
  });

  // =========================================================================
  // 2. AUTHORIZATION, WORKSPACE CEILING, COLLABORATION & REVOCATION
  // =========================================================================

  it('Project RBAC & Collaboration: Workspace role ceiling enforced, outsiders blocked, cross-workspace blocked, and workspace removal revokes project access immediately', async () => {
    const owner = await createUser('p-auth-owner');
    const editor = await createUser('p-auth-editor');
    const member = await createUser('p-auth-member');
    const viewer = await createUser('p-auth-viewer');
    const outsider = await createUser('p-auth-outsider');
    const csrf = await getCsrf();

    const wsId = await createWorkspace(owner.access, `RBAC Project Studio ${runId}`);
    const otherWsId = await createWorkspace(outsider.access, `Other Studio ${runId}`);

    await addWorkspaceMember(owner.access, wsId, editor, 'EDITOR');
    const wsMemberId = await addWorkspaceMember(owner.access, wsId, member, 'MEMBER');
    await addWorkspaceMember(owner.access, wsId, viewer, 'VIEWER');

    // VIEWER and MEMBER cannot create projects
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: viewer.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: 'Viewer Illegal Project' })
      .expect(403);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: member.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: 'Member Illegal Project' })
      .expect(403);

    // OWNER creates a project
    const pRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: 'Shared Sonata' })
      .expect(201);
    const projectId = pRes.body.project.id as string;

    // Workspace EDITOR not explicitly added to project CANNOT edit it by default
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${wsId}/projects/${projectId}`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: editor.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: 'Unauthorized Edit' })
      .expect(403);

    // Cannot add an outsider (user not in workspace) to project
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects/${projectId}/members`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ userId: outsider.userId, role: 'VIEWER' })
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('USER_NOT_IN_WORKSPACE'));

    // Workspace VIEWER cannot be escalated to Project EDITOR (exceeds workspace ceiling!)
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects/${projectId}/members`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ userId: viewer.userId, role: 'EDITOR' })
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('PROJECT_ROLE_EXCEEDS_WORKSPACE_CEILING'));

    // Add Workspace MEMBER as Project EDITOR -> can update project, but CANNOT delete it (ceiling!)
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects/${projectId}/members`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ userId: member.userId, role: 'EDITOR' })
      .expect(201);

    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${wsId}/projects/${projectId}`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: member.access }))
      .set('x-csrf-token', csrf.token)
      .send({ description: 'Edited by assigned project collaborator' })
      .expect(200);

    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${wsId}/projects/${projectId}`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: member.access }))
      .set('x-csrf-token', csrf.token)
      .expect(403);

    // Cross-workspace access blocked by RLS & TenantContext
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${otherWsId}/projects/${projectId}`)
      .set('Cookie', cookieHeader({ mis_web_access: outsider.access }))
      .expect(404);

    // Revoking Workspace membership IMMEDIATELY revokes project access & cleans up project_members
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${wsId}/members/${wsMemberId}`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/projects/${projectId}`)
      .set('Cookie', cookieHeader({ mis_web_access: member.access }))
      .expect(403);
  });

  // =========================================================================
  // 3. CONCURRENCY: CREATION, ARCHIVE VS UPDATE & OWNERSHIP TRANSFER
  // =========================================================================

  it('Project Concurrency: Concurrent creation, concurrent archive vs update, and concurrent project ownership transfer are serialized safely', async () => {
    const owner = await createUser('p-conc-owner');
    const editorA = await createUser('p-conc-ed-a');
    const editorB = await createUser('p-conc-ed-b');
    const csrf = await getCsrf();

    const wsId = await createWorkspace(owner.access, `Concurrent Project Studio ${runId}`);
    await addWorkspaceMember(owner.access, wsId, editorA, 'EDITOR');
    await addWorkspaceMember(owner.access, wsId, editorB, 'EDITOR');

    // 1. Concurrent project creation succeeds cleanly with row lock on workspace
    const [c1, c2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/projects`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token)
        .send({ name: 'Concurrent Piece 1' }),
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/projects`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token)
        .send({ name: 'Concurrent Piece 2' }),
    ]);
    expect(c1.status).toBe(201);
    expect(c2.status).toBe(201);

    const projectId1 = c1.body.project.id as string;
    const projectId2 = c2.body.project.id as string;

    // 2. Concurrent Archive vs Update on same project -> serialized by FOR UPDATE
    const [archRes, updRes] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/projects/${projectId1}/archive`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token),
      request(app.getHttpServer())
        .patch(`/api/v1/workspaces/${wsId}/projects/${projectId1}`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token)
        .send({ name: 'Race Update' }),
    ]);
    // Archive always succeeds (200); update either committed before archive (200) or rejected after archive (400)
    expect(archRes.status).toBe(200);
    expect([200, 400]).toContain(updRes.status);

    // 3. Concurrent Project Ownership Transfer by EDITOR-creator -> ONLY ONE succeeds
    const edProject = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: editorA.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: 'Editor Transfer Project' })
      .expect(201);
    const edProjId = edProject.body.project.id as string;

    const addB = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects/${edProjId}/members`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: editorA.access }))
      .set('x-csrf-token', csrf.token)
      .send({ userId: editorB.userId, role: 'EDITOR' })
      .expect(201);

    const addOwner = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/projects/${edProjId}/members`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: editorA.access }))
      .set('x-csrf-token', csrf.token)
      .send({ userId: owner.userId, role: 'EDITOR' })
      .expect(201);

    const [t1, t2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/projects/${edProjId}/transfer-ownership`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: editorA.access }))
        .set('x-csrf-token', csrf.token)
        .send({ targetMemberId: addB.body.member.id }),
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/projects/${edProjId}/transfer-ownership`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: editorA.access }))
        .set('x-csrf-token', csrf.token)
        .send({ targetMemberId: addOwner.body.member.id }),
    ]);

    expect([t1.status, t2.status].sort()).toEqual([200, 403]);
    expect(projectId2).toBeTruthy();
  });
});
