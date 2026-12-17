import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  WorkspaceInvitationStatus,
  WorkspaceMemberRole,
  WorkspaceMemberStatus,
  WorkspaceStatus,
} from '@prisma/client';
import type { RateLimiterPort } from '../../common/security/rate-limiter.service.js';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { TenantContextService } from '../../infrastructure/database/tenant-context.service.js';
import { AuditLogService } from '../audit-governance/audit-log.service.js';
import type { RequestMeta } from '../identity-access/auth.service.js';
import { CryptoService } from '../identity-access/crypto.service.js';
import type { EmailDeliveryPort } from '../identity-access/email-delivery.port.js';
import { EMAIL_DELIVERY_TOKEN, RATE_LIMITER_TOKEN } from '../identity-access/tokens.js';
import { assertCanAssignRole, rolesWithPermission } from './workspace-rbac.js';

interface LockedInvitationRow {
  id: string;
  workspace_id: string;
  email: string;
  role: WorkspaceMemberRole;
  status: WorkspaceInvitationStatus;
  expires_at: Date;
}

const INVITATION_TTL_MS = 7 * 24 * 3600 * 1000; // 7 days

function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!local || !domain) return '***';
  const prefix = local.slice(0, Math.min(2, local.length));
  return `${prefix}***@${domain}`;
}

@Injectable()
export class WorkspaceInvitationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
    private readonly crypto: CryptoService,
    private readonly auditLog: AuditLogService,
    @Inject(EMAIL_DELIVERY_TOKEN) private readonly emailDelivery: EmailDeliveryPort,
    @Inject(RATE_LIMITER_TOKEN) private readonly rateLimiter: RateLimiterPort,
  ) {}

  async listInvitations(actorUserId: string, workspaceId: string) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      rolesWithPermission('workspace.invitations.read'),
      async (tx, ctx) => {
        const now = Date.now();
        const rows = await tx.workspaceInvitation.findMany({
          where: { workspaceId: ctx.workspaceId },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            email: true,
            role: true,
            status: true,
            expiresAt: true,
            acceptedAt: true,
            declinedAt: true,
            revokedAt: true,
            createdAt: true,
          },
        });

        return {
          workspaceId: ctx.workspaceId,
          invitations: rows.map((inv) => ({
            ...inv,
            effectiveStatus:
              inv.status === WorkspaceInvitationStatus.PENDING && inv.expiresAt.getTime() <= now
                ? WorkspaceInvitationStatus.EXPIRED
                : inv.status,
          })),
        };
      },
    );
  }

  async createInvitation(
    actorUserId: string,
    workspaceId: string,
    input: { email: string; role: WorkspaceMemberRole },
    meta: RequestMeta,
  ) {
    // Anti-spam rate limiting per workspace and actor
    await this.rateLimiter.consume(`ws-invite:ws:${workspaceId}`, {
      windowMs: 15 * 60_000,
      maxRequests: 30,
    });
    await this.rateLimiter.consume(`ws-invite:actor:${actorUserId}`, {
      windowMs: 15 * 60_000,
      maxRequests: 20,
    });

    const normalizedEmail = this.crypto.normalizeEmail(input.email);
    const rawToken = this.crypto.generateOpaqueToken(32);
    const tokenHash = this.crypto.sha256Hex(rawToken);
    const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);

    const created = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      rolesWithPermission('workspace.invitations.manage'),
      async (tx, ctx) => {
        assertCanAssignRole(ctx.role, input.role);

        const workspace = await tx.workspace.findUniqueOrThrow({
          where: { id: ctx.workspaceId },
          select: { id: true, name: true },
        });

        // Reject if invitee is already a member of this workspace
        const existingMember = await tx.workspaceMember.findFirst({
          where: {
            workspaceId: ctx.workspaceId,
            user: { email: normalizedEmail },
          },
          select: { id: true },
        });
        if (existingMember) {
          throw new ConflictException({
            errorCode: 'ALREADY_WORKSPACE_MEMBER',
            message: 'This user is already a member of the workspace.',
          });
        }

        // Expire any stale pending invitation for this email before checking active duplicates
        const existingPending = await tx.workspaceInvitation.findFirst({
          where: {
            workspaceId: ctx.workspaceId,
            email: normalizedEmail,
            status: WorkspaceInvitationStatus.PENDING,
          },
        });

        if (existingPending) {
          if (existingPending.expiresAt.getTime() <= Date.now()) {
            await tx.workspaceInvitation.update({
              where: { id: existingPending.id },
              data: { status: WorkspaceInvitationStatus.EXPIRED },
            });
          } else {
            throw new ConflictException({
              errorCode: 'INVITATION_ALREADY_PENDING',
              message: 'A pending invitation already exists for this email address.',
            });
          }
        }

        const invitation = await tx.workspaceInvitation.create({
          data: {
            workspaceId: ctx.workspaceId,
            email: normalizedEmail,
            role: input.role,
            status: WorkspaceInvitationStatus.PENDING,
            tokenHash,
            invitedByUserId: actorUserId,
            expiresAt,
          },
          select: {
            id: true,
            workspaceId: true,
            email: true,
            role: true,
            status: true,
            expiresAt: true,
            createdAt: true,
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'WORKSPACE_MEMBER_INVITED',
            resourceType: 'WORKSPACE_INVITATION',
            resourceId: invitation.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { invitedEmail: normalizedEmail, role: input.role },
          },
          tx,
        );

        return { invitation, workspaceName: workspace.name };
      },
    );

    await this.emailDelivery.send({
      to: normalizedEmail,
      template: 'WORKSPACE_INVITATION',
      token: rawToken,
      expiresAt,
      metadata: {
        workspaceName: created.workspaceName,
        role: input.role,
      },
    });

    // Never return raw invitation token in HTTP response
    return { invitation: created.invitation };
  }

  async revokeInvitation(
    actorUserId: string,
    workspaceId: string,
    invitationId: string,
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      rolesWithPermission('workspace.invitations.manage'),
      async (tx, ctx) => {
        const invitation = await tx.workspaceInvitation.findFirst({
          where: { id: invitationId, workspaceId: ctx.workspaceId },
        });
        if (!invitation) {
          throw new NotFoundException({
            errorCode: 'INVITATION_NOT_FOUND',
            message: 'Invitation not found.',
          });
        }
        if (invitation.status !== WorkspaceInvitationStatus.PENDING) {
          throw new BadRequestException({
            errorCode: 'INVITATION_NOT_PENDING',
            message: `Cannot revoke invitation in state ${invitation.status}.`,
          });
        }

        const updated = await tx.workspaceInvitation.update({
          where: { id: invitation.id },
          data: { status: WorkspaceInvitationStatus.REVOKED, revokedAt: new Date() },
          select: { id: true, status: true, revokedAt: true },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'WORKSPACE_INVITATION_REVOKED',
            resourceType: 'WORKSPACE_INVITATION',
            resourceId: invitation.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { invitedEmail: invitation.email },
          },
          tx,
        );

        return { invitation: updated };
      },
    );
  }

  async resendInvitation(
    actorUserId: string,
    workspaceId: string,
    invitationId: string,
    meta: RequestMeta,
  ) {
    await this.rateLimiter.consume(`ws-invite-resend:${workspaceId}:${invitationId}`, {
      windowMs: 15 * 60_000,
      maxRequests: 5,
    });

    const rawToken = this.crypto.generateOpaqueToken(32);
    const tokenHash = this.crypto.sha256Hex(rawToken);
    const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);

    const resent = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      rolesWithPermission('workspace.invitations.manage'),
      async (tx, ctx) => {
        const invitation = await tx.workspaceInvitation.findFirst({
          where: { id: invitationId, workspaceId: ctx.workspaceId },
          include: { workspace: { select: { name: true } } },
        });
        if (!invitation) {
          throw new NotFoundException({
            errorCode: 'INVITATION_NOT_FOUND',
            message: 'Invitation not found.',
          });
        }
        if (invitation.status !== WorkspaceInvitationStatus.PENDING) {
          throw new BadRequestException({
            errorCode: 'INVITATION_NOT_PENDING',
            message: `Cannot resend invitation in state ${invitation.status}.`,
          });
        }

        const updated = await tx.workspaceInvitation.update({
          where: { id: invitation.id },
          data: { tokenHash, expiresAt },
          select: { id: true, email: true, role: true, status: true, expiresAt: true },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'WORKSPACE_INVITATION_RESENT',
            resourceType: 'WORKSPACE_INVITATION',
            resourceId: invitation.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { invitedEmail: invitation.email },
          },
          tx,
        );

        return { invitation: updated, workspaceName: invitation.workspace.name };
      },
    );

    await this.emailDelivery.send({
      to: resent.invitation.email,
      template: 'WORKSPACE_INVITATION',
      token: rawToken,
      expiresAt,
      metadata: {
        workspaceName: resent.workspaceName,
        role: resent.invitation.role,
      },
    });

    return { invitation: resent.invitation };
  }

  /**
   * Non-leaking invitation preview using transaction-local RLS `app.current_invitation_token_hash`.
   * Exposes ONLY minimal metadata (workspaceName, role, masked email, status, expiresAt).
   */
  async previewInvitation(rawToken: string) {
    const tokenHash = this.crypto.sha256Hex(rawToken.trim());

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_invitation_token_hash', ${tokenHash}, true)`;

      const inv = await tx.workspaceInvitation.findUnique({
        where: { tokenHash },
        select: {
          status: true,
          role: true,
          email: true,
          expiresAt: true,
          workspace: { select: { name: true, status: true, deletedAt: true } },
        },
      });

      if (
        !inv ||
        inv.workspace.deletedAt !== null ||
        inv.workspace.status !== WorkspaceStatus.ACTIVE ||
        inv.status !== WorkspaceInvitationStatus.PENDING ||
        inv.expiresAt.getTime() <= Date.now()
      ) {
        throw new NotFoundException({
          errorCode: 'INVITATION_INVALID_OR_EXPIRED',
          message: 'Invitation is invalid, revoked, or has expired.',
        });
      }

      return {
        workspaceName: inv.workspace.name,
        role: inv.role,
        invitedEmailMasked: maskEmail(inv.email),
        status: inv.status,
        expiresAt: inv.expiresAt,
      };
    });
  }

  /**
   * Concurrency-safe invitation acceptance using PostgreSQL `FOR UPDATE` row lock
   * and transaction-local RLS token hash context.
   * Two simultaneous accept requests can NEVER create duplicate memberships or both succeed.
   */
  async acceptInvitation(
    actorUserId: string,
    actorEmail: string,
    sessionId: string,
    rawToken: string,
    meta: RequestMeta,
  ) {
    const tokenHash = this.crypto.sha256Hex(rawToken.trim());
    const normalizedActorEmail = this.crypto.normalizeEmail(actorEmail);

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_invitation_token_hash', ${tokenHash}, true)`;

      const locked = await tx.$queryRaw<LockedInvitationRow[]>`
        SELECT id, workspace_id, email, role, status, expires_at
        FROM workspace_invitations
        WHERE token_hash = ${tokenHash}
        FOR UPDATE
      `;

      const inv = locked[0];
      if (!inv) {
        throw new NotFoundException({
          errorCode: 'INVITATION_INVALID_OR_EXPIRED',
          message: 'Invitation is invalid or has expired.',
        });
      }

      if (inv.status !== WorkspaceInvitationStatus.PENDING) {
        throw new BadRequestException({
          errorCode: 'INVITATION_ALREADY_CONSUMED',
          message: `Invitation cannot be accepted because its status is ${inv.status}.`,
        });
      }

      if (inv.expires_at.getTime() <= Date.now()) {
        await tx.workspaceInvitation.update({
          where: { id: inv.id },
          data: { status: WorkspaceInvitationStatus.EXPIRED },
        });
        throw new BadRequestException({
          errorCode: 'INVITATION_EXPIRED',
          message: 'Invitation has expired.',
        });
      }

      // Prevent email hijacking: accepting user's email must strictly match invited email
      if (this.crypto.normalizeEmail(inv.email) !== normalizedActorEmail) {
        await this.auditLog.record(
          {
            workspaceId: inv.workspace_id,
            actorUserId,
            actorRole: 'USER',
            action: 'WORKSPACE_INVITATION_EMAIL_MISMATCH',
            resourceType: 'WORKSPACE_INVITATION',
            resourceId: inv.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
          },
          tx,
        );
        throw new ForbiddenException({
          errorCode: 'INVITATION_EMAIL_MISMATCH',
          message: 'This invitation was issued to a different email address.',
        });
      }

      const workspace = await tx.workspace.findUnique({
        where: { id: inv.workspace_id },
        select: { id: true, name: true, slug: true, status: true, deletedAt: true },
      });
      if (!workspace || workspace.deletedAt !== null || workspace.status !== WorkspaceStatus.ACTIVE) {
        throw new ForbiddenException({
          errorCode: 'WORKSPACE_NOT_ACTIVE',
          message: 'Target workspace is not active.',
        });
      }

      const existingMember = await tx.workspaceMember.findUnique({
        where: {
          workspaceId_userId: { workspaceId: inv.workspace_id, userId: actorUserId },
        },
        select: { id: true },
      });
      if (existingMember) {
        throw new ConflictException({
          errorCode: 'ALREADY_WORKSPACE_MEMBER',
          message: 'You are already a member of this workspace.',
        });
      }

      const now = new Date();
      const updated = await tx.workspaceInvitation.updateMany({
        where: { id: inv.id, status: WorkspaceInvitationStatus.PENDING },
        data: { status: WorkspaceInvitationStatus.ACCEPTED, acceptedAt: now },
      });
      if (updated.count !== 1) {
        throw new BadRequestException({
          errorCode: 'INVITATION_ALREADY_CONSUMED',
          message: 'Invitation was already accepted.',
        });
      }

      const membership = await tx.workspaceMember.create({
        data: {
          workspaceId: inv.workspace_id,
          userId: actorUserId,
          role: inv.role,
          status: WorkspaceMemberStatus.ACTIVE,
        },
        select: { id: true, workspaceId: true, role: true, status: true },
      });

      await tx.session.update({
        where: { id: sessionId },
        data: { activeWorkspaceId: inv.workspace_id },
      });

      await this.auditLog.record(
        {
          workspaceId: inv.workspace_id,
          actorUserId,
          actorRole: inv.role,
          action: 'WORKSPACE_INVITATION_ACCEPTED',
          resourceType: 'WORKSPACE_INVITATION',
          resourceId: inv.id,
          requestId: meta.requestId,
          ipAddress: meta.ip,
          userAgent: meta.userAgent,
          metadata: { membershipId: membership.id, role: inv.role },
        },
        tx,
      );

      return {
        accepted: true,
        workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
        membership,
      };
    });
  }

  async declineInvitation(
    actorUserId: string,
    actorEmail: string,
    rawToken: string,
    meta: RequestMeta,
  ) {
    const tokenHash = this.crypto.sha256Hex(rawToken.trim());
    const normalizedActorEmail = this.crypto.normalizeEmail(actorEmail);

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_invitation_token_hash', ${tokenHash}, true)`;

      const locked = await tx.$queryRaw<LockedInvitationRow[]>`
        SELECT id, workspace_id, email, role, status, expires_at
        FROM workspace_invitations
        WHERE token_hash = ${tokenHash}
        FOR UPDATE
      `;
      const inv = locked[0];
      if (!inv || inv.status !== WorkspaceInvitationStatus.PENDING) {
        throw new NotFoundException({
          errorCode: 'INVITATION_INVALID_OR_EXPIRED',
          message: 'Pending invitation not found.',
        });
      }

      if (this.crypto.normalizeEmail(inv.email) !== normalizedActorEmail) {
        throw new ForbiddenException({
          errorCode: 'INVITATION_EMAIL_MISMATCH',
          message: 'This invitation was issued to a different email address.',
        });
      }

      await tx.workspaceInvitation.update({
        where: { id: inv.id },
        data: { status: WorkspaceInvitationStatus.DECLINED, declinedAt: new Date() },
      });

      await this.auditLog.record(
        {
          workspaceId: inv.workspace_id,
          actorUserId,
          actorRole: 'USER',
          action: 'WORKSPACE_INVITATION_DECLINED',
          resourceType: 'WORKSPACE_INVITATION',
          resourceId: inv.id,
          requestId: meta.requestId,
          ipAddress: meta.ip,
          userAgent: meta.userAgent,
        },
        tx,
      );

      return { declined: true };
    });
  }
}
