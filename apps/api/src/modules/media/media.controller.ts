import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { MediaAssetStatus } from '@prisma/client';
import { z } from 'zod';
import type { RequestMeta } from '../identity-access/auth.service.js';
import { AuthGuard, type AuthenticatedRequest } from '../identity-access/guards/auth.guard.js';
import { MediaService } from './media.service.js';

const createUploadSessionSchema = z.object({
  originalFilename: z.string().trim().min(1).max(255),
  declaredMimeType: z.string().trim().min(1).max(128),
  byteSize: z.coerce.number().int().positive(),
  sha256Hex: z.string().regex(/^[a-fA-F0-9]{64}$/),
  projectId: z.string().uuid().optional(),
  idempotencyKey: z.string().min(8).max(160).optional(),
});

const completeUploadSchema = z.object({
  parts: z
    .array(
      z.object({
        partNumber: z.number().int().min(1),
        etag: z.string().min(1),
      }),
    )
    .optional(),
});

const listMediaQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z
    .enum([
      'UPLOADING',
      'UPLOADED',
      'PROCESSING',
      'READY',
      'VERIFIED',
      'REJECTED',
      'FAILED',
      'DELETING',
      'DELETED',
      'PURGED',
    ])
    .optional(),
  format: z.string().max(32).optional(),
  projectId: z.string().uuid().optional(),
  search: z.string().trim().max(120).optional(),
});

const reconcileRequestSchema = z.object({
  idempotencyKey: z.string().min(4).max(160).optional(),
  batchLimit: z.coerce.number().int().min(1).max(1000).optional(),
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
    requestId: typeof reqId === 'string' && reqId ? reqId : 'req_media',
    ip: req.ip ?? req.socket?.remoteAddress,
    userAgent: req.headers['user-agent'],
  };
}

@Controller('api/v1/workspaces/:workspaceId/media')
@UseGuards(AuthGuard)
export class MediaController {
  constructor(private readonly mediaService: MediaService) {}

  @Get('quota')
  async getQuota(@Param('workspaceId') workspaceId: string, @Req() req: AuthenticatedRequest) {
    return this.mediaService.getStorageQuota(req.auth!.userId, workspaceId);
  }

  @Post('upload-sessions')
  @HttpCode(HttpStatus.CREATED)
  async createUploadSession(
    @Param('workspaceId') workspaceId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const data = parseOrThrow(createUploadSessionSchema, body);
    return this.mediaService.createUploadSession(req.auth!.userId, workspaceId, data, getMeta(req));
  }

  @Post('upload-sessions/:sessionId/complete')
  @HttpCode(HttpStatus.OK)
  async completeUploadSession(
    @Param('workspaceId') workspaceId: string,
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const data = parseOrThrow(completeUploadSchema, body ?? {});
    return this.mediaService.completeUploadSession(
      req.auth!.userId,
      workspaceId,
      sessionId,
      data,
      getMeta(req),
    );
  }

  @Post('upload-sessions/:sessionId/abort')
  @HttpCode(HttpStatus.OK)
  async abortUploadSession(
    @Param('workspaceId') workspaceId: string,
    @Param('sessionId') sessionId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.mediaService.abortUploadSession(
      req.auth!.userId,
      workspaceId,
      sessionId,
      getMeta(req),
    );
  }

  @Get('assets')
  async listAssets(
    @Param('workspaceId') workspaceId: string,
    @Query() rawQuery: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
  ) {
    const query = parseOrThrow(listMediaQuerySchema, rawQuery);
    return this.mediaService.listAssets(req.auth!.userId, workspaceId, {
      ...query,
      status: query.status as MediaAssetStatus | undefined,
    });
  }

  @Get('assets/:assetId')
  async getAsset(
    @Param('workspaceId') workspaceId: string,
    @Param('assetId') assetId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.mediaService.getAsset(req.auth!.userId, workspaceId, assetId);
  }

  @Get('assets/:assetId/download-url')
  @Header('Cache-Control', 'private, no-store, max-age=0')
  async getDownloadUrl(
    @Param('workspaceId') workspaceId: string,
    @Param('assetId') assetId: string,
    @Query('mode') mode: string | undefined,
    @Query('projectId') projectId: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const safeMode = mode === 'preview' ? 'preview' : 'download';
    return this.mediaService.getPresignedDownloadUrl(
      req.auth!.userId,
      workspaceId,
      assetId,
      safeMode,
      getMeta(req),
      projectId,
    );
  }

  @Delete('assets/:assetId')
  @HttpCode(HttpStatus.OK)
  async deleteAsset(
    @Param('workspaceId') workspaceId: string,
    @Param('assetId') assetId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.mediaService.softDeleteAsset(req.auth!.userId, workspaceId, assetId, getMeta(req));
  }

  @Post('assets/:assetId/restore')
  @HttpCode(HttpStatus.OK)
  async restoreAsset(
    @Param('workspaceId') workspaceId: string,
    @Param('assetId') assetId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.mediaService.restoreAsset(req.auth!.userId, workspaceId, assetId, getMeta(req));
  }

  @Delete('assets/:assetId/permanent')
  @HttpCode(HttpStatus.OK)
  async permanentlyDeleteAsset(
    @Param('workspaceId') workspaceId: string,
    @Param('assetId') assetId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.mediaService.permanentlyDeleteAsset(
      req.auth!.userId,
      workspaceId,
      assetId,
      getMeta(req),
    );
  }

  @Post('assets/:assetId/retry-verification')
  @HttpCode(HttpStatus.OK)
  async retryDeadLetterAsset(
    @Param('workspaceId') workspaceId: string,
    @Param('assetId') assetId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.mediaService.retryDeadLetterAsset(
      req.auth!.userId,
      workspaceId,
      assetId,
      getMeta(req),
    );
  }

  @Post('reconcile')
  @HttpCode(HttpStatus.ACCEPTED)
  async enqueueReconciliation(
    @Param('workspaceId') workspaceId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const data = parseOrThrow(reconcileRequestSchema, body ?? {});
    return this.mediaService.enqueueWorkspaceReconciliation(
      req.auth!.userId,
      workspaceId,
      data,
      getMeta(req),
    );
  }

  @Get('reconcile/:jobId')
  async getReconciliationJob(
    @Param('workspaceId') workspaceId: string,
    @Param('jobId') jobId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.mediaService.getReconciliationJob(req.auth!.userId, workspaceId, jobId);
  }
}
