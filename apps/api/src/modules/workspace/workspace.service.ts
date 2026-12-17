import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  WorkspaceMemberRole,
  WorkspaceMemberStatus,
  WorkspaceStatus,
  WorkspaceType,
} from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { TenantContextService } from '../../infrastructure/database/tenant-context.service.js';
import { AuditLogService } from '../audit-governance/audit-log.service.js';
import type { RequestMeta } from '../identity-access/auth.service.js';
import {
  assertCanAssignRole,
  assertCanManageTargetMember,
  getPermissionsForRole,
  rolesWithPermission,
} from './workspace-rbac.js';

const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function normalizeWorkspaceSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  if (slug.length < 3 || slug.length > 80 || !SLUG_REGEX.test(slug)) {
    throw new BadRequestException({
      errorCode: 'INVALID_WORKSPACE_SLUG',
      message: 'Workspace slug must be 3-80 lowercase alphanumeric characters or hyphens.',
    });
  }
  return slug;
}

@Injectable()
export class WorkspaceService {
  private readonly maxOwnedWorkspaces: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
    private readonly auditLog: AuditLogService,
  ) {
    const envMax = Number.parseInt(process.env.MAX_WORKSPACES_PER_USER ?? '10', 10);
    this.maxOwnedWorkspaces = Number.isFinite(envMax) && envMax > 0 ? envMax : 10;
  }

  async createWorkspace(
    actorUserId: string,
    sessionId: string,
    input: {
      name: string;
      slug?: string;
      description?: string;
      logoUrl?: string;
      type?: WorkspaceType;
    },
    meta: RequestMeta,
  ) {
    const ownedCount = await this.prisma.workspace.count({
      where: { ownerUserId: actorUserId, deletedAt: null },
    });

    if (ownedCount >= this.maxOwnedWorkspaces) {
      throw new ForbiddenException({
        errorCode: 'WORKSPACE_LIMIT_EXCEEDED',
        message: `Maximum limit of ${this.maxOwnedWorkspaces} owned workspaces reached.`,
      });
    }

    const slug = normalizeWorkspaceSlug(input.slug ?? input.name);

    const existingSlug = await this.prisma.workspace.findUnique({
      where: { slug },
      select: { id: true },
    });
    if (existingSlug) {
      throw new ConflictException({
        errorCode: 'WORKSPACE_SLUG_TAKEN',
        message: 'This workspace slug is already in use.',
      });
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const workspace = await tx.workspace.create({
        data: {
          name: input.name.trim(),
          slug,
          description: input.description?.trim() || null,
          logoUrl: input.logoUrl?.trim() || null,
          type: input.type ?? WorkspaceType.TEAM,
          status: WorkspaceStatus.ACTIVE,
          ownerUserId: actorUserId,
          members: {
            create: {
              userId: actorUserId,
              role: WorkspaceMemberRole.OWNER,
              status: WorkspaceMemberStatus.ACTIVE,
            },
          },
        },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          logoUrl: true,
          type: true,
          status: true,
          ownerUserId: true,
          createdAt: true,
        },
      });

      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspace.id}, true)`;
      await tx.creditAccount.create({
        data: { workspaceId: workspace.id },
      });

      await tx.session.update({
        where: { id: sessionId },
        data: { activeWorkspaceId: workspace.id },
      });

      await this.auditLog.record(
        {
          workspaceId: workspace.id,
          actorUserId,
          actorRole: WorkspaceMemberRole.OWNER,
          action: 'WORKSPACE_CREATED',
          resourceType: 'WORKSPACE',
          resourceId: workspace.id,
          requestId: meta.requestId,
          ipAddress: meta.ip,
          userAgent: meta.userAgent,
          metadata: { slug: workspace.slug, type: workspace.type },
        },
        tx,
      );

      return workspace;
    });

    return {
      workspace: created,
      role: WorkspaceMemberRole.OWNER,
      permissions: getPermissionsForRole(WorkspaceMemberRole.OWNER),
    };
  }

  async listUserWorkspaces(actorUserId: string, sessionId: string) {
    const [session, memberships] = await Promise.all([
      this.prisma.session.findUnique({
        where: { id: sessionId },
        select: { activeWorkspaceId: true },
      }),
      this.prisma.workspaceMember.findMany({
        where: {
          userId: actorUserId,
          status: WorkspaceMemberStatus.ACTIVE,
          workspace: { deletedAt: null },
        },
        orderBy: { joinedAt: 'asc' },
        select: {
          role: true,
          joinedAt: true,
          workspace: {
            select: {
              id: true,
              name: true,
              slug: true,
              description: true,
              logoUrl: true,
              type: true,
              status: true,
              ownerUserId: true,
              archivedAt: true,
              createdAt: true,
            },
          },
        },
      }),
    ]);

    return {
      activeWorkspaceId: session?.activeWorkspaceId ?? null,
      workspaces: memberships.map((m) => ({
        ...m.workspace,
        role: m.role,
        permissions: getPermissionsForRole(m.role),
        joinedAt: m.joinedAt,
        isCurrent: session?.activeWorkspaceId === m.workspace.id,
      })),
    };
  }

  async getWorkspace(actorUserId: string, workspaceId: string) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      rolesWithPermission('workspace.read'),
      async (tx, ctx) => {
        if (
          ctx.workspaceStatus === WorkspaceStatus.ARCHIVED &&
          ctx.role !== WorkspaceMemberRole.OWNER
        ) {
          throw new ForbiddenException({
            errorCode: 'WORKSPACE_ARCHIVED',
            message: 'Archived workspace can only be inspected or restored by its OWNER.',
          });
        }

        const workspace = await tx.workspace.findUniqueOrThrow({
          where: { id: ctx.workspaceId },
          select: {
            id: true,
            name: true,
            slug: true,
            description: true,
            logoUrl: true,
            type: true,
            status: true,
            ownerUserId: true,
            archivedAt: true,
            suspendedAt: true,
            createdAt: true,
            updatedAt: true,
          },
        });

        return {
          workspace,
          callerRole: ctx.role,
          permissions: getPermissionsForRole(ctx.role),
        };
      },
      { allowedWorkspaceStatuses: [WorkspaceStatus.ACTIVE, WorkspaceStatus.ARCHIVED] },
    );
  }

  async updateWorkspace(
    actorUserId: string,
    workspaceId: string,
    input: { name?: string; slug?: string; description?: string | null; logoUrl?: string | null },
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      rolesWithPermission('workspace.update'),
      async (tx, ctx) => {
        let nextSlug: string | undefined;
        if (input.slug !== undefined) {
          nextSlug = normalizeWorkspaceSlug(input.slug);
          const taken = await tx.workspace.findFirst({
            where: { slug: nextSlug, id: { not: ctx.workspaceId } },
            select: { id: true },
          });
          if (taken) {
            throw new ConflictException({
              errorCode: 'WORKSPACE_SLUG_TAKEN',
              message: 'This workspace slug is already in use.',
            });
          }
        }

        const updated = await tx.workspace.update({
          where: { id: ctx.workspaceId },
          data: {
            ...(input.name !== undefined ? { name: input.name.trim() } : {}),
            ...(nextSlug !== undefined ? { slug: nextSlug } : {}),
            ...(input.description !== undefined
              ? { description: input.description ? input.description.trim() : null }
              : {}),
            ...(input.logoUrl !== undefined
              ? { logoUrl: input.logoUrl ? input.logoUrl.trim() : null }
              : {}),
          },
          select: {
            id: true,
            name: true,
            slug: true,
            description: true,
            logoUrl: true,
            status: true,
            updatedAt: true,
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'WORKSPACE_UPDATED',
            resourceType: 'WORKSPACE',
            resourceId: ctx.workspaceId,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { updatedFields: Object.keys(input) },
          },
          tx,
        );

        return { workspace: updated };
      },
    );
  }

  async archiveWorkspace(actorUserId: string, workspaceId: string, meta: RequestMeta) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      rolesWithPermission('workspace.archive'),
      async (tx, ctx) => {
        const now = new Date();
        const workspace = await tx.workspace.update({
          where: { id: ctx.workspaceId },
          data: { status: WorkspaceStatus.ARCHIVED, archivedAt: now },
          select: { id: true, status: true, archivedAt: true },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'WORKSPACE_ARCHIVED',
            resourceType: 'WORKSPACE',
            resourceId: ctx.workspaceId,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
          },
          tx,
        );

        return { workspace };
      },
      { allowedWorkspaceStatuses: [WorkspaceStatus.ACTIVE] },
    );
  }

  async restoreWorkspace(actorUserId: string, workspaceId: string, meta: RequestMeta) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      rolesWithPermission('workspace.restore'),
      async (tx, ctx) => {
        const workspace = await tx.workspace.update({
          where: { id: ctx.workspaceId },
          data: { status: WorkspaceStatus.ACTIVE, archivedAt: null },
          select: { id: true, status: true, archivedAt: true },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'WORKSPACE_RESTORED',
            resourceType: 'WORKSPACE',
            resourceId: ctx.workspaceId,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
          },
          tx,
        );

        return { workspace };
      },
      { allowedWorkspaceStatuses: [WorkspaceStatus.ARCHIVED] },
    );
  }

  async switchWorkspace(
    actorUserId: string,
    sessionId: string,
    workspaceId: string,
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      rolesWithPermission('workspace.read'),
      async (tx, ctx) => {
        await tx.session.update({
          where: { id: sessionId },
          data: { activeWorkspaceId: ctx.workspaceId },
        });

        const workspace = await tx.workspace.findUniqueOrThrow({
          where: { id: ctx.workspaceId },
          select: { id: true, name: true, slug: true, type: true, status: true },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'WORKSPACE_SWITCHED',
            resourceType: 'WORKSPACE',
            resourceId: ctx.workspaceId,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
          },
          tx,
        );

        return {
          activeWorkspace: workspace,
          role: ctx.role,
          permissions: getPermissionsForRole(ctx.role),
        };
      },
      { allowedWorkspaceStatuses: [WorkspaceStatus.ACTIVE] },
    );
  }

  async listMembers(actorUserId: string, workspaceId: string) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      rolesWithPermission('workspace.members.read'),
      async (tx, ctx) => {
        const members = await tx.workspaceMember.findMany({
          where: { workspaceId: ctx.workspaceId },
          orderBy: { joinedAt: 'asc' },
          select: {
            id: true,
            userId: true,
            role: true,
            status: true,
            suspendedAt: true,
            joinedAt: true,
            user: {
              select: {
                email: true,
                profile: { select: { displayName: true } },
              },
            },
          },
        });

        return {
          workspaceId: ctx.workspaceId,
          callerRole: ctx.role,
          members: members.map((m) => ({
            id: m.id,
            userId: m.userId,
            email: m.user.email,
            displayName: m.user.profile?.displayName ?? m.user.email,
            role: m.role,
            status: m.status,
            suspendedAt: m.suspendedAt,
            joinedAt: m.joinedAt,
          })),
        };
      },
    );
  }

  async getMember(actorUserId: string, workspaceId: string, memberId: string) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      rolesWithPermission('workspace.members.read'),
      async (tx, ctx) => {
        const member = await tx.workspaceMember.findFirst({
          where: { id: memberId, workspaceId: ctx.workspaceId },
          select: {
            id: true,
            userId: true,
            role: true,
            status: true,
            suspendedAt: true,
            joinedAt: true,
            user: {
              select: {
                email: true,
                profile: { select: { displayName: true } },
              },
            },
          },
        });

        if (!member) {
          throw new NotFoundException({
            errorCode: 'WORKSPACE_MEMBER_NOT_FOUND',
            message: 'Workspace member not found.',
          });
        }

        return {
          member: {
            id: member.id,
            userId: member.userId,
            email: member.user.email,
            displayName: member.user.profile?.displayName ?? member.user.email,
            role: member.role,
            status: member.status,
            suspendedAt: member.suspendedAt,
            joinedAt: member.joinedAt,
          },
        };
      },
    );
  }

  async updateMemberRole(
    actorUserId: string,
    workspaceId: string,
    memberId: string,
    nextRole: WorkspaceMemberRole,
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      rolesWithPermission('workspace.members.manage'),
      async (tx, ctx) => {
        const target = await tx.workspaceMember.findFirst({
          where: { id: memberId, workspaceId: ctx.workspaceId },
        });
        if (!target) {
          throw new NotFoundException({
            errorCode: 'WORKSPACE_MEMBER_NOT_FOUND',
            message: 'Workspace member not found.',
          });
        }

        if (target.userId === actorUserId) {
          throw new ForbiddenException({
            errorCode: 'SELF_ROLE_CHANGE_DENIED',
            message: 'You cannot change your own workspace role.',
          });
        }

        assertCanManageTargetMember(ctx.role, target.role);
        assertCanAssignRole(ctx.role, nextRole);

        const updated = await tx.workspaceMember.update({
          where: { id: target.id },
          data: { role: nextRole },
          select: { id: true, userId: true, role: true, status: true },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'WORKSPACE_MEMBER_ROLE_CHANGED',
            resourceType: 'WORKSPACE_MEMBER',
            resourceId: updated.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { targetUserId: target.userId, fromRole: target.role, toRole: nextRole },
          },
          tx,
        );

        return { member: updated };
      },
    );
  }

  async removeMember(
    actorUserId: string,
    workspaceId: string,
    memberId: string,
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      rolesWithPermission('workspace.members.manage'),
      async (tx, ctx) => {
        const target = await tx.workspaceMember.findFirst({
          where: { id: memberId, workspaceId: ctx.workspaceId },
        });
        if (!target) {
          throw new NotFoundException({
            errorCode: 'WORKSPACE_MEMBER_NOT_FOUND',
            message: 'Workspace member not found.',
          });
        }

        if (target.userId === actorUserId) {
          throw new BadRequestException({
            errorCode: 'USE_LEAVE_ENDPOINT',
            message: 'Use the leave workspace endpoint to leave a workspace.',
          });
        }

        assertCanManageTargetMember(ctx.role, target.role);

        // Clean up any project memberships in this workspace atomically
        await tx.projectMember.deleteMany({
          where: { workspaceId: ctx.workspaceId, userId: target.userId },
        });

        await tx.workspaceMember.delete({ where: { id: target.id } });

        // Clear activeWorkspaceId on any sessions belonging to the removed member
        await tx.session.updateMany({
          where: { userId: target.userId, activeWorkspaceId: ctx.workspaceId },
          data: { activeWorkspaceId: null },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'WORKSPACE_MEMBER_REMOVED',
            resourceType: 'WORKSPACE_MEMBER',
            resourceId: target.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { removedUserId: target.userId, removedRole: target.role },
          },
          tx,
        );

        return { removed: true, memberId: target.id };
      },
    );
  }

  async leaveWorkspace(actorUserId: string, workspaceId: string, meta: RequestMeta) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      rolesWithPermission('workspace.read'),
      async (tx, ctx) => {
        if (ctx.role === WorkspaceMemberRole.OWNER) {
          const owners = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM workspace_members
            WHERE workspace_id = ${ctx.workspaceId}::uuid AND role = 'OWNER'
            FOR UPDATE
          `;
          if (owners.length <= 1) {
            throw new BadRequestException({
              errorCode: 'LAST_OWNER_CANNOT_LEAVE',
              message: 'Transfer workspace ownership before leaving as the last OWNER.',
            });
          }
        }

        await tx.projectMember.deleteMany({
          where: { workspaceId: ctx.workspaceId, userId: actorUserId },
        });

        await tx.workspaceMember.delete({
          where: {
            workspaceId_userId: { workspaceId: ctx.workspaceId, userId: actorUserId },
          },
        });

        await tx.session.updateMany({
          where: { userId: actorUserId, activeWorkspaceId: ctx.workspaceId },
          data: { activeWorkspaceId: null },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'WORKSPACE_MEMBER_LEFT',
            resourceType: 'WORKSPACE',
            resourceId: ctx.workspaceId,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
          },
          tx,
        );

        return { left: true };
      },
    );
  }

  /**
   * Concurrency-safe atomic ownership transfer using PostgreSQL `FOR UPDATE` row locks
   * on the workspace and involved memberships. Two concurrent transfers cannot both succeed.
   */
  async transferOwnership(
    actorUserId: string,
    workspaceId: string,
    targetMemberId: string,
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      rolesWithPermission('workspace.transfer_ownership'),
      async (tx, ctx) => {
        // Lock workspace row first to serialize concurrent ownership transfer attempts
        const lockedWs = await tx.$queryRaw<Array<{ id: string; owner_user_id: string }>>`
          SELECT id, owner_user_id
          FROM workspaces
          WHERE id = ${ctx.workspaceId}::uuid
          FOR UPDATE
        `;
        const ws = lockedWs[0];
        if (!ws || ws.owner_user_id !== actorUserId) {
          throw new ForbiddenException({
            errorCode: 'OWNERSHIP_ALREADY_TRANSFERRED',
            message: 'You are no longer the owner of this workspace.',
          });
        }

        const target = await tx.workspaceMember.findFirst({
          where: { id: targetMemberId, workspaceId: ctx.workspaceId },
        });
        if (!target || target.status !== WorkspaceMemberStatus.ACTIVE) {
          throw new NotFoundException({
            errorCode: 'TARGET_MEMBER_NOT_ELIGIBLE',
            message: 'Target member must be an active member of this workspace.',
          });
        }

        if (target.userId === actorUserId) {
          throw new BadRequestException({
            errorCode: 'ALREADY_OWNER',
            message: 'You are already the owner of this workspace.',
          });
        }

        await tx.workspace.update({
          where: { id: ctx.workspaceId },
          data: { ownerUserId: target.userId },
        });

        await tx.workspaceMember.update({
          where: { id: target.id },
          data: { role: WorkspaceMemberRole.OWNER },
        });

        await tx.workspaceMember.update({
          where: {
            workspaceId_userId: { workspaceId: ctx.workspaceId, userId: actorUserId },
          },
          data: { role: WorkspaceMemberRole.ADMIN },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: WorkspaceMemberRole.OWNER,
            action: 'WORKSPACE_OWNERSHIP_TRANSFERRED',
            resourceType: 'WORKSPACE',
            resourceId: ctx.workspaceId,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { previousOwnerId: actorUserId, newOwnerId: target.userId },
          },
          tx,
        );

        return {
          transferred: true,
          workspaceId: ctx.workspaceId,
          newOwnerUserId: target.userId,
          previousOwnerRole: WorkspaceMemberRole.ADMIN,
        };
      },
    );
  }
}
