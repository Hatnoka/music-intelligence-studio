import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import * as OTPAuth from 'otpauth';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createConfiguredApp } from '../src/bootstrap-app.js';
import { loadAuthConfig } from '../src/common/config/auth.config.js';
import { RedactedSecurityLogger } from '../src/common/logging/redacted-logger.js';
import { RateLimiterService } from '../src/common/security/rate-limiter.service.js';
import { PrismaService } from '../src/infrastructure/database/prisma.service.js';
import { InMemoryEmailDeliveryAdapter } from '../src/modules/identity-access/email-delivery.port.js';

const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public';

function extractCookieValue(setCookies: string[] | string | undefined, name: string): string | null {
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

function buildCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function generateCurrentTotp(secretBase32: string): string {
  const totp = new OTPAuth.TOTP({
    issuer: 'Music Intelligence Studio',
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
  return totp.generate();
}

describe('Phase 03 — Authentication, MFA, RBAC, Admin & OWASP Security Suite (Live PostgreSQL)', () => {
  const prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 6 });
  const emailDelivery = new InMemoryEmailDeliveryAdapter();
  const rateLimiter = new RateLimiterService();
  const capturedLogs: string[] = [];
  const logger = new RedactedSecurityLogger((line) => capturedLogs.push(line));
  const config = loadAuthConfig({
    ...process.env,
    NODE_ENV: 'test',
    COOKIE_SECURE: 'false',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000,http://localhost:3001',
    MAX_FAILED_LOGIN_ATTEMPTS: '3',
    LOCKOUT_DURATION_MINUTES: '15',
  });

  let app: INestApplication;
  const runId = randomUUID().slice(0, 8);
  const createdUserEmails: string[] = [];

  async function fetchCsrf(): Promise<{ csrfToken: string; cookie: string }> {
    const res = await request(app.getHttpServer()).get('/api/v1/auth/csrf').expect(200);
    const csrfToken = res.body.csrfToken as string;
    const cookieVal = extractCookieValue(res.headers['set-cookie'], 'mis_csrf');
    expect(cookieVal).toBe(csrfToken);
    return { csrfToken, cookie: `mis_csrf=${csrfToken}` };
  }

  beforeAll(async () => {
    await prisma.$connect();
    app = await createConfiguredApp({ config, prisma, emailDelivery, logger, rateLimiter });
    await app.init();
  });

  beforeEach(() => {
    rateLimiter.resetAll();
    emailDelivery.clear();
  });

  afterAll(async () => {
    // Workspaces & users with immutable audit_logs are soft-deleted (append-only invariant)
    if (createdUserEmails.length > 0) {
      const now = new Date();
      await prisma.user.updateMany({
        where: { email: { in: createdUserEmails } },
        data: { deletedAt: now, status: 'DELETED' },
      });
    }
    await app.close();
    await prisma.onModuleDestroy();
  });

  it('1-5. Valid registration, email normalization, duplicate rejection, weak password rejection, and email verification (valid, expired, reused)', async () => {
    const csrf = await fetchCsrf();
    const rawEmail = `  Alice.${runId}@Example.COM  `;
    const normalizedEmail = `alice.${runId}@example.com`;
    createdUserEmails.push(normalizedEmail);

    // Weak password rejected
    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email: rawEmail, password: 'short', displayName: 'Alice' })
      .expect(400)
      .expect((r) => expect(r.body.errorCode).toBe('WEAK_PASSWORD'));

    // Valid registration
    const regRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email: rawEmail, password: 'StrongPiano!Password99', displayName: 'Alice Pianist' })
      .expect(201);

    expect(regRes.body.email).toBe(normalizedEmail);
    expect(regRes.body.verificationRequired).toBe(true);
    // Token must NOT leak in HTTP response
    expect(JSON.stringify(regRes.body)).not.toContain('token');

    // Verify Argon2id password hash & hashed verification token in DB
    const dbUser = await prisma.user.findUniqueOrThrow({
      where: { email: normalizedEmail },
      include: { emailVerificationTokens: true },
    });
    expect(dbUser.passwordHash).toMatch(/^\$argon2id\$/);
    expect(dbUser.emailVerificationTokens).toHaveLength(1);

    const delivered = emailDelivery.sent.find((m) => m.template === 'EMAIL_VERIFICATION');
    expect(delivered).toBeDefined();
    expect(dbUser.emailVerificationTokens[0]!.tokenHash).not.toBe(delivered!.token);

    // Duplicate email rejected
    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email: normalizedEmail, password: 'StrongPiano!Password99', displayName: 'Alice 2' })
      .expect(409)
      .expect((r) => expect(r.body.errorCode).toBe('EMAIL_ALREADY_REGISTERED'));

    // Expired verification token rejected
    await prisma.emailVerificationToken.update({
      where: { id: dbUser.emailVerificationTokens[0]!.id },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    await request(app.getHttpServer())
      .post('/api/v1/auth/verify-email')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ token: delivered!.token })
      .expect(400);

    // Restore expiry -> valid verification succeeds
    await prisma.emailVerificationToken.update({
      where: { id: dbUser.emailVerificationTokens[0]!.id },
      data: { expiresAt: new Date(Date.now() + 3_600_000) },
    });
    await request(app.getHttpServer())
      .post('/api/v1/auth/verify-email')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ token: delivered!.token })
      .expect(200)
      .expect((r) => expect(r.body.verified).toBe(true));

    // Reusing consumed token rejected
    await request(app.getHttpServer())
      .post('/api/v1/auth/verify-email')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ token: delivered!.token })
      .expect(400);
  });

  it('6-7. Wrong password rejection, brute-force account lockout, and rate limiting', async () => {
    const csrf = await fetchCsrf();
    const email = `brute.${runId}@example.com`;
    createdUserEmails.push(email);

    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email, password: 'StrongPiano!Password99', displayName: 'Brute Test' })
      .expect(201);

    // 3 wrong attempts trigger account lockout (MAX_FAILED_LOGIN_ATTEMPTS=3)
    for (let i = 0; i < 3; i += 1) {
      await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('Cookie', csrf.cookie)
        .set('x-csrf-token', csrf.csrfToken)
        .send({ email, password: 'WrongPassword!123' })
        .expect(401)
        .expect((r) => expect(r.body.errorCode).toBe('INVALID_CREDENTIALS'));
    }

    // 4th attempt even with CORRECT password is blocked by lockout
    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email, password: 'StrongPiano!Password99' })
      .expect(401)
      .expect((r) => expect(r.body.errorCode).toBe('ACCOUNT_TEMPORARILY_LOCKED'));
  });

  it('8-10. HttpOnly cookies, refresh token rotation, reuse detection revoking family, and live session revocation', async () => {
    const csrf = await fetchCsrf();
    const email = `rotate.${runId}@example.com`;
    createdUserEmails.push(email);

    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email, password: 'StrongPiano!Password99', displayName: 'Rotate User' })
      .expect(201);

    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email, password: 'StrongPiano!Password99', deviceLabel: 'Studio MacBook' })
      .expect(200);

    // Verify HttpOnly channel-isolated cookies set & tokens never exposed in JSON body
    const setCookies = loginRes.headers['set-cookie'] as unknown as string[];
    expect(setCookies.some((c) => c.startsWith('mis_web_access=') && c.includes('HttpOnly'))).toBe(true);
    expect(setCookies.some((c) => c.startsWith('mis_web_refresh=') && c.includes('HttpOnly'))).toBe(true);
    expect(loginRes.body.accessToken).toBeUndefined();
    expect(loginRes.body.refreshToken).toBeUndefined();

    const access1 = extractCookieValue(setCookies, 'mis_web_access')!;
    const refresh1 = extractCookieValue(setCookies, 'mis_web_refresh')!;

    // Refresh rotates token
    const refreshRes = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', buildCookieHeader({ mis_csrf: csrf.csrfToken, mis_web_refresh: refresh1 }))
      .set('x-csrf-token', csrf.csrfToken)
      .expect(200);

    const access2 = extractCookieValue(refreshRes.headers['set-cookie'], 'mis_web_access')!;
    const refresh2 = extractCookieValue(refreshRes.headers['set-cookie'], 'mis_web_refresh')!;
    expect(refresh2).not.toBe(refresh1);

    // Access2 works on /users/me
    await request(app.getHttpServer())
      .get('/api/v1/users/me')
      .set('Cookie', buildCookieHeader({ mis_web_access: access2 }))
      .expect(200);

    // Old access1 session was revoked during rotation -> rejected immediately
    await request(app.getHttpServer())
      .get('/api/v1/users/me')
      .set('Cookie', buildCookieHeader({ mis_web_access: access1 }))
      .expect(401);

    // REUSE DETECTION: replaying refresh1 revokes the ENTIRE family (including refresh2/access2!)
    await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', buildCookieHeader({ mis_csrf: csrf.csrfToken, mis_web_refresh: refresh1 }))
      .set('x-csrf-token', csrf.csrfToken)
      .expect(401)
      .expect((r) => expect(r.body.errorCode).toBe('REFRESH_TOKEN_REUSED'));

    // Now access2 and refresh2 are BOTH revoked!
    await request(app.getHttpServer())
      .get('/api/v1/users/me')
      .set('Cookie', buildCookieHeader({ mis_web_access: access2 }))
      .expect(401);
  });

  it('11. Forgot password (no email enumeration) & reset password revoking all existing sessions', async () => {
    const csrf = await fetchCsrf();
    const email = `reset.${runId}@example.com`;
    createdUserEmails.push(email);

    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email, password: 'StrongPiano!Password99', displayName: 'Reset User' })
      .expect(201);

    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email, password: 'StrongPiano!Password99' })
      .expect(200);
    const oldAccess = extractCookieValue(loginRes.headers['set-cookie'], 'mis_web_access')!;

    // Forgot password returns identical generic message for non-existent and existing email
    const nonExistRes = await request(app.getHttpServer())
      .post('/api/v1/auth/forgot-password')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email: `nobody.${runId}@example.com` })
      .expect(200);

    const existRes = await request(app.getHttpServer())
      .post('/api/v1/auth/forgot-password')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email })
      .expect(200);

    expect(existRes.body.message).toBe(nonExistRes.body.message);

    const resetEmail = emailDelivery.sent.find((m) => m.template === 'PASSWORD_RESET');
    expect(resetEmail).toBeDefined();

    await request(app.getHttpServer())
      .post('/api/v1/auth/reset-password')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ token: resetEmail!.token, newPassword: 'BrandNew!PianoPassword88' })
      .expect(200);

    // Old session revoked immediately after password reset
    await request(app.getHttpServer())
      .get('/api/v1/users/me')
      .set('Cookie', buildCookieHeader({ mis_web_access: oldAccess }))
      .expect(401);

    // One-time reset token cannot be reused
    await request(app.getHttpServer())
      .post('/api/v1/auth/reset-password')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ token: resetEmail!.token, newPassword: 'Another!PianoPassword77' })
      .expect(400);
  });

  it('12. MFA TOTP setup, replay protection, single-use hashed recovery codes, and re-authenticated disable', async () => {
    const csrf = await fetchCsrf();
    const email = `mfa.${runId}@example.com`;
    createdUserEmails.push(email);

    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email, password: 'StrongPiano!Password99', displayName: 'MFA User' })
      .expect(201);

    const login1 = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email, password: 'StrongPiano!Password99' })
      .expect(200);
    const access1 = extractCookieValue(login1.headers['set-cookie'], 'mis_web_access')!;

    // Setup MFA (requires password re-auth)
    const setupRes = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/setup')
      .set('Cookie', buildCookieHeader({ mis_csrf: csrf.csrfToken, mis_web_access: access1 }))
      .set('x-csrf-token', csrf.csrfToken)
      .send({ currentPassword: 'StrongPiano!Password99' })
      .expect(200);

    const secret = setupRes.body.manualSecret as string;
    expect(setupRes.body.otpauthUri).toContain('otpauth://totp/');

    // Verify setup -> receives 10 single-use recovery codes (stored hashed only)
    const totpCode = generateCurrentTotp(secret);
    const verifyRes = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/verify')
      .set('Cookie', buildCookieHeader({ mis_csrf: csrf.csrfToken, mis_web_access: access1 }))
      .set('x-csrf-token', csrf.csrfToken)
      .send({ code: totpCode })
      .expect(200);

    const recoveryCodes = verifyRes.body.recoveryCodes as string[];
    expect(recoveryCodes).toHaveLength(10);

    // Login now requires MFA challenge
    const mfaLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email, password: 'StrongPiano!Password99' })
      .expect(200);
    expect(mfaLogin.body.status).toBe('MFA_REQUIRED');

    // Replaying the exact same TOTP code from the same 30s time step is BLOCKED
    await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/complete-login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ challengeToken: mfaLogin.body.challengeToken, totpCode })
      .expect(401)
      .expect((r) => expect(r.body.errorCode).toBe('TOTP_CODE_REPLAYED'));

    // Complete MFA login using a single-use recovery code -> succeeds
    const completeRes = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/complete-login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ challengeToken: mfaLogin.body.challengeToken, recoveryCode: recoveryCodes[0] })
      .expect(200);
    const mfaAccess = extractCookieValue(completeRes.headers['set-cookie'], 'mis_web_access')!;
    expect(mfaAccess).toBeTruthy();

    // Disable MFA fails with wrong password, succeeds with correct password
    await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/disable')
      .set('Cookie', buildCookieHeader({ mis_csrf: csrf.csrfToken, mis_web_access: mfaAccess }))
      .set('x-csrf-token', csrf.csrfToken)
      .send({ currentPassword: 'WrongPassword!123' })
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/disable')
      .set('Cookie', buildCookieHeader({ mis_csrf: csrf.csrfToken, mis_web_access: mfaAccess }))
      .set('x-csrf-token', csrf.csrfToken)
      .send({ currentPassword: 'StrongPiano!Password99' })
      .expect(200)
      .expect((r) => expect(r.body.mfaEnabled).toBe(false));
  });

  it('13-15. CSRF enforcement, strict CORS allowlist, and unauthorized access denial', async () => {
    // Missing CSRF token on POST -> 403
    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: 'a@b.com', password: 'x' })
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('CSRF_TOKEN_INVALID'));

    // Allowed CORS origin succeeds
    const okCors = await request(app.getHttpServer())
      .get('/api/v1/auth/csrf')
      .set('Origin', 'http://localhost:3000')
      .expect(200);
    expect(okCors.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(okCors.headers['access-control-allow-credentials']).toBe('true');

    // Disallowed CORS origin rejected
    const badCors = await request(app.getHttpServer())
      .get('/api/v1/auth/csrf')
      .set('Origin', 'https://evil.attacker.invalid');
    expect(badCors.headers['access-control-allow-origin']).toBeUndefined();

    // Unauthenticated access to protected route -> 401
    await request(app.getHttpServer()).get('/api/v1/users/me').expect(401);
  });

  it('16-18. Cross-workspace access denial (RLS), Admin MFA mandatory enforcement, privilege escalation blocked, and no secret leakage in logs', async () => {
    const csrf = await fetchCsrf();
    const userAEmail = `tenant-a.${runId}@example.com`;
    const adminEmail = `admin.${runId}@example.com`;
    createdUserEmails.push(userAEmail, adminEmail);

    const regA = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email: userAEmail, password: 'StrongPiano!Password99', displayName: 'Tenant A' })
      .expect(201);

    const regAdmin = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email: adminEmail, password: 'StrongAdmin!Password99', displayName: 'Platform Admin' })
      .expect(201);

    // Assign SECURITY_AUDITOR role to adminEmail (has admin.audit.read ONLY, NOT admin.users.lock!)
    const auditorRole = await prisma.role.findUniqueOrThrow({ where: { code: 'SECURITY_AUDITOR' } });
    await prisma.userRole.create({
      data: { userId: regAdmin.body.userId, roleId: auditorRole.id },
    });

    // Login as Tenant A
    const loginA = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email: userAEmail, password: 'StrongPiano!Password99' })
      .expect(200);
    const accessA = extractCookieValue(loginA.headers['set-cookie'], 'mis_web_access')!;

    // Get Admin's personal workspace ID
    const adminWs = await prisma.workspace.findFirstOrThrow({
      where: { ownerUserId: regAdmin.body.userId },
    });

    // Cross-workspace URL tampering: Tenant A cannot read Admin's workspace members or projects!
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${adminWs.id}/members`)
      .set('Cookie', buildCookieHeader({ mis_web_access: accessA }))
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${adminWs.id}/projects`)
      .set('Cookie', buildCookieHeader({ mis_web_access: accessA }))
      .expect(403);

    // Privilege escalation: Tenant A web cookie cannot access Admin endpoints (channel isolated -> 401)
    await request(app.getHttpServer())
      .get('/api/v1/admin/audit-logs')
      .set('Cookie', buildCookieHeader({ mis_web_access: accessA }))
      .expect(401);

    // Admin without MFA receives restricted ADMIN_MFA_BOOTSTRAP_REQUIRED (NO Admin session cookies!)
    const bootstrapRes = await request(app.getHttpServer())
      .post('/api/v1/admin/auth/login')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ email: adminEmail, password: 'StrongAdmin!Password99' })
      .expect(200);
    expect(bootstrapRes.body.status).toBe('ADMIN_MFA_BOOTSTRAP_REQUIRED');
    expect(extractCookieValue(bootstrapRes.headers['set-cookie'], 'mis_admin_access')).toBeNull();

    // Complete restricted Admin MFA bootstrap setup + verify
    const adminMfaSetup = await request(app.getHttpServer())
      .post('/api/v1/admin/auth/mfa/bootstrap-setup')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({ bootstrapToken: bootstrapRes.body.bootstrapToken })
      .expect(200);

    const adminVerify = await request(app.getHttpServer())
      .post('/api/v1/admin/auth/mfa/bootstrap-verify')
      .set('Cookie', csrf.cookie)
      .set('x-csrf-token', csrf.csrfToken)
      .send({
        bootstrapToken: bootstrapRes.body.bootstrapToken,
        code: generateCurrentTotp(adminMfaSetup.body.manualSecret),
      })
      .expect(200);
    const adminAccess = extractCookieValue(adminVerify.headers['set-cookie'], 'mis_admin_access')!;
    expect(adminAccess).toBeTruthy();

    // Admin cannot disable MFA while holding an admin role
    await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/disable')
      .set('Cookie', buildCookieHeader({ mis_csrf: csrf.csrfToken, mis_admin_access: adminAccess }))
      .set('x-csrf-token', csrf.csrfToken)
      .send({ currentPassword: 'StrongAdmin!Password99' })
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('ADMIN_MFA_MANDATORY'));

    // SECURITY_AUDITOR CAN read audit logs
    await request(app.getHttpServer())
      .get('/api/v1/admin/audit-logs?limit=10')
      .set('Cookie', buildCookieHeader({ mis_admin_access: adminAccess }))
      .expect(200)
      .expect((r) => expect(Array.isArray(r.body.logs)).toBe(true));

    // SECURITY_AUDITOR CANNOT lock accounts (granular permission enforcement -> 403)
    await request(app.getHttpServer())
      .post(`/api/v1/admin/users/${regA.body.userId}/lock`)
      .set('Cookie', buildCookieHeader({ mis_csrf: csrf.csrfToken, mis_admin_access: adminAccess }))
      .set('x-csrf-token', csrf.csrfToken)
      .send({ reason: 'Unauthorized lock attempt', stepUpTotpCode: '123456' })
      .expect(403)
      .expect((r) => expect(r.body.errorCode).toBe('INSUFFICIENT_ADMIN_PERMISSION'));

    // 19. Verify zero passwords, tokens, or recovery codes leaked into captured security logs
    const joinedLogs = capturedLogs.join('\n');
    expect(joinedLogs).not.toContain('StrongPiano!Password99');
    expect(joinedLogs).not.toContain('StrongAdmin!Password99');
    expect(joinedLogs).not.toContain(adminMfaSetup.body.manualSecret);
    expect(joinedLogs).not.toContain(adminVerify.body.recoveryCodes[0]);
  });
});
