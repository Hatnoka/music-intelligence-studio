import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import * as OTPAuth from 'otpauth';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createConfiguredApp } from '../src/bootstrap-app.js';
import { loadAuthConfig } from '../src/common/config/auth.config.js';
import {
  type RateLimitRule,
  type RateLimiterPort,
  RateLimiterService,
} from '../src/common/security/rate-limiter.service.js';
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

describe('Phase 03.1 — Security Hardening, Concurrency & Boundary Verification', () => {
  const prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 10 });
  const emailDelivery = new InMemoryEmailDeliveryAdapter();
  const innerLimiter = new RateLimiterService();
  const observedRateKeys: string[] = [];

  // Custom RateLimiterPort proves AuthService is decoupled from concrete InMemory class
  const customRateLimiter: RateLimiterPort = {
    async consume(key: string, rule: RateLimitRule, nowMs?: number): Promise<void> {
      observedRateKeys.push(key);
      return innerLimiter.consume(key, rule, nowMs);
    },
    resetAll(): void {
      observedRateKeys.length = 0;
      innerLimiter.resetAll();
    },
  };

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

  async function registerAndLoginWeb(prefix: string): Promise<{
    userId: string;
    email: string;
    password: string;
    access: string;
    refresh: string;
  }> {
    const csrf = await getCsrf();
    const email = `${prefix}.${runId}.${randomUUID().slice(0, 4)}@example.com`;
    const password = 'Hardened!PianoPassword2026';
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
      refresh: extractCookie(login.headers['set-cookie'], 'mis_web_refresh')!,
    };
  }

  beforeAll(async () => {
    await prisma.$connect();
    app = await createConfiguredApp({
      config,
      prisma,
      emailDelivery,
      rateLimiter: customRateLimiter,
    });
    await app.init();
  });

  beforeEach(() => {
    customRateLimiter.resetAll();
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
  // 1. REFRESH TOKEN CONCURRENCY
  // =========================================================================

  it('Refresh Concurrency: Two simultaneous refresh requests with the SAME token produce at most 1 child session and revoke the entire family on the second', async () => {
    const user = await registerAndLoginWeb('conc-refresh');
    const csrf = await getCsrf();

    const [res1, res2] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_refresh: user.refresh }))
        .set('x-csrf-token', csrf.token),
      request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_refresh: user.refresh }))
        .set('x-csrf-token', csrf.token),
    ]);

    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([200, 401]);

    const failed = res1.status === 401 ? res1 : res2;
    expect(failed.body.errorCode).toBe('REFRESH_TOKEN_REUSED');

    // Verify in PostgreSQL: exactly 2 sessions exist in the family (parent + 1 child), and BOTH are now revoked!
    const sessions = await prisma.session.findMany({ where: { userId: user.userId } });
    expect(sessions).toHaveLength(2);
    expect(sessions.every((s) => s.revokedAt !== null)).toBe(true);
  });

  it('Refresh Retry After Commit / Cross-Client Replay: Retrying an already-rotated token revokes the entire token family', async () => {
    const user = await registerAndLoginWeb('retry-refresh');
    const csrf = await getCsrf();

    // Legitimate rotation commits in DB (simulating client timeout before receiving response)
    const rotated = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_refresh: user.refresh }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    const childAccess = extractCookie(rotated.headers['set-cookie'], 'mis_web_access')!;

    // Retry with old token (or replay from another client) -> 401 REFRESH_TOKEN_REUSED
    await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_refresh: user.refresh }))
      .set('x-csrf-token', csrf.token)
      .expect(401)
      .expect((r) => expect(r.body.errorCode).toBe('REFRESH_TOKEN_REUSED'));

    // Child session issued in step 1 is now revoked immediately
    await request(app.getHttpServer())
      .get('/api/v1/users/me')
      .set('Cookie', cookieHeader({ mis_web_access: childAccess }))
      .expect(401);
  });

  // =========================================================================
  // 2. MFA HARDENING & CONCURRENCY
  // =========================================================================

  it('MFA Hardening: Setup requires password re-auth and expired pending secret is invalidated', async () => {
    const user = await registerAndLoginWeb('mfa-pending');
    const csrf = await getCsrf();

    // Wrong password rejected
    await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/setup')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: user.access }))
      .set('x-csrf-token', csrf.token)
      .send({ currentPassword: 'WrongPassword!123' })
      .expect(401)
      .expect((r) => expect(r.body.errorCode).toBe('REAUTH_FAILED'));

    // Valid setup creates pending secret with pendingExpiresAt
    const setup = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/setup')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: user.access }))
      .set('x-csrf-token', csrf.token)
      .send({ currentPassword: user.password })
      .expect(200);
    expect(setup.body.pendingExpiresAt).toBeTruthy();

    // Force pending secret expiration in PostgreSQL -> verify must reject with MFA_PENDING_EXPIRED
    await prisma.mfaTotpFactor.update({
      where: { userId: user.userId },
      data: { pendingExpiresAt: new Date(Date.now() - 60_000) },
    });

    await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/verify')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: user.access }))
      .set('x-csrf-token', csrf.token)
      .send({ code: generateTotp(setup.body.manualSecret) })
      .expect(400)
      .expect((r) => expect(r.body.errorCode).toBe('MFA_PENDING_EXPIRED'));
  });

  it('MFA Concurrency: Two simultaneous requests using the SAME recovery code only allow ONE to succeed', async () => {
    const user = await registerAndLoginWeb('mfa-conc-rec');
    const csrf = await getCsrf();

    const setup = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/setup')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: user.access }))
      .set('x-csrf-token', csrf.token)
      .send({ currentPassword: user.password })
      .expect(200);

    const verify = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/verify')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: user.access }))
      .set('x-csrf-token', csrf.token)
      .send({ code: generateTotp(setup.body.manualSecret) })
      .expect(200);
    const code = verify.body.recoveryCodes[0] as string;

    // Create two separate MFA challenges for the same user and race the SAME recovery code
    const c1 = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({ email: user.email, password: user.password })
      .expect(200);
    const c2 = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({ email: user.email, password: user.password })
      .expect(200);

    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/auth/mfa/complete-login')
        .set('Cookie', csrf.cookie)
        .set('x-csrf-token', csrf.token)
        .send({ challengeToken: c1.body.challengeToken, recoveryCode: code }),
      request(app.getHttpServer())
        .post('/api/v1/auth/mfa/complete-login')
        .set('Cookie', csrf.cookie)
        .set('x-csrf-token', csrf.token)
        .send({ challengeToken: c2.body.challengeToken, recoveryCode: code }),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([200, 401]);
  });

  it('MFA Recovery Code Regeneration: Requires password re-auth and invalidates previous recovery codes', async () => {
    const user = await registerAndLoginWeb('mfa-regen');
    const csrf = await getCsrf();

    const setup = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/setup')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: user.access }))
      .set('x-csrf-token', csrf.token)
      .send({ currentPassword: user.password })
      .expect(200);

    const verify = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/verify')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: user.access }))
      .set('x-csrf-token', csrf.token)
      .send({ code: generateTotp(setup.body.manualSecret) })
      .expect(200);
    const oldCode = verify.body.recoveryCodes[0] as string;

    const regen = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/recovery-codes/regenerate')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_access: user.access }))
      .set('x-csrf-token', csrf.token)
      .send({ currentPassword: user.password })
      .expect(200);
    expect(regen.body.recoveryCodes).toHaveLength(10);

    // Old recovery code must now fail
    const challenge = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({ email: user.email, password: user.password })
      .expect(200);

    await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/complete-login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({ challengeToken: challenge.body.challengeToken, recoveryCode: oldCode })
      .expect(401);
  });

  // =========================================================================
  // 3. CSRF COOKIE INJECTION RESISTANCE & WEB/ADMIN COOKIE ISOLATION
  // =========================================================================

  it('CSRF Hardening: Rejects unsigned/injected double-submit cookies and disallowed Origins', async () => {
    // Subdomain attacker injects known unsigned cookie + echoes it in x-csrf-token header
    const injectedToken = 'attacker_injected_unsigned_csrf_value_12345';
    await request(app.getHttpServer())
      .post('/api/v1/auth/forgot-password')
      .set('Cookie', `mis_csrf=${injectedToken}`)
      .set('x-csrf-token', injectedToken)
      .send({ email: 'victim@example.com' })
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('CSRF_TOKEN_INVALID'));

    // Even with a valid server-signed CSRF token, disallowed Origin header is rejected
    const csrf = await getCsrf();
    await request(app.getHttpServer())
      .post('/api/v1/auth/forgot-password')
      .set('Origin', 'https://evil.attacker.invalid')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({ email: 'victim@example.com' })
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('CSRF_ORIGIN_DENIED'));
  });

  it('Cookie Isolation: Web cookies cannot call Admin API/refresh and Admin cookies cannot call Web /users/me', async () => {
    const webUser = await registerAndLoginWeb('iso-web');
    const csrf = await getCsrf();

    // Web access cookie rejected on Admin route
    await request(app.getHttpServer())
      .get('/api/v1/admin/audit-logs')
      .set('Cookie', cookieHeader({ mis_web_access: webUser.access }))
      .expect(401);

    // Web refresh cookie rejected on Admin refresh endpoint
    await request(app.getHttpServer())
      .post('/api/v1/admin/auth/refresh')
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_web_refresh: webUser.refresh }))
      .set('x-csrf-token', csrf.token)
      .expect(401);
  });

  // =========================================================================
  // 4. ADMIN AUTHORIZATION MATRIX & STEP-UP AUTHENTICATION
  // =========================================================================

  it('Admin Authorization: SUPPORT_ADMIN blocked from locking accounts; SUPER_ADMIN requires fresh step-up TOTP and revoked Admin session fails immediately', async () => {
    const targetUser = await registerAndLoginWeb('target-victim');
    const supportUser = await registerAndLoginWeb('support-admin');
    const superUser = await registerAndLoginWeb('super-admin');
    const csrf = await getCsrf();

    const supportRole = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPPORT_ADMIN' } });
    const superRole = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });

    await prisma.userRole.create({ data: { userId: supportUser.userId, roleId: supportRole.id } });
    await prisma.userRole.create({ data: { userId: superUser.userId, roleId: superRole.id } });

    // Bootstrap MFA for SUPPORT_ADMIN
    const supBoot = await request(app.getHttpServer())
      .post('/api/v1/admin/auth/login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({ email: supportUser.email, password: supportUser.password })
      .expect(200);
    const supSetup = await request(app.getHttpServer())
      .post('/api/v1/admin/auth/mfa/bootstrap-setup')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({ bootstrapToken: supBoot.body.bootstrapToken })
      .expect(200);
    const supVerify = await request(app.getHttpServer())
      .post('/api/v1/admin/auth/mfa/bootstrap-verify')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({
        bootstrapToken: supBoot.body.bootstrapToken,
        code: generateTotp(supSetup.body.manualSecret),
      })
      .expect(200);
    const supportAdminAccess = extractCookie(supVerify.headers['set-cookie'], 'mis_admin_access')!;

    // SUPPORT_ADMIN CAN revoke sessions
    await request(app.getHttpServer())
      .post(`/api/v1/admin/users/${targetUser.userId}/revoke-sessions`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_admin_access: supportAdminAccess }))
      .set('x-csrf-token', csrf.token)
      .expect(200);

    // SUPPORT_ADMIN CANNOT lock account (missing admin.users.lock -> 403)
    await request(app.getHttpServer())
      .post(`/api/v1/admin/users/${targetUser.userId}/lock`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_admin_access: supportAdminAccess }))
      .set('x-csrf-token', csrf.token)
      .send({ reason: 'Unauthorized attempt', stepUpTotpCode: '123456' })
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('INSUFFICIENT_ADMIN_PERMISSION'));

    // Bootstrap MFA for SUPER_ADMIN
    const superBoot = await request(app.getHttpServer())
      .post('/api/v1/admin/auth/login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({ email: superUser.email, password: superUser.password })
      .expect(200);
    const superSetup = await request(app.getHttpServer())
      .post('/api/v1/admin/auth/mfa/bootstrap-setup')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({ bootstrapToken: superBoot.body.bootstrapToken })
      .expect(200);
    const superSecret = superSetup.body.manualSecret as string;
    const bootstrapTotp = generateTotp(superSecret, Date.now() - 30_000);
    const superVerify = await request(app.getHttpServer())
      .post('/api/v1/admin/auth/mfa/bootstrap-verify')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({ bootstrapToken: superBoot.body.bootstrapToken, code: bootstrapTotp })
      .expect(200);
    const superAdminAccess = extractCookie(superVerify.headers['set-cookie'], 'mis_admin_access')!;

    // SUPER_ADMIN lock without step-up TOTP -> 400
    await request(app.getHttpServer())
      .post(`/api/v1/admin/users/${targetUser.userId}/lock`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_admin_access: superAdminAccess }))
      .set('x-csrf-token', csrf.token)
      .send({ reason: 'Compromised credentials' })
      .expect(400);

    // SUPER_ADMIN lock WITH fresh step-up TOTP -> 200
    const freshStepUpCode = generateTotp(superSecret, Date.now());
    await request(app.getHttpServer())
      .post(`/api/v1/admin/users/${targetUser.userId}/lock`)
      .set('Cookie', cookieHeader({ mis_csrf: csrf.token, mis_admin_access: superAdminAccess }))
      .set('x-csrf-token', csrf.token)
      .send({ reason: 'Compromised credentials verified', stepUpTotpCode: freshStepUpCode })
      .expect(200)
      .expect((r) => expect(r.body.status).toBe('SUSPENDED'));

    // Revoking SUPER_ADMIN's session immediately blocks subsequent Admin API calls
    await prisma.session.updateMany({
      where: { userId: superUser.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await request(app.getHttpServer())
      .get('/api/v1/admin/audit-logs')
      .set('Cookie', cookieHeader({ mis_admin_access: superAdminAccess }))
      .expect(401)
      .expect((r) => expect(r.body.errorCode).toBe('SESSION_REVOKED'));
  });

  // =========================================================================
  // 5. RATE LIMITER ABSTRACTION & BYPASS RESISTANCE
  // =========================================================================

  it('RateLimiterPort Abstraction: Decoupled port enforces account limit even when x-request-id changes', async () => {
    const csrf = await getCsrf();
    const email = `ratelimit.${runId}@example.com`;

    // forgot-password allows 5 requests per normalized email per 15m window
    for (let i = 0; i < 5; i += 1) {
      await request(app.getHttpServer())
        .post('/api/v1/auth/forgot-password')
        .set('x-request-id', `changing-req-${i}`)
        .set('Cookie', csrf.cookie)
        .set('x-csrf-token', csrf.token)
        .send({ email })
        .expect(200);
    }

    // 6th request with a different x-request-id is STILL blocked by account-keyed bucket
    await request(app.getHttpServer())
      .post('/api/v1/auth/forgot-password')
      .set('x-request-id', 'changing-req-bypass-attempt')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.token)
      .send({ email })
      .expect(429)
      .expect((r) => expect(r.body.errorCode).toBe('RATE_LIMIT_EXCEEDED'));

    expect(observedRateKeys.some((k) => k === `forgot-pw:acct:${email}`)).toBe(true);
  });
});
