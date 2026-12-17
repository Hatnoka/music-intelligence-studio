import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { InstrumentTypeSchema } from '../ai-integration/ai-contract.schemas.js';
import type { RequestMeta } from '../identity-access/auth.service.js';
import { AuthGuard, type AuthenticatedRequest } from '../identity-access/guards/auth.guard.js';
import { TranscriptionService } from './transcription.service.js';

const createTranscriptionJobSchema = z.object({
  projectId: z.string().uuid(),
  mediaAssetId: z.string().uuid(),
  preprocessingJobId: z.string().uuid().optional(),
  instrument: InstrumentTypeSchema.optional(),
  providerId: z.string().max(64).optional(),
  modelId: z.string().max(64).optional(),
  modelVersion: z.string().max(64).optional(),
  maxAttempts: z.coerce.number().int().min(1).max(10).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});

function getMeta(req: AuthenticatedRequest): RequestMeta {
  const reqId = req.headers['x-request-id'];
  return {
    requestId: typeof reqId === 'string' && reqId ? reqId : 'req_transcription',
    ip: req.ip ?? req.socket?.remoteAddress,
    userAgent: req.headers['user-agent'],
  };
}

@Controller('api/v1/workspaces/:workspaceId/transcriptions')
@UseGuards(AuthGuard)
export class TranscriptionController {
  constructor(private readonly transcriptionService: TranscriptionService) {}

  @Get('models')
  async listModels(@Param('workspaceId') workspaceId: string, @Req() req: AuthenticatedRequest) {
    return this.transcriptionService.listAvailableModels(req.auth!.userId, workspaceId, getMeta(req));
  }

  @Get('metrics')
  async getMetrics(@Param('workspaceId') workspaceId: string, @Req() req: AuthenticatedRequest) {
    return this.transcriptionService.getObservabilityMetrics(req.auth!.userId, workspaceId);
  }

  @Post('jobs')
  @HttpCode(HttpStatus.ACCEPTED)
  async createJob(
    @Param('workspaceId') workspaceId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = createTranscriptionJobSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        message: 'Invalid transcription job creation payload.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    return this.transcriptionService.createTranscriptionJob(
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
    return this.transcriptionService.getTranscriptionJob(req.auth!.userId, workspaceId, jobId);
  }

  @Post('jobs/:jobId/sync')
  @HttpCode(HttpStatus.OK)
  async syncJob(
    @Param('workspaceId') workspaceId: string,
    @Param('jobId') jobId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.transcriptionService.syncJobStatusFromAiService(
      req.auth!.userId,
      workspaceId,
      jobId,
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
    return this.transcriptionService.cancelTranscriptionJob(
      req.auth!.userId,
      workspaceId,
      jobId,
      getMeta(req),
    );
  }
}
