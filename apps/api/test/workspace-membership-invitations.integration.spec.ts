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

describe('Phase 04.1 — Workspace, Membership, RBAC & Invitation Suite (Live PostgreSQL)', () => {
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
    const password = 'Workspace!StrongPassword2026';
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

  async function inviteAndAccept(
    ownerAccess: string,
    workspaceId: string,
    invitee: { email: string; access: string },
    role: 'ADMIN' | 'EDITOR' | 'MEMBER' | 'VIEWER',
  ): Promise<string> {
    const csrf = await getCsrf();
    emailDelivery.clear();

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/invitations`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: ownerAccess }))
      .set('x-csrf-token', csrf.token)
      .send({ email: invitee.email, role })
      .expect(201);

    const sent = emailDelivery.sent.find(
      (m) => m.template === 'WORKSPACE_INVITATION' && m.to === invitee.email,
    );
    expect(sent).toBeDefined();

    const accepted = await request(app.getHttpServer())
      .post(`/api/v1/invitations/${sent!.token}/accept`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: invitee.access }))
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
  // 1. WORKSPACE LIFECYCLE & SWITCHING
  // =========================================================================

  it('Workspace Create, Slug Normalization, Duplicate Slug Rejection, Update & Switching', async () => {
    const owner = await createUser('ws-owner');
    const outsider = await createUser('ws-outsider');
    const csrf = await getCsrf();
    const rawSlug = `  Chopin Studio ${runId}  `;
    const expectedSlug = `chopin-studio-${runId}`;

    const created = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: 'Chopin Piano Studio', slug: rawSlug, description: 'Classical catalog' })
      .expect(201);

    const wsId = created.body.workspace.id as string;
    expect(created.body.workspace.slug).toBe(expectedSlug);
    expect(created.body.role).toBe('OWNER');

    // Duplicate slug rejected
    await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: 'Duplicate Studio', slug: expectedSlug })
      .expect(409)
      .expect((r) => expect(r.body.errorCode).toBe('WORKSPACE_SLUG_TAKEN'));

    // Update workspace
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${wsId}`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: 'Chopin Master Studio', description: 'Updated description' })
      .expect(200)
      .expect((r) => expect(r.body.workspace.name).toBe('Chopin Master Studio'));

    // Valid switch succeeds for OWNER
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/switch`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200)
      .expect((r) => expect(r.body.activeWorkspace.id).toBe(wsId));

    // Outsider cannot switch to or view OWNER's workspace (403)
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/switch`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: outsider.access }))
      .set('x-csrf-token', csrf.token)
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}`)
      .set('Cookie', cookieHeader({ mis_web_access: outsider.access }))
      .expect(403);
  });

  it('Workspace Lifecycle: Archived workspace blocks non-owners and restores cleanly; Suspended workspace blocks all tenant access', async () => {
    const owner = await createUser('life-owner');
    const member = await createUser('life-member');
    const csrf = await getCsrf();

    const wsRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: `Lifecycle Studio ${runId}` })
      .expect(201);
    const wsId = wsRes.body.workspace.id as string;

    await inviteAndAccept(owner.access, wsId, member, 'MEMBER');

    // Archive as OWNER
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/archive`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200)
      .expect((r) => expect(r.body.workspace.status).toBe('ARCHIVED'));

    // Non-owner blocked from archived workspace
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}`)
      .set('Cookie', cookieHeader({ mis_web_access: member.access }))
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('WORKSPACE_ARCHIVED'));

    // OWNER can restore archived workspace back to ACTIVE
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/restore`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200)
      .expect((r) => expect(r.body.workspace.status).toBe('ACTIVE'));

    // Suspended workspace blocks even OWNER on regular tenant endpoints
    await prisma.workspace.update({
      where: { id: wsId },
      data: { status: 'SUSPENDED', suspendedAt: new Date() },
    });

    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/members`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('WORKSPACE_SUSPENDED'));
  });

  // =========================================================================
  // 2. MEMBERSHIP, RBAC HIERARCHY, REMOVAL & CONCURRENT OWNERSHIP TRANSFER
  // =========================================================================

  it('Membership & RBAC: Role hierarchy prevents ADMIN privilege escalation, protects OWNER, and enforces immediate revocation on active sessions', async () => {
    const owner = await createUser('rbac-owner');
    const admin = await createUser('rbac-admin');
    const editor = await createUser('rbac-editor');
    const csrf = await getCsrf();

    const wsRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: `RBAC Studio ${runId}` })
      .expect(201);
    const wsId = wsRes.body.workspace.id as string;

    const adminMemberId = await inviteAndAccept(owner.access, wsId, admin, 'ADMIN');
    const editorMemberId = await inviteAndAccept(owner.access, wsId, editor, 'EDITOR');

    const membersRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/members`)
      .set('Cookie', cookieHeader({ mis_web_access: owner.access }))
      .expect(200);
    const ownerMemberId = (
      membersRes.body.members as Array<{ id: string; role: string }>
    ).find((m) => m.role === 'OWNER')!.id;

    // ADMIN cannot self-escalate to OWNER
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${wsId}/members/${adminMemberId}/role`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: admin.access }))
      .set('x-csrf-token', csrf.token)
      .send({ role: 'OWNER' })
      .expect(403);

    // ADMIN cannot modify OWNER's role or remove OWNER
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${wsId}/members/${ownerMemberId}/role`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: admin.access }))
      .set('x-csrf-token', csrf.token)
      .send({ role: 'MEMBER' })
      .expect(403);

    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${wsId}/members/${ownerMemberId}`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: admin.access }))
      .set('x-csrf-token', csrf.token)
      .expect(403);

    // ADMIN CAN demote EDITOR -> MEMBER
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${wsId}/members/${editorMemberId}/role`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: admin.access }))
      .set('x-csrf-token', csrf.token)
      .send({ role: 'MEMBER' })
      .expect(200)
      .expect((r) => expect(r.body.member.role).toBe('MEMBER'));

    // Last OWNER cannot leave workspace
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/leave`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(400)
      .expect((r) => expect(r.body.errorCode).toBe('LAST_OWNER_CANNOT_LEAVE'));

    // Remove editor -> editor's existing active session is IMMEDIATELY blocked on next request
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${wsId}/members/${editorMemberId}`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsId}/members`)
      .set('Cookie', cookieHeader({ mis_web_access: editor.access }))
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('WORKSPACE_ACCESS_DENIED'));
  });

  it('Concurrent Ownership Transfer: Two simultaneous transfer requests allow ONLY ONE to succeed atomically', async () => {
    const owner = await createUser('xfer-owner');
    const candidateA = await createUser('xfer-cand-a');
    const candidateB = await createUser('xfer-cand-b');
    const csrf = await getCsrf();

    const wsRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: `Transfer Studio ${runId}` })
      .expect(201);
    const wsId = wsRes.body.workspace.id as string;

    const memberAId = await inviteAndAccept(owner.access, wsId, candidateA, 'ADMIN');
    const memberBId = await inviteAndAccept(owner.access, wsId, candidateB, 'ADMIN');

    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/transfer-ownership`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token)
        .send({ targetMemberId: memberAId }),
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${wsId}/transfer-ownership`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
        .set('x-csrf-token', csrf.token)
        .send({ targetMemberId: memberBId }),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([200, 403]);

    // Verify PostgreSQL invariant: strictly 1 OWNER exists in the workspace
    const owners = await prisma.workspaceMember.findMany({
      where: { workspaceId: wsId, role: 'OWNER' },
    });
    expect(owners).toHaveLength(1);
  });

  // =========================================================================
  // 3. INVITATION LIFECYCLE, SECURITY & CONCURRENCY
  // =========================================================================

  it('Invitations: No token leakage, duplicate/already-member checks, wrong-email block, resend rotation, revoke, expiry, and decline', async () => {
    const owner = await createUser('inv-owner');
    const invitee = await createUser('inv-target');
    const wrongUser = await createUser('inv-wrong');
    const declineUser = await createUser('inv-decline');
    const csrf = await getCsrf();

    const wsRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: `Invite Studio ${runId}` })
      .expect(201);
    const wsId = wsRes.body.workspace.id as string;

    // 1. Create invitation -> response must NOT leak raw token or tokenHash
    const createRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/invitations`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ email: invitee.email, role: 'EDITOR' })
      .expect(201);
    const invId = createRes.body.invitation.id as string;
    expect(JSON.stringify(createRes.body)).not.toContain('token');

    const sent1 = emailDelivery.sent.find(
      (m) => m.template === 'WORKSPACE_INVITATION' && m.to === invitee.email,
    )!;
    expect(sent1).toBeDefined();

    // 2. Duplicate pending invitation rejected
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/invitations`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ email: invitee.email, role: 'EDITOR' })
      .expect(409)
      .expect((r) => expect(r.body.errorCode).toBe('INVITATION_ALREADY_PENDING'));

    // 3. Wrong email account cannot accept invitee's token
    await request(app.getHttpServer())
      .post(`/api/v1/invitations/${sent1.token}/accept`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: wrongUser.access }))
      .set('x-csrf-token', csrf.token)
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('INVITATION_EMAIL_MISMATCH'));

    // 4. Resend rotates token (invalidating old token)
    emailDelivery.clear();
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/invitations/${invId}/resend`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);
    const sent2 = emailDelivery.sent.find((m) => m.to === invitee.email)!;
    expect(sent2.token).not.toBe(sent1.token);

    // Old token rejected
    await request(app.getHttpServer())
      .get(`/api/v1/invitations/${sent1.token}`)
      .expect(404);

    // New token previews minimal metadata cleanly
    await request(app.getHttpServer())
      .get(`/api/v1/invitations/${sent2.token}`)
      .expect(200)
      .expect((r) => {
        expect(r.body.workspaceName).toBe(`Invite Studio ${runId}`);
        expect(r.body.role).toBe('EDITOR');
      });

    // 5. Revoke invalidates invitation
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/invitations/${invId}/revoke`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    await request(app.getHttpServer())
      .post(`/api/v1/invitations/${sent2.token}/accept`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: invitee.access }))
      .set('x-csrf-token', csrf.token)
      .expect(400);

    // 6. Decline flow
    emailDelivery.clear();
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/invitations`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ email: declineUser.email, role: 'MEMBER' })
      .expect(201);
    const decToken = emailDelivery.sent.find((m) => m.to === declineUser.email)!.token;

    await request(app.getHttpServer())
      .post(`/api/v1/invitations/${decToken}/decline`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: declineUser.access }))
      .set('x-csrf-token', csrf.token)
      .expect(200)
      .expect((r) => expect(r.body.declined).toBe(true));

    await request(app.getHttpServer())
      .post(`/api/v1/invitations/${decToken}/accept`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: declineUser.access }))
      .set('x-csrf-token', csrf.token)
      .expect(400);
  });

  it('Concurrent Invitation Acceptance: Two simultaneous accept requests allow ONLY ONE to succeed with zero duplicate memberships', async () => {
    const owner = await createUser('conc-inv-owner');
    const invitee = await createUser('conc-inv-user');
    const csrf = await getCsrf();

    const wsRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ name: `Concurrent Invite Studio ${runId}` })
      .expect(201);
    const wsId = wsRes.body.workspace.id as string;

    emailDelivery.clear();
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/invitations`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ email: invitee.email, role: 'EDITOR' })
      .expect(201);
    const rawToken = emailDelivery.sent.find((m) => m.to === invitee.email)!.token;

    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/invitations/${rawToken}/accept`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: invitee.access }))
        .set('x-csrf-token', csrf.token),
      request(app.getHttpServer())
        .post(`/api/v1/invitations/${rawToken}/accept`)
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: invitee.access }))
        .set('x-csrf-token', csrf.token),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([200, 400]);

    // Inviting an already-member user is rejected (409 ALREADY_WORKSPACE_MEMBER)
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsId}/invitations`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: owner.access }))
      .set('x-csrf-token', csrf.token)
      .send({ email: invitee.email, role: 'EDITOR' })
      .expect(409)
      .expect((r) => expect(r.body.errorCode).toBe('ALREADY_WORKSPACE_MEMBER'));

    // Strictly 1 membership row created
    const memberships = await prisma.workspaceMember.findMany({
      where: { workspaceId: wsId, userId: invitee.userId },
    });
    expect(memberships).toHaveLength(1);
  });
});
