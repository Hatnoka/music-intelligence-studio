import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { UserStatus } from '@prisma/client';
import { z } from 'zod';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { AuthService } from '../identity-access/auth.service.js';
import {
  AdminPermissionGuard,
  RequireAdminPermission,
} from '../identity-access/guards/admin-permission.guard.js';
import { AuthGuard, type AuthenticatedRequest } from '../identity-access/guards/auth.guard.js';
import { TranscriptionService } from '../transcription/transcription.service.js';
import { AuditLogService } from './audit-log.service.js';

const lockAccountSchema = z.object({
  reason: z.string().min(5).max(300),
  stepUpTotpCode: z.string().regex(/^\d{6}$/, '6-digit step-up TOTP code is required'),
});

@Controller('api/v1/admin')
@UseGuards(AuthGuard, AdminPermissionGuard)
export class AdminSecurityController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly authService: AuthService,
    private readonly transcriptionService: TranscriptionService,
  ) {}

  @Get('transcription-metrics')
  @RequireAdminPermission('admin.audit.read')
  async getGlobalTranscriptionMetrics() {
    return this.transcriptionService.getGlobalOperationalMetrics();
  }

  @Get('audit-logs')
  @RequireAdminPermission('admin.audit.read')
  async listAuditLogs(@Query('limit') rawLimit?: string) {
    const limit = Math.min(Math.max(Number.parseInt(rawLimit ?? '50', 10) || 50, 1), 100);
    const logs = await this.prisma.auditLog.findMany({
      take: limit,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        workspaceId: true,
        actorUserId: true,
        actorRole: true,
        action: true,
        resourceType: true,
        resourceId: true,
        requestId: true,
        metadataJson: true,
        createdAt: true,
      },
    });
    return { logs };
  }

  @Post('users/:userId/revoke-sessions')
  @RequireAdminPermission('admin.sessions.revoke')
  @HttpCode(HttpStatus.OK)
  async revokeUserSessions(
    @Param('userId') targetUserId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.prisma.session.updateMany({
      where: { userId: targetUserId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    await this.auditLog.record({
      actorUserId: req.auth!.userId,
      actorRole: req.auth!.platformRoles.join(','),
      action: 'ADMIN_USER_SESSIONS_REVOKED',
      resourceType: 'USER',
      resourceId: targetUserId,
      requestId:
        (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id']) ||
        'req_admin',
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      metadata: { revokedCount: result.count },
    });

    return { targetUserId, revokedCount: result.count };
  }

  /**
   * Destructive privileged action: enforces granular `admin.users.lock` permission
   * PLUS fresh step-up TOTP verification with anti-replay.
   */
  @Post('users/:userId/lock')
  @RequireAdminPermission('admin.users.lock')
  @HttpCode(HttpStatus.OK)
  async lockUserAccount(
    @Param('userId') targetUserId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = lockAccountSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        message: 'A clear reason (5-300 chars) and 6-digit step-up TOTP code are required.',
      });
    }

    await this.authService.verifyStepUpTotp(req.auth!.userId, parsed.data.stepUpTotpCode);

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: targetUserId },
        data: { status: UserStatus.SUSPENDED },
      });

      await tx.session.updateMany({
        where: { userId: targetUserId, revokedAt: null },
        data: { revokedAt: now },
      });

      await this.auditLog.record(
        {
          actorUserId: req.auth!.userId,
          actorRole: req.auth!.platformRoles.join(','),
          action: 'ADMIN_USER_ACCOUNT_LOCKED',
          resourceType: 'USER',
          resourceId: targetUserId,
          requestId:
            (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id']) ||
            'req_admin',
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
          metadata: { reason: parsed.data.reason, stepUpVerified: true },
        },
        tx,
      );
    });

    return { targetUserId, status: UserStatus.SUSPENDED };
  }
}
