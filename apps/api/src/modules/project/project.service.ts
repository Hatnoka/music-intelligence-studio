import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  ProjectMemberRole,
  ProjectStatus,
  WorkspaceMemberRole,
  WorkspaceMemberStatus,
} from '@prisma/client';
import { TenantContextService } from '../../infrastructure/database/tenant-context.service.js';
import { AuditLogService } from '../audit-governance/audit-log.service.js';
import type { RequestMeta } from '../identity-access/auth.service.js';
import {
  ALLOWED_PROJECT_TYPES,
  type ProjectTypeCode,
  assertProjectPermission,
  assertProjectRoleWithinWorkspaceCeiling,
  canCreateProjectInWorkspace,
  resolveEffectiveProjectPermissions,
} from './project-rbac.js';

const ALL_WORKSPACE_ROLES: readonly WorkspaceMemberRole[] = [
  WorkspaceMemberRole.OWNER,
  WorkspaceMemberRole.ADMIN,
  WorkspaceMemberRole.EDITOR,
  WorkspaceMemberRole.MEMBER,
  WorkspaceMemberRole.VIEWER,
];

const SOFT_DELETE_RETENTION_DAYS = 30;

interface LockedProjectRow {
  id: string;
  workspace_id: string;
  title: string;
  status: ProjectStatus;
  archived_at: Date | null;
  deleted_at: Date | null;
  retention_expires_at: Date | null;
}

@Injectable()
export class ProjectService {
  private readonly maxProjectsPerWorkspace: number;

  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly auditLog: AuditLogService,
  ) {
    const raw = Number.parseInt(process.env.MAX_PROJECTS_PER_WORKSPACE ?? '100', 10);
    this.maxProjectsPerWorkspace = Number.isFinite(raw) && raw > 0 ? raw : 100;
  }

  private async getProjectMemberRole(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    projectId: string,
    userId: string,
  ): Promise<ProjectMemberRole | null> {
    const member = await tx.projectMember.findUnique({
      where: { projectId_userId: { projectId, userId } },
      select: { role: true, workspaceId: true },
    });
    if (!member || member.workspaceId !== workspaceId) return null;
    return member.role;
  }

  private async lockProject(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    projectId: string,
  ): Promise<LockedProjectRow> {
    const rows = await tx.$queryRaw<LockedProjectRow[]>`
      SELECT id, workspace_id, title, status, archived_at, deleted_at, retention_expires_at
      FROM projects
      WHERE id = ${projectId}::uuid AND workspace_id = ${workspaceId}::uuid
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        errorCode: 'PROJECT_NOT_FOUND',
        message: 'Project not found in this workspace.',
      });
    }
    return row;
  }

  async createProject(
    actorUserId: string,
    workspaceId: string,
    input: {
      name: string;
      description?: string;
      projectType?: ProjectTypeCode;
      coverImageUrl?: string;
    },
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WORKSPACE_ROLES,
      async (tx, ctx) => {
        if (!canCreateProjectInWorkspace(ctx.role)) {
          throw new ForbiddenException({
            errorCode: 'INSUFFICIENT_PROJECT_PERMISSION',
            message: 'Missing required project permission: project.create',
          });
        }

        // Lock workspace row to enforce configurable project quota safely under concurrency
        await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${ctx.workspaceId}::uuid FOR UPDATE`;

        const currentCount = await tx.project.count({
          where: { workspaceId: ctx.workspaceId, status: { not: ProjectStatus.DELETED } },
        });

        if (currentCount >= this.maxProjectsPerWorkspace) {
          throw new ForbiddenException({
            errorCode: 'WORKSPACE_PROJECT_LIMIT_EXCEEDED',
            message: `Maximum limit of ${this.maxProjectsPerWorkspace} projects reached for this workspace.`,
          });
        }

        const projectType = input.projectType ?? 'PIANO_TRANSCRIPTION';
        if (!ALLOWED_PROJECT_TYPES.includes(projectType)) {
          throw new BadRequestException({
            errorCode: 'INVALID_PROJECT_TYPE',
            message: `Unsupported project type: ${projectType}`,
          });
        }

        const project = await tx.project.create({
          data: {
            workspaceId: ctx.workspaceId,
            title: input.name.trim(),
            description: input.description?.trim() || null,
            projectType,
            status: ProjectStatus.ACTIVE,
            coverImageUrl: input.coverImageUrl?.trim() || null,
            createdByUserId: actorUserId,
            updatedByUserId: actorUserId,
          },
          select: {
            id: true,
            workspaceId: true,
            title: true,
            description: true,
            projectType: true,
            status: true,
            coverImageUrl: true,
            createdByUserId: true,
            updatedByUserId: true,
            createdAt: true,
            updatedAt: true,
          },
        });

        await tx.projectMember.create({
          data: {
            workspaceId: ctx.workspaceId,
            projectId: project.id,
            userId: actorUserId,
            role: ProjectMemberRole.OWNER,
          },
        });

        await tx.projectActivity.create({
          data: {
            workspaceId: ctx.workspaceId,
            projectId: project.id,
            actorUserId,
            activityType: 'PROJECT_CREATED',
            summary: `Created project "${project.title}"`,
            metadataJson: { projectType },
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'PROJECT_CREATED',
            resourceType: 'PROJECT',
            resourceId: project.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { projectType },
          },
          tx,
        );

        return {
          project: { ...project, name: project.title },
          projectRole: ProjectMemberRole.OWNER,
          permissions: resolveEffectiveProjectPermissions(ctx.role, ProjectMemberRole.OWNER),
        };
      },
    );
  }

  async listProjects(
    actorUserId: string,
    workspaceId: string,
    query: {
      page: number;
      limit: number;
      status?: ProjectStatus;
      projectType?: string;
      search?: string;
      sortBy: 'updatedAt' | 'createdAt' | 'title';
      sortOrder: 'asc' | 'desc';
    },
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WORKSPACE_ROLES,
      async (tx, ctx) => {
        const where: Prisma.ProjectWhereInput = {
          workspaceId: ctx.workspaceId,
          status: query.status ?? { not: ProjectStatus.DELETED },
          ...(query.projectType ? { projectType: query.projectType } : {}),
          ...(query.search
            ? {
                OR: [
                  { title: { contains: query.search, mode: 'insensitive' } },
                  { description: { contains: query.search, mode: 'insensitive' } },
                ],
              }
            : {}),
        };

        const skip = (query.page - 1) * query.limit;
        const [total, items] = await Promise.all([
          tx.project.count({ where }),
          tx.project.findMany({
            where,
            skip,
            take: query.limit,
            orderBy: { [query.sortBy]: query.sortOrder },
            select: {
              id: true,
              workspaceId: true,
              title: true,
              description: true,
              projectType: true,
              status: true,
              coverImageUrl: true,
              createdByUserId: true,
              archivedAt: true,
              deletedAt: true,
              createdAt: true,
              updatedAt: true,
              members: {
                where: { userId: actorUserId },
                select: { role: true },
              },
            },
          }),
        ]);

        return {
          workspaceId: ctx.workspaceId,
          callerWorkspaceRole: ctx.role,
          canCreateProject: canCreateProjectInWorkspace(ctx.role),
          pagination: {
            page: query.page,
            limit: query.limit,
            total,
            totalPages: Math.max(1, Math.ceil(total / query.limit)),
          },
          projects: items.map((p) => {
            const pRole = p.members[0]?.role ?? null;
            return {
              id: p.id,
              workspaceId: p.workspaceId,
              name: p.title,
              title: p.title,
              description: p.description,
              projectType: p.projectType,
              status: p.status,
              coverImageUrl: p.coverImageUrl,
              createdByUserId: p.createdByUserId,
              archivedAt: p.archivedAt,
              deletedAt: p.deletedAt,
              createdAt: p.createdAt,
              updatedAt: p.updatedAt,
              projectRole: pRole,
              permissions: resolveEffectiveProjectPermissions(ctx.role, pRole),
            };
          }),
        };
      },
    );
  }

  async getProject(actorUserId: string, workspaceId: string, projectId: string) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WORKSPACE_ROLES,
      async (tx, ctx) => {
        const project = await tx.project.findFirst({
          where: { id: projectId, workspaceId: ctx.workspaceId },
          select: {
            id: true,
            workspaceId: true,
            title: true,
            description: true,
            projectType: true,
            status: true,
            coverImageUrl: true,
            createdByUserId: true,
            updatedByUserId: true,
            archivedAt: true,
            deletedAt: true,
            retentionExpiresAt: true,
            createdAt: true,
            updatedAt: true,
            activities: {
              take: 25,
              orderBy: { createdAt: 'desc' },
              select: {
                id: true,
                actorUserId: true,
                activityType: true,
                summary: true,
                createdAt: true,
              },
            },
          },
        });

        if (!project) {
          throw new NotFoundException({
            errorCode: 'PROJECT_NOT_FOUND',
            message: 'Project not found.',
          });
        }

        const pRole = await this.getProjectMemberRole(tx, ctx.workspaceId, projectId, actorUserId);
        assertProjectPermission(ctx.role, pRole, 'project.read');

        return {
          project: { ...project, name: project.title },
          projectRole: pRole,
          workspaceRole: ctx.role,
          permissions: resolveEffectiveProjectPermissions(ctx.role, pRole),
        };
      },
    );
  }

  async updateProject(
    actorUserId: string,
    workspaceId: string,
    projectId: string,
    input: {
      name?: string;
      description?: string | null;
      projectType?: ProjectTypeCode;
      coverImageUrl?: string | null;
    },
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WORKSPACE_ROLES,
      async (tx, ctx) => {
        const locked = await this.lockProject(tx, ctx.workspaceId, projectId);
        const pRole = await this.getProjectMemberRole(tx, ctx.workspaceId, projectId, actorUserId);
        assertProjectPermission(ctx.role, pRole, 'project.update');

        if (locked.status !== ProjectStatus.ACTIVE) {
          throw new BadRequestException({
            errorCode: 'PROJECT_NOT_ACTIVE',
            message: `Cannot update project in ${locked.status} state.`,
          });
        }

        if (input.projectType && !ALLOWED_PROJECT_TYPES.includes(input.projectType)) {
          throw new BadRequestException({
            errorCode: 'INVALID_PROJECT_TYPE',
            message: `Unsupported project type: ${input.projectType}`,
          });
        }

        const updated = await tx.project.update({
          where: { id: locked.id },
          data: {
            ...(input.name !== undefined ? { title: input.name.trim() } : {}),
            ...(input.description !== undefined
              ? { description: input.description ? input.description.trim() : null }
              : {}),
            ...(input.projectType !== undefined ? { projectType: input.projectType } : {}),
            ...(input.coverImageUrl !== undefined
              ? { coverImageUrl: input.coverImageUrl ? input.coverImageUrl.trim() : null }
              : {}),
            updatedByUserId: actorUserId,
          },
          select: {
            id: true,
            workspaceId: true,
            title: true,
            description: true,
            projectType: true,
            status: true,
            coverImageUrl: true,
            updatedAt: true,
          },
        });

        await tx.projectActivity.create({
          data: {
            workspaceId: ctx.workspaceId,
            projectId: updated.id,
            actorUserId,
            activityType: 'PROJECT_UPDATED',
            summary: `Updated project settings (${Object.keys(input).join(', ')})`,
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'PROJECT_UPDATED',
            resourceType: 'PROJECT',
            resourceId: updated.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { updatedFields: Object.keys(input) },
          },
          tx,
        );

        return { project: { ...updated, name: updated.title } };
      },
    );
  }

  async archiveProject(
    actorUserId: string,
    workspaceId: string,
    projectId: string,
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WORKSPACE_ROLES,
      async (tx, ctx) => {
        const locked = await this.lockProject(tx, ctx.workspaceId, projectId);
        const pRole = await this.getProjectMemberRole(tx, ctx.workspaceId, projectId, actorUserId);
        assertProjectPermission(ctx.role, pRole, 'project.archive');

        if (locked.status !== ProjectStatus.ACTIVE) {
          throw new BadRequestException({
            errorCode: 'PROJECT_NOT_ACTIVE',
            message: `Cannot archive project in ${locked.status} state.`,
          });
        }

        const now = new Date();
        const updated = await tx.project.update({
          where: { id: locked.id },
          data: { status: ProjectStatus.ARCHIVED, archivedAt: now, updatedByUserId: actorUserId },
          select: { id: true, status: true, archivedAt: true },
        });

        await tx.projectActivity.create({
          data: {
            workspaceId: ctx.workspaceId,
            projectId: locked.id,
            actorUserId,
            activityType: 'PROJECT_ARCHIVED',
            summary: 'Archived project',
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'PROJECT_ARCHIVED',
            resourceType: 'PROJECT',
            resourceId: locked.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
          },
          tx,
        );

        return { project: updated };
      },
    );
  }

  async softDeleteProject(
    actorUserId: string,
    workspaceId: string,
    projectId: string,
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WORKSPACE_ROLES,
      async (tx, ctx) => {
        const locked = await this.lockProject(tx, ctx.workspaceId, projectId);
        const pRole = await this.getProjectMemberRole(tx, ctx.workspaceId, projectId, actorUserId);
        assertProjectPermission(ctx.role, pRole, 'project.delete');

        if (locked.status === ProjectStatus.DELETED) {
          throw new BadRequestException({
            errorCode: 'PROJECT_ALREADY_DELETED',
            message: 'Project is already soft-deleted.',
          });
        }

        const now = new Date();
        const retentionExpiresAt = new Date(
          now.getTime() + SOFT_DELETE_RETENTION_DAYS * 24 * 3600 * 1000,
        );

        const updated = await tx.project.update({
          where: { id: locked.id },
          data: {
            status: ProjectStatus.DELETED,
            deletedAt: now,
            retentionExpiresAt,
            updatedByUserId: actorUserId,
          },
          select: { id: true, status: true, deletedAt: true, retentionExpiresAt: true },
        });

        await tx.projectActivity.create({
          data: {
            workspaceId: ctx.workspaceId,
            projectId: locked.id,
            actorUserId,
            activityType: 'PROJECT_DELETED',
            summary: `Soft-deleted project (retained until ${retentionExpiresAt.toISOString()})`,
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'PROJECT_DELETED',
            resourceType: 'PROJECT',
            resourceId: locked.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { retentionExpiresAt: retentionExpiresAt.toISOString() },
          },
          tx,
        );

        return { project: updated };
      },
    );
  }

  async restoreProject(
    actorUserId: string,
    workspaceId: string,
    projectId: string,
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WORKSPACE_ROLES,
      async (tx, ctx) => {
        const locked = await this.lockProject(tx, ctx.workspaceId, projectId);
        const pRole = await this.getProjectMemberRole(tx, ctx.workspaceId, projectId, actorUserId);
        assertProjectPermission(ctx.role, pRole, 'project.restore');

        if (locked.status === ProjectStatus.ACTIVE) {
          throw new BadRequestException({
            errorCode: 'PROJECT_ALREADY_ACTIVE',
            message: 'Project is already active.',
          });
        }

        if (
          locked.status === ProjectStatus.DELETED &&
          locked.retention_expires_at &&
          locked.retention_expires_at.getTime() <= Date.now()
        ) {
          throw new BadRequestException({
            errorCode: 'PROJECT_RETENTION_EXPIRED',
            message: 'Soft-delete retention period has expired; project cannot be restored.',
          });
        }

        const updated = await tx.project.update({
          where: { id: locked.id },
          data: {
            status: ProjectStatus.ACTIVE,
            archivedAt: null,
            deletedAt: null,
            retentionExpiresAt: null,
            updatedByUserId: actorUserId,
          },
          select: { id: true, status: true, archivedAt: true, deletedAt: true },
        });

        await tx.projectActivity.create({
          data: {
            workspaceId: ctx.workspaceId,
            projectId: locked.id,
            actorUserId,
            activityType: 'PROJECT_RESTORED',
            summary: `Restored project from ${locked.status} to ACTIVE`,
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'PROJECT_RESTORED',
            resourceType: 'PROJECT',
            resourceId: locked.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { previousStatus: locked.status },
          },
          tx,
        );

        return { project: updated };
      },
    );
  }

  // ===========================================================================
  // PROJECT COLLABORATION & MEMBERS
  // ===========================================================================

  async listProjectMembers(actorUserId: string, workspaceId: string, projectId: string) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WORKSPACE_ROLES,
      async (tx, ctx) => {
        await this.lockProject(tx, ctx.workspaceId, projectId);
        const pRole = await this.getProjectMemberRole(tx, ctx.workspaceId, projectId, actorUserId);
        assertProjectPermission(ctx.role, pRole, 'project.read');

        const members = await tx.projectMember.findMany({
          where: { projectId, workspaceId: ctx.workspaceId },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            userId: true,
            role: true,
            createdAt: true,
            user: {
              select: {
                email: true,
                profile: { select: { displayName: true } },
              },
            },
          },
        });

        return {
          projectId,
          members: members.map((m) => ({
            id: m.id,
            userId: m.userId,
            email: m.user.email,
            displayName: m.user.profile?.displayName ?? m.user.email,
            role: m.role,
            createdAt: m.createdAt,
          })),
        };
      },
    );
  }

  async addProjectMember(
    actorUserId: string,
    workspaceId: string,
    projectId: string,
    input: { userId: string; role: ProjectMemberRole },
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WORKSPACE_ROLES,
      async (tx, ctx) => {
        const locked = await this.lockProject(tx, ctx.workspaceId, projectId);
        const pRole = await this.getProjectMemberRole(tx, ctx.workspaceId, projectId, actorUserId);
        assertProjectPermission(ctx.role, pRole, 'project.manage_members');

        if (locked.status !== ProjectStatus.ACTIVE) {
          throw new BadRequestException({
            errorCode: 'PROJECT_NOT_ACTIVE',
            message: 'Cannot add members to a non-active project.',
          });
        }

        if (input.role === ProjectMemberRole.OWNER) {
          throw new ForbiddenException({
            errorCode: 'USE_TRANSFER_OWNERSHIP',
            message: 'Project OWNER role can only be assigned via ownership transfer.',
          });
        }

        // Verify target user is an ACTIVE member of this same workspace (never outsiders!)
        const wsMember = await tx.workspaceMember.findUnique({
          where: {
            workspaceId_userId: { workspaceId: ctx.workspaceId, userId: input.userId },
          },
          select: { role: true, status: true },
        });
        if (!wsMember || wsMember.status !== WorkspaceMemberStatus.ACTIVE) {
          throw new ForbiddenException({
            errorCode: 'USER_NOT_IN_WORKSPACE',
            message: 'Only active members of this workspace can be added to a project.',
          });
        }

        assertProjectRoleWithinWorkspaceCeiling(wsMember.role, input.role);

        const existing = await tx.projectMember.findUnique({
          where: { projectId_userId: { projectId, userId: input.userId } },
          select: { id: true },
        });
        if (existing) {
          throw new ConflictException({
            errorCode: 'ALREADY_PROJECT_MEMBER',
            message: 'User is already a member of this project.',
          });
        }

        const created = await tx.projectMember.create({
          data: {
            workspaceId: ctx.workspaceId,
            projectId,
            userId: input.userId,
            role: input.role,
          },
          select: { id: true, userId: true, role: true, createdAt: true },
        });

        await tx.projectActivity.create({
          data: {
            workspaceId: ctx.workspaceId,
            projectId,
            actorUserId,
            activityType: 'PROJECT_MEMBER_ADDED',
            summary: `Added project member with role ${input.role}`,
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'PROJECT_MEMBER_ADDED',
            resourceType: 'PROJECT_MEMBER',
            resourceId: created.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { projectId, targetUserId: input.userId, role: input.role },
          },
          tx,
        );

        return { member: created };
      },
    );
  }

  async updateProjectMemberRole(
    actorUserId: string,
    workspaceId: string,
    projectId: string,
    memberId: string,
    nextRole: ProjectMemberRole,
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WORKSPACE_ROLES,
      async (tx, ctx) => {
        const locked = await this.lockProject(tx, ctx.workspaceId, projectId);
        const pRole = await this.getProjectMemberRole(tx, ctx.workspaceId, projectId, actorUserId);
        assertProjectPermission(ctx.role, pRole, 'project.manage_members');

        if (locked.status !== ProjectStatus.ACTIVE) {
          throw new BadRequestException({
            errorCode: 'PROJECT_NOT_ACTIVE',
            message: 'Cannot modify members of a non-active project.',
          });
        }

        const target = await tx.projectMember.findFirst({
          where: { id: memberId, projectId, workspaceId: ctx.workspaceId },
        });
        if (!target) {
          throw new NotFoundException({
            errorCode: 'PROJECT_MEMBER_NOT_FOUND',
            message: 'Project member not found.',
          });
        }

        if (target.role === ProjectMemberRole.OWNER) {
          throw new ForbiddenException({
            errorCode: 'PROJECT_OWNER_PROTECTED',
            message: 'Project OWNER cannot be demoted via role update; use transfer ownership.',
          });
        }

        if (nextRole === ProjectMemberRole.OWNER) {
          throw new ForbiddenException({
            errorCode: 'USE_TRANSFER_OWNERSHIP',
            message: 'Use project transfer ownership to promote a member to OWNER.',
          });
        }

        const targetWsMember = await tx.workspaceMember.findUnique({
          where: { workspaceId_userId: { workspaceId: ctx.workspaceId, userId: target.userId } },
          select: { role: true },
        });
        if (!targetWsMember) {
          throw new ForbiddenException({
            errorCode: 'USER_NOT_IN_WORKSPACE',
            message: 'Target user is no longer in this workspace.',
          });
        }

        assertProjectRoleWithinWorkspaceCeiling(targetWsMember.role, nextRole);

        const updated = await tx.projectMember.update({
          where: { id: target.id },
          data: { role: nextRole },
          select: { id: true, userId: true, role: true },
        });

        await tx.projectActivity.create({
          data: {
            workspaceId: ctx.workspaceId,
            projectId,
            actorUserId,
            activityType: 'PROJECT_MEMBER_ROLE_CHANGED',
            summary: `Changed member role from ${target.role} to ${nextRole}`,
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'PROJECT_MEMBER_ROLE_CHANGED',
            resourceType: 'PROJECT_MEMBER',
            resourceId: updated.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { projectId, targetUserId: target.userId, fromRole: target.role, toRole: nextRole },
          },
          tx,
        );

        return { member: updated };
      },
    );
  }

  async removeProjectMember(
    actorUserId: string,
    workspaceId: string,
    projectId: string,
    memberId: string,
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WORKSPACE_ROLES,
      async (tx, ctx) => {
        await this.lockProject(tx, ctx.workspaceId, projectId);
        const pRole = await this.getProjectMemberRole(tx, ctx.workspaceId, projectId, actorUserId);
        assertProjectPermission(ctx.role, pRole, 'project.manage_members');

        const target = await tx.projectMember.findFirst({
          where: { id: memberId, projectId, workspaceId: ctx.workspaceId },
        });
        if (!target) {
          throw new NotFoundException({
            errorCode: 'PROJECT_MEMBER_NOT_FOUND',
            message: 'Project member not found.',
          });
        }

        if (target.role === ProjectMemberRole.OWNER) {
          throw new ForbiddenException({
            errorCode: 'PROJECT_OWNER_PROTECTED',
            message: 'Project OWNER cannot be removed; transfer project ownership first.',
          });
        }

        await tx.projectMember.delete({ where: { id: target.id } });

        await tx.projectActivity.create({
          data: {
            workspaceId: ctx.workspaceId,
            projectId,
            actorUserId,
            activityType: 'PROJECT_MEMBER_REMOVED',
            summary: 'Removed project collaborator',
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'PROJECT_MEMBER_REMOVED',
            resourceType: 'PROJECT_MEMBER',
            resourceId: target.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { projectId, removedUserId: target.userId },
          },
          tx,
        );

        return { removed: true, memberId: target.id };
      },
    );
  }

  async transferProjectOwnership(
    actorUserId: string,
    workspaceId: string,
    projectId: string,
    targetMemberId: string,
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WORKSPACE_ROLES,
      async (tx, ctx) => {
        const locked = await this.lockProject(tx, ctx.workspaceId, projectId);
        if (locked.status !== ProjectStatus.ACTIVE) {
          throw new BadRequestException({
            errorCode: 'PROJECT_NOT_ACTIVE',
            message: 'Cannot transfer ownership of a non-active project.',
          });
        }

        // Lock all project_members for this project to serialize concurrent transfers
        const lockedMembers = await tx.$queryRaw<
          Array<{ id: string; user_id: string; role: ProjectMemberRole }>
        >`
          SELECT id, user_id, role
          FROM project_members
          WHERE project_id = ${projectId}::uuid AND workspace_id = ${ctx.workspaceId}::uuid
          FOR UPDATE
        `;

        const actorMember = lockedMembers.find((m) => m.user_id === actorUserId) ?? null;
        assertProjectPermission(
          ctx.role,
          actorMember?.role ?? null,
          'project.transfer_ownership',
        );

        const currentOwner = lockedMembers.find((m) => m.role === ProjectMemberRole.OWNER);
        if (
          ctx.role !== WorkspaceMemberRole.OWNER &&
          (!currentOwner || currentOwner.user_id !== actorUserId)
        ) {
          throw new ForbiddenException({
            errorCode: 'PROJECT_OWNERSHIP_ALREADY_TRANSFERRED',
            message: 'You are no longer the owner of this project.',
          });
        }

        const target = lockedMembers.find((m) => m.id === targetMemberId);
        if (!target) {
          throw new NotFoundException({
            errorCode: 'PROJECT_MEMBER_NOT_FOUND',
            message: 'Target project member not found.',
          });
        }
        if (target.role === ProjectMemberRole.OWNER) {
          throw new BadRequestException({
            errorCode: 'ALREADY_PROJECT_OWNER',
            message: 'Target member is already the project owner.',
          });
        }

        const targetWsMember = await tx.workspaceMember.findUnique({
          where: { workspaceId_userId: { workspaceId: ctx.workspaceId, userId: target.user_id } },
          select: { role: true, status: true },
        });
        if (!targetWsMember || targetWsMember.status !== WorkspaceMemberStatus.ACTIVE) {
          throw new ForbiddenException({
            errorCode: 'USER_NOT_IN_WORKSPACE',
            message: 'Target user must be an active member of this workspace.',
          });
        }

        assertProjectRoleWithinWorkspaceCeiling(targetWsMember.role, ProjectMemberRole.OWNER);

        if (currentOwner) {
          await tx.projectMember.update({
            where: { id: currentOwner.id },
            data: { role: ProjectMemberRole.EDITOR },
          });
        }

        await tx.projectMember.update({
          where: { id: target.id },
          data: { role: ProjectMemberRole.OWNER },
        });

        await tx.projectActivity.create({
          data: {
            workspaceId: ctx.workspaceId,
            projectId,
            actorUserId,
            activityType: 'PROJECT_OWNERSHIP_TRANSFERRED',
            summary: 'Transferred project ownership',
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'PROJECT_OWNERSHIP_TRANSFERRED',
            resourceType: 'PROJECT',
            resourceId: projectId,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: {
              previousOwnerId: currentOwner?.user_id ?? null,
              newOwnerId: target.user_id,
            },
          },
          tx,
        );

        return {
          transferred: true,
          projectId,
          newOwnerUserId: target.user_id,
        };
      },
    );
  }
}
