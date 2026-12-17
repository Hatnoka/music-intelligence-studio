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
import { z } from 'zod';
import type { RequestMeta } from '../identity-access/auth.service.js';
import { AuthGuard, type AuthenticatedRequest } from '../identity-access/guards/auth.guard.js';
import { AudioPreprocessingService } from './audio-preprocessing.service.js';

const createPreprocessingJobSchema = z.object({
  mediaAssetId: z.string().uuid(),
  profileId: z.string().min(1).max(64).optional(),
  profileVersion: z.string().min(1).max(32).optional(),
  idempotencyKey: z.string().min(1).max(160).optional(),
  maxAttempts: z.coerce.number().int().min(1).max(10).optional(),
  maxFileSizeBytes: z.coerce.number().int().positive().max(524_288_000).optional(),
  maxDurationSec: z.coerce.number().positive().max(7200).optional(),
  maxSegmentDurationSec: z.coerce.number().positive().max(1800).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});

function getMeta(req: AuthenticatedRequest): RequestMeta {
  const reqId = req.headers['x-request-id'];
  return {
    requestId: typeof reqId === 'string' && reqId ? reqId : 'req_preprocessing',
    ip: req.ip ?? req.socket?.remoteAddress,
    userAgent: req.headers['user-agent'],
  };
}

@Controller('api/v1/workspaces/:workspaceId/audio-preprocessing')
@UseGuards(AuthGuard)
export class AudioPreprocessingController {
  constructor(private readonly preprocessingService: AudioPreprocessingService) {}

  @Get('profiles')
  async listProfiles(@Param('workspaceId') workspaceId: string, @Req() req: AuthenticatedRequest) {
    return this.preprocessingService.listProfiles(req.auth!.userId, workspaceId, getMeta(req));
  }

  @Post('jobs')
  @HttpCode(HttpStatus.ACCEPTED)
  async createJob(
    @Param('workspaceId') workspaceId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = createPreprocessingJobSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        message: 'Invalid audio preprocessing job payload.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    return this.preprocessingService.createPreprocessingJob(
      req.auth!.userId,
      workspaceId,
      parsed.data,
      getMeta(req),
    );
  }

  @Get('jobs/:jobId')
  async getJob(
    @Param('workspaceId') workspaceId: string,
    @Param('jobId') jobId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.preprocessingService.getPreprocessingJob(req.auth!.userId, workspaceId, jobId);
  }

  @Post('jobs/:jobId/sync')
  @HttpCode(HttpStatus.OK)
  async syncJob(
    @Param('workspaceId') workspaceId: string,
    @Param('jobId') jobId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.preprocessingService.syncPreprocessingJobStatus(
      req.auth!.userId,
      workspaceId,
      jobId,
      getMeta(req),
    );
  }

  @Get('jobs/:jobId/artifact-url')
  async getArtifactUrl(
    @Param('workspaceId') workspaceId: string,
    @Param('jobId') jobId: string,
    @Query('segmentIndex') rawSegmentIndex: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    let segmentIndex: number | undefined;
    if (rawSegmentIndex !== undefined) {
      const parsed = Number.parseInt(rawSegmentIndex, 10);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          message: 'segmentIndex must be a non-negative integer.',
        });
      }
      segmentIndex = parsed;
    }
    return this.preprocessingService.getProcessedArtifactDownloadUrl(
      req.auth!.userId,
      workspaceId,
      jobId,
      segmentIndex,
      getMeta(req),
    );
  }

  @Post('jobs/:jobId/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelJob(
    @Param('workspaceId') workspaceId: string,
    @Param('jobId') jobId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.preprocessingService.cancelPreprocessingJob(
      req.auth!.userId,
      workspaceId,
      jobId,
      getMeta(req),
    );
  }
}
