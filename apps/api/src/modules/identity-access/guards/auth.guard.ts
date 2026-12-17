import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthChannel, UserStatus } from '@prisma/client';
import type { Request as ExpressRequest } from 'express';
import { PrismaService } from '../../../infrastructure/database/prisma.service.js';
import { ADMIN_ACCESS_COOKIE_NAME, WEB_ACCESS_COOKIE_NAME } from '../cookie.helper.js';
import { CryptoService } from '../crypto.service.js';

export interface AuthenticatedPrincipal {
  userId: string;
  sessionId: string;
  email: string;
  channel: AuthChannel;
  mfaVerified: boolean;
  platformRoles: string[];
  permissions: string[];
}

export type AuthenticatedRequest = ExpressRequest & {
  auth?: AuthenticatedPrincipal;
};

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly crypto: CryptoService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const isAdminRoute = req.path.startsWith('/api/v1/admin');

    // Strictly isolate cookies by route channel: Admin routes NEVER accept mis_web_access
    let token: string | undefined;
    let expectedChannel: AuthChannel | undefined;

    if (isAdminRoute) {
      token = req.cookies?.[ADMIN_ACCESS_COOKIE_NAME];
      expectedChannel = AuthChannel.ADMIN;
    } else if (req.path.startsWith('/api/v1/auth/')) {
      // Shared auth management endpoints (logout, sessions, mfa) accept whichever channel cookie is present
      token = req.cookies?.[WEB_ACCESS_COOKIE_NAME] ?? req.cookies?.[ADMIN_ACCESS_COOKIE_NAME];
    } else {
      token = req.cookies?.[WEB_ACCESS_COOKIE_NAME];
      expectedChannel = AuthChannel.WEB;
    }

    if (typeof token !== 'string' || token.length === 0) {
      throw new UnauthorizedException({
        errorCode: 'UNAUTHORIZED',
        message: 'Authentication required.',
      });
    }

    let payload;
    try {
      payload = await this.crypto.verifyAccessToken(token, expectedChannel);
    } catch {
      throw new UnauthorizedException({
        errorCode: 'INVALID_ACCESS_TOKEN',
        message: 'Invalid or expired access token.',
      });
    }

    // Live session revocation, channel match, and account status check in PostgreSQL
    const session = await this.prisma.session.findUnique({
      where: { id: payload.sid },
      include: {
        user: {
          include: {
            userRoles: {
              include: {
                role: {
                  include: {
                    rolePermissions: { include: { permission: true } },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (
      !session ||
      session.userId !== payload.sub ||
      session.authChannel !== payload.ch ||
      session.revokedAt !== null ||
      session.expiresAt.getTime() <= Date.now() ||
      session.user.status !== UserStatus.ACTIVE ||
      session.user.deletedAt !== null
    ) {
      throw new UnauthorizedException({
        errorCode: 'SESSION_REVOKED',
        message: 'Session has been revoked or expired.',
      });
    }

    const platformRoles = session.user.userRoles.map((ur) => ur.role.code);
    const permissions = Array.from(
      new Set(
        session.user.userRoles.flatMap((ur) =>
          ur.role.rolePermissions.map((rp) => rp.permission.code),
        ),
      ),
    );

    req.auth = {
      userId: session.userId,
      sessionId: session.id,
      email: session.user.email,
      channel: session.authChannel,
      mfaVerified: session.mfaVerifiedAt !== null,
      platformRoles,
      permissions,
    };

    return true;
  }
}
