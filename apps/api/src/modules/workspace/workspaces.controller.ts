import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { WorkspaceMemberRole, WorkspaceType } from '@prisma/client';
import { z } from 'zod';
import type { RequestMeta } from '../identity-access/auth.service.js';
import { AuthGuard, type AuthenticatedRequest } from '../identity-access/guards/auth.guard.js';
import { WorkspaceInvitationService } from './workspace-invitation.service.js';
import { WorkspaceService } from './workspace.service.js';

const createWorkspaceSchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: z.string().trim().min(3).max(80).optional(),
  description: z.string().max(1000).optional(),
  logoUrl: z.string().url().max(500).optional(),
  type: z.enum(['PERSONAL', 'TEAM']).optional(),
});

const updateWorkspaceSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  slug: z.string().trim().min(3).max(80).optional(),
  description: z.string().max(1000).nullable().optional(),
  logoUrl: z.string().url().max(500).nullable().optional(),
});

const updateMemberRoleSchema = z.object({
  role: z.enum(['OWNER', 'ADMIN', 'EDITOR', 'MEMBER', 'VIEWER']),
});

const transferOwnershipSchema = z.object({
  targetMemberId: z.string().uuid(),
});

const createInvitationSchema = z.object({
  email: z.string().trim().email().max(320),
  role: z.enum(['OWNER', 'ADMIN', 'EDITOR', 'MEMBER', 'VIEWER']),
});

function parseOrThrow<T>(schema: z.ZodType<T>, body: unknown): T {
  const res = schema.safeParse(body);
  if (!res.success) {
    throw new BadRequestException({
      errorCode: 'VALIDATION_ERROR',
      message: 'Request validation failed.',
      details: res.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
    });
  }
  return res.data;
}

function getMeta(req: AuthenticatedRequest): RequestMeta {
  const reqId = req.headers['x-request-id'];
  return {
    requestId: typeof reqId === 'string' && reqId ? reqId : 'req_ws',
    ip: req.ip ?? req.socket?.remoteAddress,
    userAgent: req.headers['user-agent'],
  };
}

@Controller('api/v1/workspaces')
@UseGuards(AuthGuard)
export class WorkspacesController {
  constructor(
    private readonly workspaceService: WorkspaceService,
    private readonly invitationService: WorkspaceInvitationService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createWorkspace(@Body() body: unknown, @Req() req: AuthenticatedRequest) {
    const data = parseOrThrow(createWorkspaceSchema, body);
    return this.workspaceService.createWorkspace(
      req.auth!.userId,
      req.auth!.sessionId,
      { ...data, type: data.type as WorkspaceType | undefined },
      getMeta(req),
    );
  }

  @Get()
  async listWorkspaces(@Req() req: AuthenticatedRequest) {
    return this.workspaceService.listUserWorkspaces(req.auth!.userId, req.auth!.sessionId);
  }

  @Get(':workspaceId')
  async getWorkspace(
    @Param('workspaceId') workspaceId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.workspaceService.getWorkspace(req.auth!.userId, workspaceId);
  }

  @Patch(':workspaceId')
  async updateWorkspace(
    @Param('workspaceId') workspaceId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const data = parseOrThrow(updateWorkspaceSchema, body);
    return this.workspaceService.updateWorkspace(req.auth!.userId, workspaceId, data, getMeta(req));
  }

  @Post(':workspaceId/archive')
  @HttpCode(HttpStatus.OK)
  async archiveWorkspace(
    @Param('workspaceId') workspaceId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.workspaceService.archiveWorkspace(req.auth!.userId, workspaceId, getMeta(req));
  }

  @Post(':workspaceId/restore')
  @HttpCode(HttpStatus.OK)
  async restoreWorkspace(
    @Param('workspaceId') workspaceId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.workspaceService.restoreWorkspace(req.auth!.userId, workspaceId, getMeta(req));
  }

  @Post(':workspaceId/switch')
  @HttpCode(HttpStatus.OK)
  async switchWorkspace(
    @Param('workspaceId') workspaceId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.workspaceService.switchWorkspace(
      req.auth!.userId,
      req.auth!.sessionId,
      workspaceId,
      getMeta(req),
    );
  }

  // --- Members ---

  @Get(':workspaceId/members')
  async listMembers(
    @Param('workspaceId') workspaceId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.workspaceService.listMembers(req.auth!.userId, workspaceId);
  }

  @Get(':workspaceId/members/:memberId')
  async getMember(
    @Param('workspaceId') workspaceId: string,
    @Param('memberId') memberId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.workspaceService.getMember(req.auth!.userId, workspaceId, memberId);
  }

  @Patch(':workspaceId/members/:memberId/role')
  async updateMemberRole(
    @Param('workspaceId') workspaceId: string,
    @Param('memberId') memberId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const data = parseOrThrow(updateMemberRoleSchema, body);
    return this.workspaceService.updateMemberRole(
      req.auth!.userId,
      workspaceId,
      memberId,
      data.role as WorkspaceMemberRole,
      getMeta(req),
    );
  }

  @Delete(':workspaceId/members/:memberId')
  @HttpCode(HttpStatus.OK)
  async removeMember(
    @Param('workspaceId') workspaceId: string,
    @Param('memberId') memberId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.workspaceService.removeMember(
      req.auth!.userId,
      workspaceId,
      memberId,
      getMeta(req),
    );
  }

  @Post(':workspaceId/leave')
  @HttpCode(HttpStatus.OK)
  async leaveWorkspace(
    @Param('workspaceId') workspaceId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.workspaceService.leaveWorkspace(req.auth!.userId, workspaceId, getMeta(req));
  }

  @Post(':workspaceId/transfer-ownership')
  @HttpCode(HttpStatus.OK)
  async transferOwnership(
    @Param('workspaceId') workspaceId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const data = parseOrThrow(transferOwnershipSchema, body);
    return this.workspaceService.transferOwnership(
      req.auth!.userId,
      workspaceId,
      data.targetMemberId,
      getMeta(req),
    );
  }

  // --- Workspace Invitations ---

  @Get(':workspaceId/invitations')
  async listInvitations(
    @Param('workspaceId') workspaceId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.invitationService.listInvitations(req.auth!.userId, workspaceId);
  }

  @Post(':workspaceId/invitations')
  @HttpCode(HttpStatus.CREATED)
  async createInvitation(
    @Param('workspaceId') workspaceId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const data = parseOrThrow(createInvitationSchema, body);
    return this.invitationService.createInvitation(
      req.auth!.userId,
      workspaceId,
      { email: data.email, role: data.role as WorkspaceMemberRole },
      getMeta(req),
    );
  }

  @Post(':workspaceId/invitations/:invitationId/revoke')
  @HttpCode(HttpStatus.OK)
  async revokeInvitation(
    @Param('workspaceId') workspaceId: string,
    @Param('invitationId') invitationId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.invitationService.revokeInvitation(
      req.auth!.userId,
      workspaceId,
      invitationId,
      getMeta(req),
    );
  }

  @Post(':workspaceId/invitations/:invitationId/resend')
  @HttpCode(HttpStatus.OK)
  async resendInvitation(
    @Param('workspaceId') workspaceId: string,
    @Param('invitationId') invitationId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.invitationService.resendInvitation(
      req.auth!.userId,
      workspaceId,
      invitationId,
      getMeta(req),
    );
  }
}
