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
import { ScoreRevisionSource } from '@prisma/client';
import { z } from 'zod';
import type { RequestMeta } from '../identity-access/auth.service.js';
import { AuthGuard, type AuthenticatedRequest } from '../identity-access/guards/auth.guard.js';
import { ScoreService } from './score.service.js';

const createScoreSchema = z.object({
  projectId: z.string().uuid(),
  title: z.string().trim().min(1).max(200),
  ppq: z.coerce.number().int().min(24).max(15_360).optional(),
  tempoBpm: z.coerce.number().finite().min(10).max(999).optional(),
  timeSignature: z
    .object({
      numerator: z.coerce.number().int().min(1).max(64),
      denominator: z.coerce.number().int().refine((v) => [1, 2, 4, 8, 16, 32, 64].includes(v)),
    })
    .optional(),
  document: z.unknown().optional(),
  changeSummary: z.string().trim().max(500).optional(),
});

const createFromTranscriptionSchema = z.object({
  transcriptionJobId: z.string().uuid(),
  title: z.string().trim().min(1).max(200).optional(),
  ppq: z.coerce.number().int().min(24).max(15_360).optional(),
  tempoMap: z
    .array(
      z.object({
        tick: z.number().int().min(0),
        bpm: z.number().finite().min(10).max(999),
        source: z.string().max(64).nullable().optional(),
      }),
    )
    .optional(),
  timeSignatureMap: z
    .array(
      z.object({
        tick: z.number().int().min(0),
        numerator: z.number().int().min(1).max(64),
        denominator: z.number().int().refine((v) => [1, 2, 4, 8, 16, 32, 64].includes(v)),
      }),
    )
    .optional(),
  keySignatureMap: z
    .array(
      z.object({
        tick: z.number().int().min(0),
        fifths: z.number().int().min(-7).max(7),
        mode: z.enum(['major', 'minor']),
      }),
    )
    .optional(),
  changeSummary: z.string().trim().max(500).optional(),
});

const createRevisionSchema = z.object({
  expectedParentRevisionId: z.string().uuid(),
  expectedVersion: z.coerce.number().int().min(0).optional(),
  document: z.unknown(),
  source: z
    .enum([ScoreRevisionSource.USER_EDIT, ScoreRevisionSource.AI_ASSISTANT])
    .optional(),
  changeSummary: z.string().trim().max(500).optional(),
});

const restoreRevisionSchema = z.object({
  expectedParentRevisionId: z.string().uuid().optional(),
  expectedVersion: z.coerce.number().int().min(0).optional(),
  changeSummary: z.string().trim().max(500).optional(),
});

const listRevisionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  beforeRevisionNumber: z.coerce.number().int().min(1).optional(),
  order: z.enum(['asc', 'desc']).optional(),
});

const uuidSchema = z.string().uuid();

function assertUuidParam(value: string, field: string): void {
  if (!uuidSchema.safeParse(value).success) {
    throw new BadRequestException({
      errorCode: 'VALIDATION_ERROR',
      message: `Invalid UUID parameter for ${field}.`,
    });
  }
}

const listScoresQuerySchema = z.object({
  projectId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const diffQuerySchema = z.object({
  fromRevisionId: z.string().uuid(),
  toRevisionId: z.string().uuid(),
  format: z.enum(['legacy', 'structured']).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(2_000).optional(),
  matchingMode: z.enum(['auto', 'id_first', 'musical_only']).optional(),
});

function getMeta(req: AuthenticatedRequest): RequestMeta {
  const reqId = req.headers['x-request-id'];
  return {
    requestId: typeof reqId === 'string' && reqId ? reqId : 'req_music_ir',
    ip: req.ip ?? req.socket?.remoteAddress,
    userAgent: req.headers['user-agent'],
  };
}

@Controller('api/v1/workspaces/:workspaceId/scores')
@UseGuards(AuthGuard)
export class ScoresController {
  constructor(private readonly scoreService: ScoreService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createScore(
    @Param('workspaceId') workspaceId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = createScoreSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        message: 'Invalid score creation payload.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    return this.scoreService.createScore(req.auth!.userId, workspaceId, parsed.data, getMeta(req));
  }

  @Post('from-transcription')
  @HttpCode(HttpStatus.CREATED)
  async createFromTranscription(
    @Param('workspaceId') workspaceId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = createFromTranscriptionSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        message: 'Invalid transcription conversion payload.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    return this.scoreService.createScoreFromTranscription(
      req.auth!.userId,
      workspaceId,
      parsed.data,
      getMeta(req),
    );
  }

  @Get()
  async listScores(
    @Param('workspaceId') workspaceId: string,
    @Query() query: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = listScoresQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        message: 'Invalid score list query parameters.',
      });
    }
    return this.scoreService.listScores(req.auth!.userId, workspaceId, parsed.data);
  }

  @Get(':scoreId')
  async getScore(
    @Param('workspaceId') workspaceId: string,
    @Param('scoreId') scoreId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    assertUuidParam(workspaceId, 'workspaceId');
    assertUuidParam(scoreId, 'scoreId');
    return this.scoreService.getScore(req.auth!.userId, workspaceId, scoreId);
  }

  @Get(':scoreId/revisions')
  async listRevisions(
    @Param('workspaceId') workspaceId: string,
    @Param('scoreId') scoreId: string,
    @Query() query: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    assertUuidParam(workspaceId, 'workspaceId');
    assertUuidParam(scoreId, 'scoreId');
    const parsed = listRevisionsQuerySchema.safeParse(query ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        message: 'Invalid revision list query parameters.',
      });
    }
    return this.scoreService.listRevisions(req.auth!.userId, workspaceId, scoreId, parsed.data);
  }

  @Get(':scoreId/revisions/diff')
  async diffRevisions(
    @Param('workspaceId') workspaceId: string,
    @Param('scoreId') scoreId: string,
    @Query() query: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    assertUuidParam(workspaceId, 'workspaceId');
    assertUuidParam(scoreId, 'scoreId');
    const parsed = diffQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        message: 'fromRevisionId and toRevisionId UUID query parameters are required.',
      });
    }
    return this.scoreService.diffRevisions(
      req.auth!.userId,
      workspaceId,
      scoreId,
      parsed.data.fromRevisionId,
      parsed.data.toRevisionId,
      {
        format: parsed.data.format,
        offset: parsed.data.offset,
        limit: parsed.data.limit,
        matchingMode: parsed.data.matchingMode,
      },
    );
  }

  @Get(':scoreId/revisions/:revisionId')
  async getRevision(
    @Param('workspaceId') workspaceId: string,
    @Param('scoreId') scoreId: string,
    @Param('revisionId') revisionId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    assertUuidParam(workspaceId, 'workspaceId');
    assertUuidParam(scoreId, 'scoreId');
    assertUuidParam(revisionId, 'revisionId');
    return this.scoreService.getRevision(req.auth!.userId, workspaceId, scoreId, revisionId);
  }

  @Post(':scoreId/revisions')
  @HttpCode(HttpStatus.CREATED)
  async createRevision(
    @Param('workspaceId') workspaceId: string,
    @Param('scoreId') scoreId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    assertUuidParam(workspaceId, 'workspaceId');
    assertUuidParam(scoreId, 'scoreId');
    const parsed = createRevisionSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        message: 'Invalid score revision payload.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    return this.scoreService.createRevision(
      req.auth!.userId,
      workspaceId,
      scoreId,
      parsed.data,
      getMeta(req),
    );
  }

  @Post(':scoreId/revisions/:revisionId/restore')
  @HttpCode(HttpStatus.CREATED)
  async restoreRevision(
    @Param('workspaceId') workspaceId: string,
    @Param('scoreId') scoreId: string,
    @Param('revisionId') revisionId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    assertUuidParam(workspaceId, 'workspaceId');
    assertUuidParam(scoreId, 'scoreId');
    assertUuidParam(revisionId, 'revisionId');
    const parsed = restoreRevisionSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        message: 'Invalid revision restore payload.',
      });
    }
    return this.scoreService.restoreRevision(
      req.auth!.userId,
      workspaceId,
      scoreId,
      revisionId,
      parsed.data,
      getMeta(req),
    );
  }
}
