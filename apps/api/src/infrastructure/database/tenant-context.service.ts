import { ForbiddenException, Injectable } from '@nestjs/common';
import {
  Prisma,
  WorkspaceMemberRole,
  WorkspaceMemberStatus,
  WorkspaceStatus,
} from '@prisma/client';
import { PrismaService } from './prisma.service.js';

export interface VerifiedWorkspaceContext {
  workspaceId: string;
  actorUserId: string;
  role: WorkspaceMemberRole;
  workspaceStatus: WorkspaceStatus;
}

export interface WorkspaceAccessOptions {
  allowedWorkspaceStatuses?: readonly WorkspaceStatus[];
}

export interface BackgroundJobContext {
  workspaceId: string;
  jobId: string;
  workerName: string;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertValidUuid(value: string, label: string): void {
  if (!UUID_REGEX.test(value)) {
    throw new ForbiddenException(`Invalid ${label} identifier.`);
  }
}

@Injectable()
export class TenantContextService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Establishes a strictly transaction-local PostgreSQL RLS tenant context
   * (`set_config('app.current_workspace_id', ..., true)`) ONLY AFTER verifying:
   * 1. Server-side `workspace_members` membership exists and is `ACTIVE`.
   * 2. Workspace is not soft-deleted and matches `allowedWorkspaceStatuses` (defaults to `ACTIVE`).
   * 3. Caller's role is authorized in `allowedRoles`.
   *
   * Because `is_local = true`, PostgreSQL automatically clears the setting on
   * COMMIT or ROLLBACK, preventing connection-pool leakage.
   */
  async runAsWorkspaceMember<T>(
    actorUserId: string,
    workspaceId: string,
    allowedRoles: readonly WorkspaceMemberRole[],
    callback: (tx: Prisma.TransactionClient, ctx: VerifiedWorkspaceContext) => Promise<T>,
    options?: WorkspaceAccessOptions,
  ): Promise<T> {
    assertValidUuid(actorUserId, 'actorUserId');
    assertValidUuid(workspaceId, 'workspaceId');

    const allowedStatuses = options?.allowedWorkspaceStatuses ?? [WorkspaceStatus.ACTIVE];

    return this.prisma.$transaction(async (tx) => {
      const membership = await tx.workspaceMember.findUnique({
        where: {
          workspaceId_userId: {
            workspaceId,
            userId: actorUserId,
          },
        },
        select: {
          workspaceId: true,
          userId: true,
          role: true,
          status: true,
          workspace: {
            select: { status: true, deletedAt: true },
          },
        },
      });

      if (!membership || membership.workspace.deletedAt !== null) {
        throw new ForbiddenException({
          errorCode: 'WORKSPACE_ACCESS_DENIED',
          message: 'Workspace membership not found or workspace is inactive.',
        });
      }

      if (membership.status !== WorkspaceMemberStatus.ACTIVE) {
        throw new ForbiddenException({
          errorCode: 'WORKSPACE_MEMBERSHIP_SUSPENDED',
          message: 'Your membership in this workspace is currently suspended.',
        });
      }

      if (!allowedStatuses.includes(membership.workspace.status)) {
        throw new ForbiddenException({
          errorCode: `WORKSPACE_${membership.workspace.status}`,
          message: `Workspace is ${membership.workspace.status.toLowerCase()} and does not permit this operation.`,
        });
      }

      if (allowedRoles.length > 0 && !allowedRoles.includes(membership.role)) {
        throw new ForbiddenException({
          errorCode: 'INSUFFICIENT_WORKSPACE_ROLE',
          message: `Role ${membership.role} is not authorized for this workspace operation.`,
        });
      }

      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspaceId}, true)`;

      return callback(tx, {
        workspaceId: membership.workspaceId,
        actorUserId: membership.userId,
        role: membership.role,
        workspaceStatus: membership.workspace.status,
      });
    });
  }

  /**
   * Establishes transaction-local tenant context for trusted background workers
   * after confirming the workspace exists and is ACTIVE.
   */
  async runForBackgroundJob<T>(
    jobContext: BackgroundJobContext,
    callback: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    assertValidUuid(jobContext.workspaceId, 'workspaceId');

    return this.prisma.$transaction(async (tx) => {
      const workspace = await tx.workspace.findUnique({
        where: { id: jobContext.workspaceId },
        select: { id: true, status: true, deletedAt: true },
      });

      if (!workspace || workspace.deletedAt !== null || workspace.status !== WorkspaceStatus.ACTIVE) {
        throw new ForbiddenException(
          `Background job ${jobContext.jobId} cannot run for missing/inactive workspace.`,
        );
      }

      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${jobContext.workspaceId}, true)`;

      return callback(tx);
    });
  }
}
