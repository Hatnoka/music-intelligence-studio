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
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ProjectMemberRole, ProjectStatus } from '@prisma/client';
import { z } from 'zod';
import type { RequestMeta } from '../identity-access/auth.service.js';
import { AuthGuard, type AuthenticatedRequest } from '../identity-access/guards/auth.guard.js';
import { ALLOWED_PROJECT_TYPES, type ProjectTypeCode } from './project-rbac.js';
import { ProjectService } from './project.service.js';

const createProjectSchema = z.object({
  name: z.string().trim().min(2).max(200),
  description: z.string().max(2000).optional(),
  projectType: z.enum(ALLOWED_PROJECT_TYPES).optional(),
  coverImageUrl: z.string().url().max(500).optional(),
});

const updateProjectSchema = z.object({
  name: z.string().trim().min(2).max(200).optional(),
  description: z.string().max(2000).nullable().optional(),
  projectType: z.enum(ALLOWED_PROJECT_TYPES).optional(),
  coverImageUrl: z.string().url().max(500).nullable().optional(),
});

const addProjectMemberSchema = z.object({
  userId: z.string().uuid(),
  role: z.enum(['OWNER', 'EDITOR', 'VIEWER']),
});

const updateProjectMemberSchema = z.object({
  role: z.enum(['OWNER', 'EDITOR', 'VIEWER']),
});

const transferProjectOwnershipSchema = z.object({
  targetMemberId: z.string().uuid(),
});

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['ACTIVE', 'ARCHIVED', 'DELETED']).optional(),
  projectType: z.string().max(64).optional(),
  search: z.string().trim().max(120).optional(),
  sortBy: z.enum(['updatedAt', 'createdAt', 'title']).default('updatedAt'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
});

function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown): T {
  const res = schema.safeParse(input);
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
    requestId: typeof reqId === 'string' && reqId ? reqId : 'req_prj',
    ip: req.ip ?? req.socket?.remoteAddress,
    userAgent: req.headers['user-agent'],
  };
}

@Controller('api/v1/workspaces/:workspaceId/projects')
@UseGuards(AuthGuard)
export class ProjectsController {
  constructor(private readonly projectService: ProjectService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createProject(
    @Param('workspaceId') workspaceId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const data = parseOrThrow(createProjectSchema, body);
    return this.projectService.createProject(
      req.auth!.userId,
      workspaceId,
      { ...data, projectType: data.projectType as ProjectTypeCode | undefined },
      getMeta(req),
    );
  }

  @Get()
  async listProjects(
    @Param('workspaceId') workspaceId: string,
    @Query() rawQuery: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
  ) {
    const query = parseOrThrow(listQuerySchema, rawQuery);
    return this.projectService.listProjects(req.auth!.userId, workspaceId, {
      ...query,
      status: query.status as ProjectStatus | undefined,
    });
  }

  @Get(':projectId')
  async getProject(
    @Param('workspaceId') workspaceId: string,
    @Param('projectId') projectId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.projectService.getProject(req.auth!.userId, workspaceId, projectId);
  }

  @Patch(':projectId')
  async updateProject(
    @Param('workspaceId') workspaceId: string,
    @Param('projectId') projectId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const data = parseOrThrow(updateProjectSchema, body);
    return this.projectService.updateProject(
      req.auth!.userId,
      workspaceId,
      projectId,
      { ...data, projectType: data.projectType as ProjectTypeCode | undefined },
      getMeta(req),
    );
  }

  @Post(':projectId/archive')
  @HttpCode(HttpStatus.OK)
  async archiveProject(
    @Param('workspaceId') workspaceId: string,
    @Param('projectId') projectId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.projectService.archiveProject(req.auth!.userId, workspaceId, projectId, getMeta(req));
  }

  @Post(':projectId/restore')
  @HttpCode(HttpStatus.OK)
  async restoreProject(
    @Param('workspaceId') workspaceId: string,
    @Param('projectId') projectId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.projectService.restoreProject(req.auth!.userId, workspaceId, projectId, getMeta(req));
  }

  @Delete(':projectId')
  @HttpCode(HttpStatus.OK)
  async deleteProject(
    @Param('workspaceId') workspaceId: string,
    @Param('projectId') projectId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.projectService.softDeleteProject(
      req.auth!.userId,
      workspaceId,
      projectId,
      getMeta(req),
    );
  }

  // --- Project Collaboration ---

  @Get(':projectId/members')
  async listMembers(
    @Param('workspaceId') workspaceId: string,
    @Param('projectId') projectId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.projectService.listProjectMembers(req.auth!.userId, workspaceId, projectId);
  }

  @Post(':projectId/members')
  @HttpCode(HttpStatus.CREATED)
  async addMember(
    @Param('workspaceId') workspaceId: string,
    @Param('projectId') projectId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const data = parseOrThrow(addProjectMemberSchema, body);
    return this.projectService.addProjectMember(
      req.auth!.userId,
      workspaceId,
      projectId,
      { userId: data.userId, role: data.role as ProjectMemberRole },
      getMeta(req),
    );
  }

  @Patch(':projectId/members/:memberId')
  async updateMember(
    @Param('workspaceId') workspaceId: string,
    @Param('projectId') projectId: string,
    @Param('memberId') memberId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const data = parseOrThrow(updateProjectMemberSchema, body);
    return this.projectService.updateProjectMemberRole(
      req.auth!.userId,
      workspaceId,
      projectId,
      memberId,
      data.role as ProjectMemberRole,
      getMeta(req),
    );
  }

  @Delete(':projectId/members/:memberId')
  @HttpCode(HttpStatus.OK)
  async removeMember(
    @Param('workspaceId') workspaceId: string,
    @Param('projectId') projectId: string,
    @Param('memberId') memberId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.projectService.removeProjectMember(
      req.auth!.userId,
      workspaceId,
      projectId,
      memberId,
      getMeta(req),
    );
  }

  @Post(':projectId/transfer-ownership')
  @HttpCode(HttpStatus.OK)
  async transferOwnership(
    @Param('workspaceId') workspaceId: string,
    @Param('projectId') projectId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const data = parseOrThrow(transferProjectOwnershipSchema, body);
    return this.projectService.transferProjectOwnership(
      req.auth!.userId,
      workspaceId,
      projectId,
      data.targetMemberId,
      getMeta(req),
    );
  }
}
