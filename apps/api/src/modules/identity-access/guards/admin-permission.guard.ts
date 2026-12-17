import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthChannel } from '@prisma/client';
import type { AuthenticatedRequest } from './auth.guard.js';

export const REQUIRED_ADMIN_PERMISSION_KEY = 'required_admin_permission';

export const RequireAdminPermission = (permission: string) =>
  SetMetadata(REQUIRED_ADMIN_PERMISSION_KEY, permission);

/**
 * Enforces strict Admin Dashboard security:
 * 1. Authenticated via the dedicated ADMIN channel (not a regular Web session).
 * 2. MFA verified on the current session (`mfaVerified === true`).
 * 3. Holds the specific granular permission required for the action.
 */
@Injectable()
export class AdminPermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const principal = req.auth;

    if (!principal) {
      throw new UnauthorizedException({
        errorCode: 'UNAUTHORIZED',
        message: 'Authentication required.',
      });
    }

    if (principal.channel !== AuthChannel.ADMIN) {
      throw new ForbiddenException({
        errorCode: 'ADMIN_CHANNEL_REQUIRED',
        message: 'Dedicated administrator authentication is required.',
      });
    }

    if (!principal.mfaVerified) {
      throw new ForbiddenException({
        errorCode: 'ADMIN_MFA_REQUIRED',
        message: 'Verified MFA session is mandatory for administrative actions.',
      });
    }

    const requiredPermission = this.reflector.getAllAndOverride<string | undefined>(
      REQUIRED_ADMIN_PERMISSION_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (requiredPermission && !principal.permissions.includes(requiredPermission)) {
      throw new ForbiddenException({
        errorCode: 'INSUFFICIENT_ADMIN_PERMISSION',
        message: `Missing required permission: ${requiredPermission}`,
      });
    }

    return true;
  }
}
