import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { redactSensitiveFields } from '../../common/logging/redacted-logger.js';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';

export interface WriteAuditLogInput {
  workspaceId?: string | null;
  actorUserId?: string | null;
  actorRole: string;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  requestId: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, unknown>;
}

@Injectable()
export class AuditLogService {
  constructor(private readonly prisma: PrismaService) {}

  async record(input: WriteAuditLogInput, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx ?? this.prisma;
    const sanitizedMetadata = input.metadata
      ? (redactSensitiveFields(input.metadata) as Prisma.InputJsonValue)
      : Prisma.JsonNull;

    await client.auditLog.create({
      data: {
        workspaceId: input.workspaceId ?? null,
        actorUserId: input.actorUserId ?? null,
        actorRole: input.actorRole,
        action: input.action,
        resourceType: input.resourceType,
        resourceId: input.resourceId ?? null,
        requestId: input.requestId,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ? input.userAgent.slice(0, 256) : null,
        metadataJson: sanitizedMetadata,
      },
    });
  }
}
