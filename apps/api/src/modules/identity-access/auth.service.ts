import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  AuthChannel,
  MfaChallengePurpose,
  UserStatus,
  WorkspaceMemberRole,
  WorkspaceType,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { AuthConfig } from '../../common/config/auth.config.js';
import { RedactedSecurityLogger } from '../../common/logging/redacted-logger.js';
import type { RateLimiterPort } from '../../common/security/rate-limiter.service.js';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { AuditLogService } from '../audit-governance/audit-log.service.js';
import { CryptoService } from './crypto.service.js';
import type { EmailDeliveryPort } from './email-delivery.port.js';
import { AUTH_CONFIG_TOKEN, EMAIL_DELIVERY_TOKEN, RATE_LIMITER_TOKEN } from './tokens.js';

export interface RequestMeta {
  requestId: string;
  ip?: string;
  userAgent?: string;
  deviceLabel?: string;
}

export interface IssuedAuthTokens {
  accessToken: string;
  refreshToken: string;
  sessionId: string;
  authChannel: AuthChannel;
  refreshMaxAgeMs: number;
  accessMaxAgeMs: number;
}

export type LoginResult =
  | {
      status: 'AUTHENTICATED';
      tokens: IssuedAuthTokens;
      user: {
        id: string;
        email: string;
        displayName: string;
        emailVerified: boolean;
        mfaEnabled: boolean;
      };
    }
  | {
      status: 'MFA_REQUIRED';
      challengeToken: string;
      expiresAt: string;
    }
  | {
      status: 'ADMIN_MFA_BOOTSTRAP_REQUIRED';
      bootstrapToken: string;
      expiresAt: string;
    };

interface LockedSessionRow {
  id: string;
  user_id: string;
  auth_channel: AuthChannel;
  token_family_id: string;
  revoked_at: Date | null;
  replaced_by_session_id: string | null;
  expires_at: Date;
  mfa_verified_at: Date | null;
  device_label: string | null;
  user_agent: string | null;
}

interface LockedMfaFactorRow {
  id: string;
  user_id: string;
  secret_ciphertext: string;
  pending_expires_at: Date | null;
  verified_at: Date | null;
  last_used_time_step: bigint | null;
}

const ADMIN_ROLE_CODES = new Set(['SUPER_ADMIN', 'SUPPORT_ADMIN', 'SECURITY_AUDITOR']);
const MFA_PENDING_TTL_MS = 15 * 60_000;
const ADMIN_BOOTSTRAP_TTL_MS = 10 * 60_000;

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthConfig,
    @Inject(RATE_LIMITER_TOKEN) private readonly rateLimiter: RateLimiterPort,
    private readonly auditLog: AuditLogService,
    @Inject(EMAIL_DELIVERY_TOKEN) private readonly emailDelivery: EmailDeliveryPort,
    private readonly logger: RedactedSecurityLogger,
  ) {}

  private extractDeviceLabel(meta: RequestMeta): string {
    if (meta.deviceLabel && meta.deviceLabel.trim().length > 0) {
      return meta.deviceLabel.trim().slice(0, 120);
    }
    const ua = (meta.userAgent ?? '').toLowerCase();
    if (ua.includes('edg/')) return 'Microsoft Edge';
    if (ua.includes('chrome/')) return 'Google Chrome';
    if (ua.includes('firefox/')) return 'Mozilla Firefox';
    if (ua.includes('safari/') && !ua.includes('chrome/')) return 'Apple Safari';
    return 'Unknown Browser';
  }

  private async createSessionAndTokens(params: {
    userId: string;
    authChannel: AuthChannel;
    tokenFamilyId?: string;
    mfaVerifiedAt: Date | null;
    meta: RequestMeta;
  }): Promise<IssuedAuthTokens> {
    const rawRefreshToken = this.crypto.generateOpaqueToken(40);
    const refreshTokenHash = this.crypto.sha256Hex(rawRefreshToken);
    const tokenFamilyId = params.tokenFamilyId ?? randomUUID();

    const refreshMaxAgeMs =
      params.authChannel === AuthChannel.ADMIN
        ? this.config.adminRefreshTokenTtlHours * 3600 * 1000
        : this.config.refreshTokenTtlDays * 24 * 3600 * 1000;

    const accessMaxAgeMs =
      (params.authChannel === AuthChannel.ADMIN
        ? this.config.adminAccessTokenTtlSec
        : this.config.webAccessTokenTtlSec) * 1000;

    const expiresAt = new Date(Date.now() + refreshMaxAgeMs);

    const session = await this.prisma.session.create({
      data: {
        userId: params.userId,
        authChannel: params.authChannel,
        tokenFamilyId,
        refreshTokenHash,
        deviceLabel: this.extractDeviceLabel(params.meta),
        ipHash: this.crypto.hashIp(params.meta.ip),
        userAgent: params.meta.userAgent ? params.meta.userAgent.slice(0, 256) : null,
        mfaVerifiedAt: params.mfaVerifiedAt,
        expiresAt,
      },
    });

    const accessToken = await this.crypto.signAccessToken({
      sub: params.userId,
      sid: session.id,
      ch: params.authChannel,
      mfa: params.mfaVerifiedAt !== null,
    });

    return {
      accessToken,
      refreshToken: rawRefreshToken,
      sessionId: session.id,
      authChannel: params.authChannel,
      refreshMaxAgeMs,
      accessMaxAgeMs,
    };
  }

  async register(
    input: { email: string; password: string; displayName: string },
    meta: RequestMeta,
  ): Promise<{ userId: string; email: string; verificationRequired: true }> {
    const email = this.crypto.normalizeEmail(input.email);
    const ipKey = meta.ip ?? 'unknown';

    await this.rateLimiter.consume(`register:ip:${ipKey}`, {
      windowMs: 15 * 60_000,
      maxRequests: 10,
    });
    await this.rateLimiter.consume(`register:email:${email}`, {
      windowMs: 60 * 60_000,
      maxRequests: 3,
    });

    this.crypto.validatePasswordPolicy(input.password);

    const existing = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true },
    });

    if (existing) {
      throw new ConflictException({
        errorCode: 'EMAIL_ALREADY_REGISTERED',
        message: 'An account with this email already exists.',
      });
    }

    const passwordHash = await this.crypto.hashPassword(input.password);
    const rawVerifyToken = this.crypto.generateOpaqueToken(32);
    const tokenHash = this.crypto.sha256Hex(rawVerifyToken);
    const expiresAt = new Date(Date.now() + this.config.emailVerifyTtlMinutes * 60_000);
    const slugSuffix = randomUUID().slice(0, 8);

    const user = await this.prisma.$transaction(async (tx) => {
      const createdUser = await tx.user.create({
        data: {
          email,
          passwordHash,
          status: UserStatus.ACTIVE,
          profile: {
            create: {
              displayName: input.displayName.trim().slice(0, 120),
            },
          },
          emailVerificationTokens: {
            create: {
              tokenHash,
              expiresAt,
            },
          },
        },
        select: { id: true, email: true },
      });

      const workspace = await tx.workspace.create({
        data: {
          name: `${input.displayName.trim().slice(0, 80)}'s Workspace`,
          slug: `personal-${slugSuffix}`,
          type: WorkspaceType.PERSONAL,
          ownerUserId: createdUser.id,
          members: {
            create: {
              userId: createdUser.id,
              role: WorkspaceMemberRole.OWNER,
            },
          },
        },
        select: { id: true },
      });

      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspace.id}, true)`;
      await tx.creditAccount.create({
        data: { workspaceId: workspace.id },
      });

      await this.auditLog.record(
        {
          workspaceId: workspace.id,
          actorUserId: createdUser.id,
          actorRole: 'USER',
          action: 'AUTH_REGISTER',
          resourceType: 'USER',
          resourceId: createdUser.id,
          requestId: meta.requestId,
          ipAddress: meta.ip,
          userAgent: meta.userAgent,
          metadata: { emailNormalized: email },
        },
        tx,
      );

      return createdUser;
    });

    await this.emailDelivery.send({
      to: email,
      template: 'EMAIL_VERIFICATION',
      token: rawVerifyToken,
      expiresAt,
    });

    this.logger.log({
      level: 'info',
      event: 'auth.register.success',
      requestId: meta.requestId,
      actorUserId: user.id,
    });

    return {
      userId: user.id,
      email: user.email,
      verificationRequired: true,
    };
  }

  async verifyEmail(rawToken: string, meta: RequestMeta): Promise<{ verified: true }> {
    const ipKey = meta.ip ?? 'unknown';
    await this.rateLimiter.consume(`verify-email:ip:${ipKey}`, {
      windowMs: 15 * 60_000,
      maxRequests: 20,
    });

    const tokenHash = this.crypto.sha256Hex(rawToken.trim());
    const record = await this.prisma.emailVerificationToken.findUnique({
      where: { tokenHash },
      select: { id: true, userId: true, expiresAt: true, consumedAt: true },
    });

    if (!record || record.consumedAt !== null || record.expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException({
        errorCode: 'INVALID_OR_EXPIRED_VERIFICATION_TOKEN',
        message: 'Email verification link is invalid or has expired.',
      });
    }

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.emailVerificationToken.updateMany({
        where: { id: record.id, consumedAt: null },
        data: { consumedAt: now },
      });
      if (updated.count !== 1) {
        throw new BadRequestException({
          errorCode: 'INVALID_OR_EXPIRED_VERIFICATION_TOKEN',
          message: 'Email verification link has already been used.',
        });
      }

      await tx.user.update({
        where: { id: record.userId },
        data: { emailVerifiedAt: now },
      });

      await this.auditLog.record(
        {
          actorUserId: record.userId,
          actorRole: 'USER',
          action: 'AUTH_EMAIL_VERIFIED',
          resourceType: 'USER',
          resourceId: record.userId,
          requestId: meta.requestId,
          ipAddress: meta.ip,
          userAgent: meta.userAgent,
        },
        tx,
      );
    });

    return { verified: true };
  }

  async login(
    input: { email: string; password: string; channel: AuthChannel },
    meta: RequestMeta,
  ): Promise<LoginResult> {
    const email = this.crypto.normalizeEmail(input.email);
    const ipKey = meta.ip ?? 'unknown';

    await this.rateLimiter.consume(`login:ip:${ipKey}`, {
      windowMs: 15 * 60_000,
      maxRequests: 25,
    });
    await this.rateLimiter.consume(`login:acct:${email}`, {
      windowMs: 15 * 60_000,
      maxRequests: 10,
    });

    const user = await this.prisma.user.findUnique({
      where: { email },
      include: {
        profile: true,
        userRoles: { include: { role: true } },
      },
    });

    if (!user || !user.passwordHash || user.deletedAt !== null) {
      await this.crypto.verifyDummyPassword(input.password);
      throw new UnauthorizedException({
        errorCode: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password.',
      });
    }

    if (user.status !== UserStatus.ACTIVE) {
      await this.crypto.verifyDummyPassword(input.password);
      throw new ForbiddenException({
        errorCode: 'ACCOUNT_DISABLED',
        message: 'This account is not active.',
      });
    }

    if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
      throw new UnauthorizedException({
        errorCode: 'ACCOUNT_TEMPORARILY_LOCKED',
        message: 'Account temporarily locked due to repeated failed sign-in attempts.',
      });
    }

    const passwordValid = await this.crypto.verifyPassword(user.passwordHash, input.password);
    if (!passwordValid) {
      const nextAttempts = user.failedLoginAttempts + 1;
      const shouldLock = nextAttempts >= this.config.maxFailedLoginAttempts;
      const lockedUntil = shouldLock
        ? new Date(Date.now() + this.config.lockoutDurationMinutes * 60_000)
        : null;

      await this.prisma.user.update({
        where: { id: user.id },
        data: {
          failedLoginAttempts: nextAttempts,
          lockedUntil,
        },
      });

      await this.auditLog.record({
        actorUserId: user.id,
        actorRole: 'USER',
        action: shouldLock ? 'AUTH_LOGIN_LOCKED' : 'AUTH_LOGIN_FAILED',
        resourceType: 'USER',
        resourceId: user.id,
        requestId: meta.requestId,
        ipAddress: meta.ip,
        userAgent: meta.userAgent,
        metadata: { channel: input.channel, failedAttempts: nextAttempts },
      });

      throw new UnauthorizedException({
        errorCode: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password.',
      });
    }

    const roleCodes = user.userRoles.map((ur) => ur.role.code);
    const hasAdminRole = roleCodes.some((c) => ADMIN_ROLE_CODES.has(c));

    // Reset lockout counters upon valid primary credentials
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        failedLoginAttempts: 0,
        lockedUntil: null,
      },
    });

    if (input.channel === AuthChannel.ADMIN) {
      if (!hasAdminRole) {
        await this.auditLog.record({
          actorUserId: user.id,
          actorRole: 'USER',
          action: 'ADMIN_LOGIN_DENIED_NO_ROLE',
          resourceType: 'ADMIN_AUTH',
          resourceId: user.id,
          requestId: meta.requestId,
          ipAddress: meta.ip,
          userAgent: meta.userAgent,
        });
        throw new ForbiddenException({
          errorCode: 'ADMIN_ACCESS_DENIED',
          message: 'Administrative privileges are required.',
        });
      }

      // Restricted Admin MFA Bootstrap: never grants an Admin session before MFA is verified
      if (!user.mfaEnabled) {
        const bootstrapToken = this.crypto.generateOpaqueToken(32);
        const tokenHash = this.crypto.sha256Hex(bootstrapToken);
        const expiresAt = new Date(Date.now() + ADMIN_BOOTSTRAP_TTL_MS);

        await this.prisma.mfaChallenge.create({
          data: {
            userId: user.id,
            authChannel: AuthChannel.ADMIN,
            purpose: MfaChallengePurpose.ADMIN_MFA_BOOTSTRAP,
            tokenHash,
            expiresAt,
          },
        });

        await this.auditLog.record({
          actorUserId: user.id,
          actorRole: roleCodes.join(','),
          action: 'ADMIN_MFA_BOOTSTRAP_ISSUED',
          resourceType: 'ADMIN_AUTH',
          resourceId: user.id,
          requestId: meta.requestId,
          ipAddress: meta.ip,
          userAgent: meta.userAgent,
        });

        return {
          status: 'ADMIN_MFA_BOOTSTRAP_REQUIRED',
          bootstrapToken,
          expiresAt: expiresAt.toISOString(),
        };
      }
    }

    if (user.mfaEnabled) {
      const challengeToken = this.crypto.generateOpaqueToken(32);
      const tokenHash = this.crypto.sha256Hex(challengeToken);
      const expiresAt = new Date(Date.now() + this.config.mfaChallengeTtlMinutes * 60_000);

      await this.prisma.mfaChallenge.create({
        data: {
          userId: user.id,
          authChannel: input.channel,
          purpose: MfaChallengePurpose.LOGIN_VERIFY,
          tokenHash,
          expiresAt,
        },
      });

      return {
        status: 'MFA_REQUIRED',
        challengeToken,
        expiresAt: expiresAt.toISOString(),
      };
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    const tokens = await this.createSessionAndTokens({
      userId: user.id,
      authChannel: input.channel,
      mfaVerifiedAt: null,
      meta,
    });

    await this.auditLog.record({
      actorUserId: user.id,
      actorRole: hasAdminRole ? roleCodes.join(',') : 'USER',
      action: 'AUTH_LOGIN_SUCCESS',
      resourceType: 'SESSION',
      resourceId: tokens.sessionId,
      requestId: meta.requestId,
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
      metadata: { channel: input.channel, mfaUsed: false },
    });

    return {
      status: 'AUTHENTICATED',
      tokens,
      user: {
        id: user.id,
        email: user.email,
        displayName: user.profile?.displayName ?? user.email,
        emailVerified: user.emailVerifiedAt !== null,
        mfaEnabled: user.mfaEnabled,
      },
    };
  }

  /**
   * Transaction-safe TOTP anti-replay & single-use recovery code verification.
   * Uses row-level `FOR UPDATE` locking on `mfa_totp_factors` and atomic conditional
   * `UPDATE ... WHERE used_at IS NULL` on `mfa_recovery_codes` so concurrent requests
   * using the same TOTP or recovery code can NEVER both succeed.
   */
  async completeMfaLogin(
    input: { challengeToken: string; totpCode?: string; recoveryCode?: string },
    meta: RequestMeta,
  ): Promise<Extract<LoginResult, { status: 'AUTHENTICATED' }>> {
    const ipKey = meta.ip ?? 'unknown';
    await this.rateLimiter.consume(`mfa-login:ip:${ipKey}`, {
      windowMs: 10 * 60_000,
      maxRequests: 15,
    });

    const tokenHash = this.crypto.sha256Hex(input.challengeToken.trim());

    const verified = await this.prisma.$transaction(async (tx) => {
      const challenge = await tx.mfaChallenge.findUnique({
        where: { tokenHash },
        include: {
          user: {
            include: {
              profile: true,
              userRoles: { include: { role: true } },
            },
          },
        },
      });

      if (
        !challenge ||
        challenge.purpose !== MfaChallengePurpose.LOGIN_VERIFY ||
        challenge.consumedAt !== null ||
        challenge.expiresAt.getTime() <= Date.now()
      ) {
        throw new UnauthorizedException({
          errorCode: 'INVALID_MFA_CHALLENGE',
          message: 'MFA challenge is invalid or has expired.',
        });
      }

      const user = challenge.user;
      if (user.status !== UserStatus.ACTIVE || !user.mfaEnabled) {
        throw new UnauthorizedException({
          errorCode: 'MFA_NOT_ACTIVE',
          message: 'MFA is not active for this account.',
        });
      }

      let methodUsed: 'TOTP' | 'RECOVERY_CODE' = 'TOTP';

      if (input.totpCode) {
        const factors = await tx.$queryRaw<LockedMfaFactorRow[]>`
          SELECT id, user_id, secret_ciphertext, pending_expires_at, verified_at, last_used_time_step
          FROM mfa_totp_factors
          WHERE user_id = ${user.id}::uuid
          FOR UPDATE
        `;
        const factor = factors[0];
        if (!factor || !factor.verified_at) {
          throw new UnauthorizedException({
            errorCode: 'MFA_NOT_ACTIVE',
            message: 'MFA setup has not been verified.',
          });
        }

        const secret = this.crypto.decryptSecret(factor.secret_ciphertext);
        const matchedStep = this.crypto.verifyTotpCode(secret, input.totpCode);
        if (matchedStep === null) {
          throw new UnauthorizedException({
            errorCode: 'INVALID_MFA_CODE',
            message: 'Invalid authentication code.',
          });
        }

        if (
          factor.last_used_time_step !== null &&
          matchedStep <= BigInt(factor.last_used_time_step)
        ) {
          throw new UnauthorizedException({
            errorCode: 'TOTP_CODE_REPLAYED',
            message: 'This authentication code has already been used. Wait for the next code.',
          });
        }

        await tx.mfaTotpFactor.update({
          where: { id: factor.id },
          data: { lastUsedTimeStep: matchedStep },
        });
      } else if (input.recoveryCode) {
        methodUsed = 'RECOVERY_CODE';
        const codeHash = this.crypto.sha256Hex(
          this.crypto.normalizeRecoveryCode(input.recoveryCode),
        );
        const consumed = await tx.mfaRecoveryCode.updateMany({
          where: { userId: user.id, codeHash, usedAt: null },
          data: { usedAt: new Date() },
        });
        if (consumed.count !== 1) {
          throw new UnauthorizedException({
            errorCode: 'INVALID_RECOVERY_CODE',
            message: 'Invalid or already used recovery code.',
          });
        }
      } else {
        throw new BadRequestException({
          errorCode: 'MFA_CODE_REQUIRED',
          message: 'Provide either a TOTP code or a recovery code.',
        });
      }

      const now = new Date();
      const consumedChallenge = await tx.mfaChallenge.updateMany({
        where: { id: challenge.id, consumedAt: null },
        data: { consumedAt: now },
      });
      if (consumedChallenge.count !== 1) {
        throw new UnauthorizedException({
          errorCode: 'INVALID_MFA_CHALLENGE',
          message: 'MFA challenge has already been consumed.',
        });
      }

      await tx.user.update({
        where: { id: user.id },
        data: { lastLoginAt: now },
      });

      return { user, channel: challenge.authChannel, methodUsed, now };
    });

    const tokens = await this.createSessionAndTokens({
      userId: verified.user.id,
      authChannel: verified.channel,
      mfaVerifiedAt: verified.now,
      meta,
    });

    const roles = verified.user.userRoles.map((r) => r.role.code).join(',') || 'USER';
    await this.auditLog.record({
      actorUserId: verified.user.id,
      actorRole: roles,
      action: 'AUTH_MFA_LOGIN_SUCCESS',
      resourceType: 'SESSION',
      resourceId: tokens.sessionId,
      requestId: meta.requestId,
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
      metadata: { channel: verified.channel, method: verified.methodUsed },
    });

    return {
      status: 'AUTHENTICATED',
      tokens,
      user: {
        id: verified.user.id,
        email: verified.user.email,
        displayName: verified.user.profile?.displayName ?? verified.user.email,
        emailVerified: verified.user.emailVerifiedAt !== null,
        mfaEnabled: verified.user.mfaEnabled,
      },
    };
  }

  /**
   * Restricted Admin MFA Bootstrap — Step 1: generates pending encrypted TOTP secret
   * using ONLY a valid `ADMIN_MFA_BOOTSTRAP` challenge token (no Admin session issued).
   */
  async adminBootstrapMfaSetup(
    bootstrapToken: string,
    meta: RequestMeta,
  ): Promise<{ otpauthUri: string; manualSecret: string; pendingExpiresAt: string }> {
    const tokenHash = this.crypto.sha256Hex(bootstrapToken.trim());
    const challenge = await this.prisma.mfaChallenge.findUnique({
      where: { tokenHash },
      include: { user: { select: { id: true, email: true, mfaEnabled: true } } },
    });

    if (
      !challenge ||
      challenge.purpose !== MfaChallengePurpose.ADMIN_MFA_BOOTSTRAP ||
      challenge.consumedAt !== null ||
      challenge.expiresAt.getTime() <= Date.now()
    ) {
      throw new UnauthorizedException({
        errorCode: 'INVALID_BOOTSTRAP_TOKEN',
        message: 'Admin MFA bootstrap token is invalid or has expired.',
      });
    }

    if (challenge.user.mfaEnabled) {
      throw new ConflictException({
        errorCode: 'MFA_ALREADY_ENABLED',
        message: 'MFA is already enabled.',
      });
    }

    const base32Secret = this.crypto.generateTotpSecret();
    const secretCiphertext = this.crypto.encryptSecret(base32Secret);
    const otpauthUri = this.crypto.buildTotpUri(challenge.user.email, base32Secret);
    const pendingExpiresAt = new Date(Date.now() + MFA_PENDING_TTL_MS);

    await this.prisma.mfaTotpFactor.upsert({
      where: { userId: challenge.user.id },
      create: {
        userId: challenge.user.id,
        secretCiphertext,
        pendingExpiresAt,
        verifiedAt: null,
      },
      update: {
        secretCiphertext,
        pendingExpiresAt,
        verifiedAt: null,
        lastUsedTimeStep: null,
      },
    });

    await this.auditLog.record({
      actorUserId: challenge.user.id,
      actorRole: 'ADMIN_BOOTSTRAP',
      action: 'ADMIN_MFA_BOOTSTRAP_SETUP',
      resourceType: 'MFA',
      resourceId: challenge.user.id,
      requestId: meta.requestId,
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
    });

    return {
      otpauthUri,
      manualSecret: base32Secret,
      pendingExpiresAt: pendingExpiresAt.toISOString(),
    };
  }

  /**
   * Restricted Admin MFA Bootstrap — Step 2: verifies initial TOTP code, enables MFA,
   * stores hashed recovery codes, consumes bootstrap token, and issues the first
   * MFA-verified ADMIN session.
   */
  async adminBootstrapMfaVerify(
    input: { bootstrapToken: string; code: string },
    meta: RequestMeta,
  ): Promise<{
    tokens: IssuedAuthTokens;
    recoveryCodes: string[];
    user: { id: string; email: string; displayName: string; mfaEnabled: true };
  }> {
    const tokenHash = this.crypto.sha256Hex(input.bootstrapToken.trim());

    const result = await this.prisma.$transaction(async (tx) => {
      const challenge = await tx.mfaChallenge.findUnique({
        where: { tokenHash },
        include: {
          user: {
            include: { profile: true, userRoles: { include: { role: true } } },
          },
        },
      });

      if (
        !challenge ||
        challenge.purpose !== MfaChallengePurpose.ADMIN_MFA_BOOTSTRAP ||
        challenge.consumedAt !== null ||
        challenge.expiresAt.getTime() <= Date.now()
      ) {
        throw new UnauthorizedException({
          errorCode: 'INVALID_BOOTSTRAP_TOKEN',
          message: 'Admin MFA bootstrap token is invalid or has expired.',
        });
      }

      const factors = await tx.$queryRaw<LockedMfaFactorRow[]>`
        SELECT id, user_id, secret_ciphertext, pending_expires_at, verified_at, last_used_time_step
        FROM mfa_totp_factors
        WHERE user_id = ${challenge.userId}::uuid
        FOR UPDATE
      `;
      const factor = factors[0];
      if (!factor || factor.verified_at !== null) {
        throw new BadRequestException({
          errorCode: 'MFA_SETUP_NOT_STARTED',
          message: 'Initiate Admin MFA bootstrap setup first.',
        });
      }

      if (factor.pending_expires_at && factor.pending_expires_at.getTime() <= Date.now()) {
        await tx.mfaTotpFactor.delete({ where: { id: factor.id } });
        throw new BadRequestException({
          errorCode: 'MFA_PENDING_EXPIRED',
          message: 'Pending MFA setup expired. Please restart setup.',
        });
      }

      const secret = this.crypto.decryptSecret(factor.secret_ciphertext);
      const matchedStep = this.crypto.verifyTotpCode(secret, input.code);
      if (matchedStep === null) {
        throw new BadRequestException({
          errorCode: 'INVALID_MFA_CODE',
          message: 'Invalid verification code.',
        });
      }

      const now = new Date();
      const recoveryCodes = this.crypto.generateRecoveryCodes(10);

      await tx.mfaTotpFactor.update({
        where: { id: factor.id },
        data: { verifiedAt: now, pendingExpiresAt: null, lastUsedTimeStep: matchedStep },
      });

      await tx.mfaRecoveryCode.deleteMany({ where: { userId: challenge.userId } });
      await tx.mfaRecoveryCode.createMany({
        data: recoveryCodes.map((c) => ({
          userId: challenge.userId,
          codeHash: this.crypto.sha256Hex(this.crypto.normalizeRecoveryCode(c)),
        })),
      });

      await tx.user.update({
        where: { id: challenge.userId },
        data: { mfaEnabled: true, lastLoginAt: now },
      });

      const consumed = await tx.mfaChallenge.updateMany({
        where: { id: challenge.id, consumedAt: null },
        data: { consumedAt: now },
      });
      if (consumed.count !== 1) {
        throw new UnauthorizedException({
          errorCode: 'INVALID_BOOTSTRAP_TOKEN',
          message: 'Bootstrap token already consumed.',
        });
      }

      await this.auditLog.record(
        {
          actorUserId: challenge.userId,
          actorRole: challenge.user.userRoles.map((r) => r.role.code).join(','),
          action: 'ADMIN_MFA_BOOTSTRAP_COMPLETED',
          resourceType: 'MFA',
          resourceId: challenge.userId,
          requestId: meta.requestId,
          ipAddress: meta.ip,
          userAgent: meta.userAgent,
        },
        tx,
      );

      return { user: challenge.user, recoveryCodes, now };
    });

    const tokens = await this.createSessionAndTokens({
      userId: result.user.id,
      authChannel: AuthChannel.ADMIN,
      mfaVerifiedAt: result.now,
      meta,
    });

    return {
      tokens,
      recoveryCodes: result.recoveryCodes,
      user: {
        id: result.user.id,
        email: result.user.email,
        displayName: result.user.profile?.displayName ?? result.user.email,
        mfaEnabled: true,
      },
    };
  }

  /**
   * Concurrency-safe Refresh Token Rotation using PostgreSQL row-level locking
   * (`SELECT ... FOR UPDATE`) and atomic conditional update.
   *
   * Guarantee: Two concurrent refresh requests with the same token can NEVER produce
   * two valid child sessions. The first acquires the lock and rotates; the second
   * immediately observes `replaced_by_session_id IS NOT NULL`, triggers reuse detection,
   * and revokes the ENTIRE `token_family_id`.
   */
  async refresh(
    rawRefreshToken: string,
    expectedChannel: AuthChannel,
    meta: RequestMeta,
  ): Promise<IssuedAuthTokens> {
    const ipKey = meta.ip ?? 'unknown';
    await this.rateLimiter.consume(`refresh:ip:${ipKey}`, {
      windowMs: 15 * 60_000,
      maxRequests: 60,
    });

    const refreshTokenHash = this.crypto.sha256Hex(rawRefreshToken);

    const outcome = await this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<LockedSessionRow[]>`
        SELECT id, user_id, auth_channel, token_family_id, revoked_at, replaced_by_session_id,
               expires_at, mfa_verified_at, device_label, user_agent
        FROM sessions
        WHERE refresh_token_hash = ${refreshTokenHash}
        FOR UPDATE
      `;

      const session = lockedRows[0];
      if (!session) {
        return { kind: 'INVALID' as const };
      }

      if (session.auth_channel !== expectedChannel) {
        return { kind: 'CHANNEL_MISMATCH' as const };
      }

      // Strict Reuse Detection: revoked or already rotated token -> revoke ENTIRE family
      if (session.revoked_at !== null || session.replaced_by_session_id !== null) {
        const now = new Date();
        await tx.session.updateMany({
          where: { tokenFamilyId: session.token_family_id, revokedAt: null },
          data: { revokedAt: now },
        });

        await this.auditLog.record(
          {
            actorUserId: session.user_id,
            actorRole: 'USER',
            action: 'REFRESH_TOKEN_REUSE_DETECTED',
            resourceType: 'SESSION_FAMILY',
            resourceId: session.token_family_id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { compromisedSessionId: session.id, authChannel: session.auth_channel },
          },
          tx,
        );

        return {
          kind: 'REUSE_DETECTED' as const,
          userId: session.user_id,
          tokenFamilyId: session.token_family_id,
        };
      }

      const user = await tx.user.findUnique({
        where: { id: session.user_id },
        select: { id: true, status: true, deletedAt: true },
      });

      if (
        !user ||
        session.expires_at.getTime() <= Date.now() ||
        user.status !== UserStatus.ACTIVE ||
        user.deletedAt !== null
      ) {
        await tx.session.update({
          where: { id: session.id },
          data: { revokedAt: new Date() },
        });
        return { kind: 'EXPIRED' as const };
      }

      const rawNextRefresh = this.crypto.generateOpaqueToken(40);
      const nextRefreshHash = this.crypto.sha256Hex(rawNextRefresh);
      const refreshMaxAgeMs =
        session.auth_channel === AuthChannel.ADMIN
          ? this.config.adminRefreshTokenTtlHours * 3600 * 1000
          : this.config.refreshTokenTtlDays * 24 * 3600 * 1000;
      const accessMaxAgeMs =
        (session.auth_channel === AuthChannel.ADMIN
          ? this.config.adminAccessTokenTtlSec
          : this.config.webAccessTokenTtlSec) * 1000;

      const now = new Date();
      const nextExpiresAt = new Date(Date.now() + refreshMaxAgeMs);

      const created = await tx.session.create({
        data: {
          userId: session.user_id,
          authChannel: session.auth_channel,
          tokenFamilyId: session.token_family_id,
          refreshTokenHash: nextRefreshHash,
          deviceLabel: session.device_label ?? this.extractDeviceLabel(meta),
          ipHash: this.crypto.hashIp(meta.ip),
          userAgent: meta.userAgent ? meta.userAgent.slice(0, 256) : session.user_agent,
          mfaVerifiedAt: session.mfa_verified_at,
          lastUsedAt: now,
          expiresAt: nextExpiresAt,
        },
      });

      // Atomic conditional update ensures only 1 child session can ever be created from this parent
      const rotated = await tx.session.updateMany({
        where: { id: session.id, revokedAt: null, replacedBySessionId: null },
        data: {
          revokedAt: now,
          replacedBySessionId: created.id,
          lastUsedAt: now,
        },
      });

      if (rotated.count !== 1) {
        throw new Error('Concurrent session rotation conflict.');
      }

      return {
        kind: 'ROTATED' as const,
        userId: session.user_id,
        sessionId: created.id,
        authChannel: session.auth_channel,
        mfaVerified: session.mfa_verified_at !== null,
        rawNextRefresh,
        refreshMaxAgeMs,
        accessMaxAgeMs,
      };
    });

    if (outcome.kind === 'INVALID') {
      throw new UnauthorizedException({
        errorCode: 'INVALID_REFRESH_TOKEN',
        message: 'Session is invalid or expired.',
      });
    }

    if (outcome.kind === 'CHANNEL_MISMATCH') {
      throw new ForbiddenException({
        errorCode: 'CHANNEL_MISMATCH',
        message: 'Refresh token does not match this authentication channel.',
      });
    }

    if (outcome.kind === 'REUSE_DETECTED') {
      this.logger.log({
        level: 'warn',
        event: 'auth.refresh.reuse_detected',
        requestId: meta.requestId,
        actorUserId: outcome.userId,
        metadata: { tokenFamilyId: outcome.tokenFamilyId },
      });
      throw new UnauthorizedException({
        errorCode: 'REFRESH_TOKEN_REUSED',
        message: 'Session security violation detected. All sessions in this chain were revoked.',
      });
    }

    if (outcome.kind === 'EXPIRED') {
      throw new UnauthorizedException({
        errorCode: 'SESSION_EXPIRED',
        message: 'Session has expired. Please sign in again.',
      });
    }

    const accessToken = await this.crypto.signAccessToken({
      sub: outcome.userId,
      sid: outcome.sessionId,
      ch: outcome.authChannel,
      mfa: outcome.mfaVerified,
    });

    return {
      accessToken,
      refreshToken: outcome.rawNextRefresh,
      sessionId: outcome.sessionId,
      authChannel: outcome.authChannel,
      refreshMaxAgeMs: outcome.refreshMaxAgeMs,
      accessMaxAgeMs: outcome.accessMaxAgeMs,
    };
  }

  async logout(userId: string, sessionId: string, meta: RequestMeta): Promise<void> {
    await this.prisma.session.updateMany({
      where: { id: sessionId, userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    await this.auditLog.record({
      actorUserId: userId,
      actorRole: 'USER',
      action: 'AUTH_LOGOUT',
      resourceType: 'SESSION',
      resourceId: sessionId,
      requestId: meta.requestId,
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
    });
  }

  async forgotPassword(rawEmail: string, meta: RequestMeta): Promise<{ message: string }> {
    const email = this.crypto.normalizeEmail(rawEmail);
    const ipKey = meta.ip ?? 'unknown';

    await this.rateLimiter.consume(`forgot-pw:ip:${ipKey}`, {
      windowMs: 15 * 60_000,
      maxRequests: 10,
    });
    await this.rateLimiter.consume(`forgot-pw:acct:${email}`, {
      windowMs: 15 * 60_000,
      maxRequests: 5,
    });

    const genericMessage =
      'If an account exists for that email address, password reset instructions have been sent.';

    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, status: true, deletedAt: true },
    });

    if (!user || user.status !== UserStatus.ACTIVE || user.deletedAt !== null) {
      return { message: genericMessage };
    }

    const rawToken = this.crypto.generateOpaqueToken(32);
    const tokenHash = this.crypto.sha256Hex(rawToken);
    const expiresAt = new Date(Date.now() + this.config.passwordResetTtlMinutes * 60_000);

    await this.prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt,
      },
    });

    await this.emailDelivery.send({
      to: user.email,
      template: 'PASSWORD_RESET',
      token: rawToken,
      expiresAt,
    });

    await this.auditLog.record({
      actorUserId: user.id,
      actorRole: 'USER',
      action: 'AUTH_PASSWORD_RESET_REQUESTED',
      resourceType: 'USER',
      resourceId: user.id,
      requestId: meta.requestId,
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
    });

    return { message: genericMessage };
  }

  async resetPassword(
    input: { token: string; newPassword: string },
    meta: RequestMeta,
  ): Promise<{ reset: true }> {
    const ipKey = meta.ip ?? 'unknown';
    await this.rateLimiter.consume(`reset-pw:ip:${ipKey}`, {
      windowMs: 15 * 60_000,
      maxRequests: 10,
    });

    this.crypto.validatePasswordPolicy(input.newPassword);

    const tokenHash = this.crypto.sha256Hex(input.token.trim());
    const record = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      select: { id: true, userId: true, expiresAt: true, consumedAt: true },
    });

    if (!record || record.consumedAt !== null || record.expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException({
        errorCode: 'INVALID_OR_EXPIRED_RESET_TOKEN',
        message: 'Password reset token is invalid or has expired.',
      });
    }

    const newHash = await this.crypto.hashPassword(input.newPassword);
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      const consumed = await tx.passwordResetToken.updateMany({
        where: { id: record.id, consumedAt: null },
        data: { consumedAt: now },
      });
      if (consumed.count !== 1) {
        throw new BadRequestException({
          errorCode: 'INVALID_OR_EXPIRED_RESET_TOKEN',
          message: 'Password reset token has already been used.',
        });
      }

      await tx.user.update({
        where: { id: record.userId },
        data: {
          passwordHash: newHash,
          passwordChangedAt: now,
          failedLoginAttempts: 0,
          lockedUntil: null,
        },
      });

      await tx.session.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: now },
      });

      await this.auditLog.record(
        {
          actorUserId: record.userId,
          actorRole: 'USER',
          action: 'AUTH_PASSWORD_RESET_COMPLETED',
          resourceType: 'USER',
          resourceId: record.userId,
          requestId: meta.requestId,
          ipAddress: meta.ip,
          userAgent: meta.userAgent,
        },
        tx,
      );
    });

    return { reset: true };
  }

  async listSessions(userId: string, currentSessionId: string) {
    const sessions = await this.prisma.session.findMany({
      where: {
        userId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { lastUsedAt: 'desc' },
      select: {
        id: true,
        authChannel: true,
        deviceLabel: true,
        mfaVerifiedAt: true,
        lastUsedAt: true,
        createdAt: true,
        expiresAt: true,
      },
    });

    return sessions.map((s) => ({
      ...s,
      isCurrent: s.id === currentSessionId,
    }));
  }

  async revokeSession(userId: string, targetSessionId: string, meta: RequestMeta): Promise<void> {
    const updated = await this.prisma.session.updateMany({
      where: { id: targetSessionId, userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    if (updated.count === 0) {
      throw new NotFoundException({
        errorCode: 'SESSION_NOT_FOUND',
        message: 'Active session not found.',
      });
    }

    await this.auditLog.record({
      actorUserId: userId,
      actorRole: 'USER',
      action: 'AUTH_SESSION_REVOKED',
      resourceType: 'SESSION',
      resourceId: targetSessionId,
      requestId: meta.requestId,
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
    });
  }

  async revokeAllSessions(userId: string, meta: RequestMeta): Promise<{ revokedCount: number }> {
    const result = await this.prisma.session.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    await this.auditLog.record({
      actorUserId: userId,
      actorRole: 'USER',
      action: 'AUTH_ALL_SESSIONS_REVOKED',
      resourceType: 'USER',
      resourceId: userId,
      requestId: meta.requestId,
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
      metadata: { revokedCount: result.count },
    });

    return { revokedCount: result.count };
  }

  /**
   * Requires password re-authentication and creates a pending TOTP secret with
   * explicit 15-minute expiration (`pendingExpiresAt`).
   */
  async setupMfa(
    userId: string,
    currentPassword: string,
    meta: RequestMeta,
  ): Promise<{ otpauthUri: string; manualSecret: string; pendingExpiresAt: string }> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { id: true, email: true, passwordHash: true, mfaEnabled: true },
    });

    if (user.mfaEnabled) {
      throw new ConflictException({
        errorCode: 'MFA_ALREADY_ENABLED',
        message: 'MFA is already enabled on this account.',
      });
    }

    if (!user.passwordHash || !(await this.crypto.verifyPassword(user.passwordHash, currentPassword))) {
      throw new UnauthorizedException({
        errorCode: 'REAUTH_FAILED',
        message: 'Current password verification failed.',
      });
    }

    const base32Secret = this.crypto.generateTotpSecret();
    const secretCiphertext = this.crypto.encryptSecret(base32Secret);
    const otpauthUri = this.crypto.buildTotpUri(user.email, base32Secret);
    const pendingExpiresAt = new Date(Date.now() + MFA_PENDING_TTL_MS);

    await this.prisma.mfaTotpFactor.upsert({
      where: { userId },
      create: { userId, secretCiphertext, pendingExpiresAt, verifiedAt: null },
      update: { secretCiphertext, pendingExpiresAt, verifiedAt: null, lastUsedTimeStep: null },
    });

    await this.auditLog.record({
      actorUserId: userId,
      actorRole: 'USER',
      action: 'AUTH_MFA_SETUP_INITIATED',
      resourceType: 'MFA',
      resourceId: userId,
      requestId: meta.requestId,
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
    });

    return {
      otpauthUri,
      manualSecret: base32Secret,
      pendingExpiresAt: pendingExpiresAt.toISOString(),
    };
  }

  async verifyMfaSetup(
    userId: string,
    totpCode: string,
    meta: RequestMeta,
  ): Promise<{ mfaEnabled: true; recoveryCodes: string[] }> {
    return this.prisma.$transaction(async (tx) => {
      const factors = await tx.$queryRaw<LockedMfaFactorRow[]>`
        SELECT id, user_id, secret_ciphertext, pending_expires_at, verified_at, last_used_time_step
        FROM mfa_totp_factors
        WHERE user_id = ${userId}::uuid
        FOR UPDATE
      `;
      const factor = factors[0];

      if (!factor || factor.verified_at !== null) {
        throw new BadRequestException({
          errorCode: 'MFA_SETUP_NOT_STARTED',
          message: 'Initiate MFA setup before verifying.',
        });
      }

      if (factor.pending_expires_at && factor.pending_expires_at.getTime() <= Date.now()) {
        await tx.mfaTotpFactor.delete({ where: { id: factor.id } });
        throw new BadRequestException({
          errorCode: 'MFA_PENDING_EXPIRED',
          message: 'Pending MFA setup has expired. Please start setup again.',
        });
      }

      const secret = this.crypto.decryptSecret(factor.secret_ciphertext);
      const matchedStep = this.crypto.verifyTotpCode(secret, totpCode);
      if (matchedStep === null) {
        throw new BadRequestException({
          errorCode: 'INVALID_MFA_CODE',
          message: 'Invalid verification code.',
        });
      }

      const recoveryCodes = this.crypto.generateRecoveryCodes(10);
      const now = new Date();

      await tx.mfaTotpFactor.update({
        where: { id: factor.id },
        data: { verifiedAt: now, pendingExpiresAt: null, lastUsedTimeStep: matchedStep },
      });

      await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
      await tx.mfaRecoveryCode.createMany({
        data: recoveryCodes.map((code) => ({
          userId,
          codeHash: this.crypto.sha256Hex(this.crypto.normalizeRecoveryCode(code)),
        })),
      });

      await tx.user.update({
        where: { id: userId },
        data: { mfaEnabled: true },
      });

      await this.auditLog.record(
        {
          actorUserId: userId,
          actorRole: 'USER',
          action: 'AUTH_MFA_ENABLED',
          resourceType: 'MFA',
          resourceId: userId,
          requestId: meta.requestId,
          ipAddress: meta.ip,
          userAgent: meta.userAgent,
        },
        tx,
      );

      return { mfaEnabled: true as const, recoveryCodes };
    });
  }

  async regenerateRecoveryCodes(
    userId: string,
    currentPassword: string,
    meta: RequestMeta,
  ): Promise<{ recoveryCodes: string[] }> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { id: true, passwordHash: true, mfaEnabled: true },
    });

    if (!user.mfaEnabled) {
      throw new BadRequestException({
        errorCode: 'MFA_NOT_ACTIVE',
        message: 'MFA must be enabled to regenerate recovery codes.',
      });
    }

    if (!user.passwordHash || !(await this.crypto.verifyPassword(user.passwordHash, currentPassword))) {
      throw new UnauthorizedException({
        errorCode: 'REAUTH_FAILED',
        message: 'Current password verification failed.',
      });
    }

    const recoveryCodes = this.crypto.generateRecoveryCodes(10);
    await this.prisma.$transaction(async (tx) => {
      await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
      await tx.mfaRecoveryCode.createMany({
        data: recoveryCodes.map((code) => ({
          userId,
          codeHash: this.crypto.sha256Hex(this.crypto.normalizeRecoveryCode(code)),
        })),
      });
      await this.auditLog.record(
        {
          actorUserId: userId,
          actorRole: 'USER',
          action: 'AUTH_MFA_RECOVERY_CODES_REGENERATED',
          resourceType: 'MFA',
          resourceId: userId,
          requestId: meta.requestId,
          ipAddress: meta.ip,
          userAgent: meta.userAgent,
        },
        tx,
      );
    });

    return { recoveryCodes };
  }

  /**
   * Verifies a fresh TOTP code for step-up authentication on destructive admin actions
   * using row-level locking and anti-replay protection.
   */
  async verifyStepUpTotp(userId: string, totpCode: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const factors = await tx.$queryRaw<LockedMfaFactorRow[]>`
        SELECT id, user_id, secret_ciphertext, pending_expires_at, verified_at, last_used_time_step
        FROM mfa_totp_factors
        WHERE user_id = ${userId}::uuid
        FOR UPDATE
      `;
      const factor = factors[0];
      if (!factor || !factor.verified_at) {
        throw new ForbiddenException({
          errorCode: 'STEP_UP_MFA_REQUIRED',
          message: 'Active MFA is required for step-up authentication.',
        });
      }

      const secret = this.crypto.decryptSecret(factor.secret_ciphertext);
      const matchedStep = this.crypto.verifyTotpCode(secret, totpCode);
      if (matchedStep === null) {
        throw new ForbiddenException({
          errorCode: 'STEP_UP_MFA_INVALID',
          message: 'Invalid step-up authentication code.',
        });
      }

      if (
        factor.last_used_time_step !== null &&
        matchedStep <= BigInt(factor.last_used_time_step)
      ) {
        throw new ForbiddenException({
          errorCode: 'TOTP_CODE_REPLAYED',
          message: 'Step-up code has already been used. Wait for the next code.',
        });
      }

      await tx.mfaTotpFactor.update({
        where: { id: factor.id },
        data: { lastUsedTimeStep: matchedStep },
      });
    });
  }

  async disableMfa(
    userId: string,
    currentPassword: string,
    meta: RequestMeta,
  ): Promise<{ mfaEnabled: false }> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: { userRoles: { include: { role: true } } },
    });

    const isAdmin = user.userRoles.some((r) => ADMIN_ROLE_CODES.has(r.role.code));
    if (isAdmin) {
      throw new ForbiddenException({
        errorCode: 'ADMIN_MFA_MANDATORY',
        message: 'Administrators cannot disable MFA while holding an administrative role.',
      });
    }

    if (!user.passwordHash || !(await this.crypto.verifyPassword(user.passwordHash, currentPassword))) {
      throw new UnauthorizedException({
        errorCode: 'REAUTH_FAILED',
        message: 'Current password verification failed.',
      });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.mfaTotpFactor.deleteMany({ where: { userId } });
      await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
      await tx.user.update({ where: { id: userId }, data: { mfaEnabled: false } });
      await this.auditLog.record(
        {
          actorUserId: userId,
          actorRole: 'USER',
          action: 'AUTH_MFA_DISABLED',
          resourceType: 'MFA',
          resourceId: userId,
          requestId: meta.requestId,
          ipAddress: meta.ip,
          userAgent: meta.userAgent,
        },
        tx,
      );
    });

    return { mfaEnabled: false };
  }
}
