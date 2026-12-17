import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import {
  ScoreRevisionSource,
  TranscriptionJobStatus,
  WorkspaceMemberRole,
} from '@prisma/client';
import { diffMusicScores } from '@mis/music-diff';
import {
  MUSIC_IR_SCHEMA_VERSION,
  MusicIrSerializationError,
  MusicIrValidationError,
  canonicalizeJson,
  convertTranscriptionResultToMusicIr,
  createEmptyPianoScore,
  diffMusicIrRevisions,
  synchronizeDerivedSeconds,
  validateMusicIr,
  type MusicIrKeySignatureEvent,
  type MusicIrScoreDocument,
  type MusicIrTempoEvent,
  type MusicIrTimeSignatureEvent,
  type TranscriptionResultInput,
} from '@mis/music-ir';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { TenantContextService } from '../../infrastructure/database/tenant-context.service.js';
import { CanonicalTranscriptionResultSchema } from '../ai-integration/ai-contract.schemas.js';
import { AuditLogService } from '../audit-governance/audit-log.service.js';
import type { RequestMeta } from '../identity-access/auth.service.js';
import { assertProjectPermission } from '../project/project-rbac.js';
import {
  ScoreRevisionStorageService,
  resolveInlineSnapshotMaxBytes,
  resolveMaxMusicIrDocumentBytes,
} from './score-revision-storage.service.js';

const ALL_WS_ROLES: readonly WorkspaceMemberRole[] = [
  WorkspaceMemberRole.OWNER,
  WorkspaceMemberRole.ADMIN,
  WorkspaceMemberRole.EDITOR,
  WorkspaceMemberRole.MEMBER,
  WorkspaceMemberRole.VIEWER,
];

interface LockedScoreRow {
  id: string;
  workspace_id: string;
  project_id: string;
  title: string;
  current_revision_id: string | null;
  version: number;
  deleted_at: Date | null;
}

function mapMusicIrError(err: unknown): never {
  if (err instanceof MusicIrSerializationError) {
    if (err.code === 'DOCUMENT_TOO_LARGE') {
      throw new PayloadTooLargeException({
        errorCode: 'MUSIC_IR_DOCUMENT_TOO_LARGE',
        message: err.message,
      });
    }
    throw new BadRequestException({
      errorCode: err.code,
      message: err.message,
    });
  }
  if (err instanceof MusicIrValidationError) {
    const tooLarge = err.issues.some((i) => i.code === 'DOCUMENT_TOO_LARGE');
    if (tooLarge) {
      throw new PayloadTooLargeException({
        errorCode: 'MUSIC_IR_DOCUMENT_TOO_LARGE',
        message: err.message,
        details: err.issues,
      });
    }
    throw new BadRequestException({
      errorCode: 'MUSIC_IR_VALIDATION_FAILED',
      message: err.message,
      details: err.issues,
    });
  }
  throw err;
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a.toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.toLowerCase(), 'utf8');
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

interface RevisionHistoryRow {
  id: string;
  score_id: string;
  revision_number: number;
  parent_revision_id: string | null;
  parent_revision_number: number | null;
  restored_from_revision_id: string | null;
  restored_from_revision_number: number | null;
  author_user_id: string | null;
  author_display_name: string | null;
  source_transcription_job_id: string | null;
  source: ScoreRevisionSource;
  document_source_type: string | null;
  ir_schema_version: string;
  content_checksum_sha256: string;
  snapshot_byte_size: number;
  storage_mode: string;
  ppq: number;
  duration_ticks: number;
  track_count: number;
  note_count: number;
  initial_tempo_bpm: string | number | null;
  initial_time_num: number | null;
  initial_time_den: number | null;
  change_summary: string | null;
  created_at: Date;
}

function extractRevisionProjection(doc: MusicIrScoreDocument) {
  const initialTempo = doc.tempo_map[0]?.bpm;
  const initialTs = doc.time_signature_map[0];
  const initialKey = doc.key_signature_map[0];
  return {
    documentSourceType: doc.source_provenance?.source_type ?? null,
    initialTempoBpm:
      typeof initialTempo === 'number' && Number.isFinite(initialTempo) ? initialTempo : 120,
    initialTimeNum: initialTs?.numerator ?? 4,
    initialTimeDen: initialTs?.denominator ?? 4,
    initialKeyFifths: initialKey?.fifths ?? 0,
    metadataTitle: doc.title.slice(0, 200),
    metadataComposer: doc.metadata?.composer ?? null,
    metadataArranger: doc.metadata?.arranger ?? null,
  };
}

@Injectable()
export class ScoreService {
  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly revisionStorage: ScoreRevisionStorageService,
    private readonly auditLog: AuditLogService,
  ) {}

  /**
   * Authoritatively stamps server-controlled identity & lineage fields onto a client-submitted
   * Music IR document BEFORE validating all 3 layers (never trusts client workspace/project/score/revision IDs).
   */
  private validateAndStampClientDocument(params: {
    rawDocument: unknown;
    workspaceId: string;
    projectId: string;
    scoreId: string;
    revisionId: string;
    parentRevisionId: string | null;
    titleFallback?: string;
    nowIso: string;
    maxDocumentBytes?: number;
  }): MusicIrScoreDocument {
    const maxDocumentBytes = params.maxDocumentBytes ?? resolveMaxMusicIrDocumentBytes();

    // 1. Validate raw client payload first (catches oversized docs, unsupported schema_version, bad pitch/duration/IDs)
    const preCheck = validateMusicIr(params.rawDocument, { maxDocumentBytes });
    if (!preCheck.valid) {
      const tooLarge = preCheck.issues.some((i) => i.code === 'DOCUMENT_TOO_LARGE');
      if (tooLarge) {
        throw new PayloadTooLargeException({
          errorCode: 'MUSIC_IR_DOCUMENT_TOO_LARGE',
          message: preCheck.issues[0]?.message ?? 'Music IR document exceeds maximum byte size.',
          details: preCheck.issues,
        });
      }
      throw new BadRequestException({
        errorCode: 'MUSIC_IR_VALIDATION_FAILED',
        message: `Submitted Music IR document failed validation (${preCheck.issues.length} issue(s)).`,
        details: preCheck.issues,
      });
    }

    const parsed = params.rawDocument as MusicIrScoreDocument;
    // 2. Stamp authoritative tenant/project/score/revision lineage server-side
    const stamped = synchronizeDerivedSeconds({
      ...parsed,
      score_id: params.scoreId,
      workspace_id: params.workspaceId,
      project_id: params.projectId,
      revision_id: params.revisionId,
      parent_revision_id: params.parentRevisionId,
      title: parsed.title.trim() || params.titleFallback || 'Untitled Score',
      updated_at: params.nowIso,
    });

    // 3. Re-validate with full business constraints
    const postCheck = validateMusicIr(stamped, {
      expectedWorkspaceId: params.workspaceId,
      expectedProjectId: params.projectId,
      expectedScoreId: params.scoreId,
      maxDocumentBytes,
    });
    if (!postCheck.valid) {
      throw new BadRequestException({
        errorCode: 'MUSIC_IR_VALIDATION_FAILED',
        message: 'Music IR document failed server-side business validation.',
        details: postCheck.issues,
      });
    }

    return stamped;
  }

  /**
   * Creates a new Score + initial immutable Revision #1 (either empty piano score or client-supplied Music IR v1).
   */
  async createScore(
    actorUserId: string,
    workspaceId: string,
    input: {
      projectId: string;
      title: string;
      ppq?: number;
      tempoBpm?: number;
      timeSignature?: { numerator: number; denominator: number };
      document?: unknown;
      changeSummary?: string;
    },
    meta: RequestMeta,
    storageOpts?: { inlineMaxBytes?: number; maxDocumentBytes?: number },
  ) {
    const scoreId = randomUUID();
    const revisionId = randomUUID();
    const nowIso = new Date().toISOString();
    const trimmedTitle = input.title.trim();

    // 1. Verify workspace & project permission BEFORE any external object storage write
    await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const project = await tx.project.findFirst({
          where: { id: input.projectId, workspaceId: ctx.workspaceId, status: 'ACTIVE', deletedAt: null },
          select: { id: true },
        });
        if (!project) {
          throw new NotFoundException({
            errorCode: 'PROJECT_NOT_FOUND',
            message: 'Active project not found in this workspace.',
          });
        }
        const pm = await tx.projectMember.findFirst({
          where: { projectId: project.id, workspaceId: ctx.workspaceId, userId: actorUserId },
          select: { role: true },
        });
        assertProjectPermission(ctx.role, pm?.role ?? null, 'project.update');
      },
    );

    const doc: MusicIrScoreDocument =
      input.document !== undefined
        ? this.validateAndStampClientDocument({
            rawDocument: input.document,
            workspaceId,
            projectId: input.projectId,
            scoreId,
            revisionId,
            parentRevisionId: null,
            titleFallback: trimmedTitle,
            nowIso,
            maxDocumentBytes: storageOpts?.maxDocumentBytes,
          })
        : createEmptyPianoScore({
            scoreId,
            workspaceId,
            projectId: input.projectId,
            title: trimmedTitle,
            revisionId,
            parentRevisionId: null,
            ppq: input.ppq,
            tempoBpm: input.tempoBpm,
            timeSignature: input.timeSignature,
            nowIso,
          });

    let prepared: Awaited<ReturnType<ScoreRevisionStorageService['prepareMusicIrSnapshot']>>;
    try {
      prepared = await this.revisionStorage.prepareMusicIrSnapshot({
        document: doc,
        workspaceId,
        scoreId,
        revisionId,
        validationOptions: {
          expectedWorkspaceId: workspaceId,
          expectedProjectId: input.projectId,
          expectedScoreId: scoreId,
          maxDocumentBytes: storageOpts?.maxDocumentBytes,
        },
        inlineMaxBytes: storageOpts?.inlineMaxBytes,
      });
    } catch (err) {
      mapMusicIrError(err);
    }

    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const pm = await tx.projectMember.findFirst({
          where: { projectId: input.projectId, workspaceId: ctx.workspaceId, userId: actorUserId },
          select: { role: true },
        });
        assertProjectPermission(ctx.role, pm?.role ?? null, 'project.update');

        const score = await tx.score.create({
          data: {
            id: scoreId,
            workspaceId: ctx.workspaceId,
            projectId: input.projectId,
            title: doc.title.slice(0, 200),
          },
        });

        const revision = await this.revisionStorage.createImmutableRevision(
          tx,
          {
            revisionId,
            workspaceId: ctx.workspaceId,
            scoreId: score.id,
            revisionNumber: 1,
            authorUserId: actorUserId,
            source: ScoreRevisionSource.USER_EDIT,
            irSchemaVersion: MUSIC_IR_SCHEMA_VERSION,
            snapshotPayload: prepared.canonicalPayload,
            preSerializedJson: prepared.serializedJson,
            externalStorage: prepared.externalStorage,
            ppq: doc.ppq,
            durationTicks: doc.duration_ticks,
            trackCount: prepared.trackCount,
            noteCount: prepared.noteCount,
            ...extractRevisionProjection(doc),
            changeSummary: input.changeSummary ?? 'Initial score revision',
          },
          storageOpts?.inlineMaxBytes ?? resolveInlineSnapshotMaxBytes(),
        );

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'SCORE_CREATED',
            resourceType: 'SCORE',
            resourceId: score.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: {
              projectId: input.projectId,
              revisionId: revision.id,
              revisionNumber: revision.revisionNumber,
              storageMode: revision.storageMode,
              noteCount: prepared.noteCount,
              documentSourceType: doc.source_provenance?.source_type ?? null,
            },
          },
          tx,
        );

        return {
          score: {
            id: score.id,
            workspaceId: score.workspaceId,
            projectId: score.projectId,
            title: score.title,
            currentRevisionId: revision.id,
            version: 1,
            createdAt: score.createdAt,
          },
          revision: this.formatRevisionSummary(revision, {
            initialTempoBpm: doc.tempo_map[0]?.bpm ?? null,
            initialTimeSignature: doc.time_signature_map[0]
              ? {
                  numerator: doc.time_signature_map[0].numerator,
                  denominator: doc.time_signature_map[0].denominator,
                }
              : null,
            isCurrent: true,
          }),
          document: doc,
        };
      },
    );
  }

  /**
   * Converts an immutable completed `TranscriptionJob`'s `TranscriptionOutput` into a new
   * `Score` + immutable Revision #1 (`source = AI_TRANSCRIPTION`), preserving complete
   * provenance and never mutating the original transcription result.
   */
  async createScoreFromTranscription(
    actorUserId: string,
    workspaceId: string,
    input: {
      transcriptionJobId: string;
      title?: string;
      ppq?: number;
      tempoMap?: MusicIrTempoEvent[];
      timeSignatureMap?: MusicIrTimeSignatureEvent[];
      keySignatureMap?: MusicIrKeySignatureEvent[];
      changeSummary?: string;
    },
    meta: RequestMeta,
    storageOpts?: { inlineMaxBytes?: number; maxDocumentBytes?: number },
  ) {
    // 1. Load & verify immutable TranscriptionJob + TranscriptionOutput under RLS & project RBAC
    const loaded = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const job = await tx.transcriptionJob.findFirst({
          where: { id: input.transcriptionJobId, workspaceId: ctx.workspaceId },
          include: {
            project: { select: { id: true, title: true, status: true, deletedAt: true } },
            outputs: {
              where: { artifactType: 'CANONICAL_TRANSCRIPTION_RESULT_V1' },
              orderBy: { createdAt: 'asc' },
              take: 1,
            },
          },
        });
        if (!job) {
          throw new NotFoundException({
            errorCode: 'TRANSCRIPTION_JOB_NOT_FOUND',
            message: 'Transcription job not found in this workspace.',
          });
        }
        if (job.project.status !== 'ACTIVE' || job.project.deletedAt !== null) {
          throw new ConflictException({
            errorCode: 'PROJECT_NOT_ACTIVE',
            message: 'Cannot create score for an archived or deleted project.',
          });
        }

        const pm = await tx.projectMember.findFirst({
          where: { projectId: job.projectId, workspaceId: ctx.workspaceId, userId: actorUserId },
          select: { role: true },
        });
        assertProjectPermission(ctx.role, pm?.role ?? null, 'project.update');

        if (job.status !== TranscriptionJobStatus.COMPLETED) {
          throw new ConflictException({
            errorCode: 'TRANSCRIPTION_NOT_COMPLETED',
            message: `Transcription job in status ${job.status} cannot be converted to Music IR.`,
          });
        }

        const output = job.outputs[0];
        if (!output || output.resultJson === null || output.resultJson === undefined) {
          throw new ConflictException({
            errorCode: 'TRANSCRIPTION_RESULT_UNAVAILABLE',
            message: 'Canonical transcription result payload is not available for conversion.',
          });
        }

        const validatedRaw = CanonicalTranscriptionResultSchema.parse(output.resultJson);
        const canonicalBytes = JSON.stringify(canonicalizeJson(validatedRaw));
        const computedSha = createHash('sha256').update(canonicalBytes, 'utf8').digest('hex');
        if (!constantTimeHexEqual(computedSha, output.sha256Hex)) {
          throw new InternalServerErrorException({
            errorCode: 'TRANSCRIPTION_OUTPUT_CHECKSUM_MISMATCH',
            message: 'Stored immutable transcription output failed SHA-256 integrity verification.',
          });
        }

        return {
          jobId: job.id,
          projectId: job.projectId,
          projectTitle: job.project.title,
          outputSha256: output.sha256Hex,
          transcriptionResult: validatedRaw as unknown as TranscriptionResultInput,
        };
      },
    );

    const scoreId = randomUUID();
    const revisionId = randomUUID();
    const nowIso = new Date().toISOString();
    const title = (input.title?.trim() || `${loaded.projectTitle} — Piano Transcription`).slice(0, 200);

    const conversion = convertTranscriptionResultToMusicIr(loaded.transcriptionResult, {
      scoreId,
      workspaceId,
      projectId: loaded.projectId,
      title,
      revisionId,
      parentRevisionId: null,
      transcriptionJobId: loaded.jobId,
      transcriptionOutputSha256: loaded.outputSha256,
      ppq: input.ppq,
      tempoMap: input.tempoMap,
      timeSignatureMap: input.timeSignatureMap,
      keySignatureMap: input.keySignatureMap,
      convertedAt: nowIso,
    });

    let prepared: Awaited<ReturnType<ScoreRevisionStorageService['prepareMusicIrSnapshot']>>;
    try {
      prepared = await this.revisionStorage.prepareMusicIrSnapshot({
        document: conversion.document,
        workspaceId,
        scoreId,
        revisionId,
        validationOptions: {
          expectedWorkspaceId: workspaceId,
          expectedProjectId: loaded.projectId,
          expectedScoreId: scoreId,
          maxDocumentBytes: storageOpts?.maxDocumentBytes,
        },
        inlineMaxBytes: storageOpts?.inlineMaxBytes,
      });
    } catch (err) {
      mapMusicIrError(err);
    }

    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const pm = await tx.projectMember.findFirst({
          where: { projectId: loaded.projectId, workspaceId: ctx.workspaceId, userId: actorUserId },
          select: { role: true },
        });
        assertProjectPermission(ctx.role, pm?.role ?? null, 'project.update');

        const score = await tx.score.create({
          data: {
            id: scoreId,
            workspaceId: ctx.workspaceId,
            projectId: loaded.projectId,
            title,
          },
        });

        const revision = await this.revisionStorage.createImmutableRevision(
          tx,
          {
            revisionId,
            workspaceId: ctx.workspaceId,
            scoreId: score.id,
            revisionNumber: 1,
            authorUserId: actorUserId,
            sourceTranscriptionJob: loaded.jobId,
            source: ScoreRevisionSource.AI_TRANSCRIPTION,
            irSchemaVersion: MUSIC_IR_SCHEMA_VERSION,
            snapshotPayload: prepared.canonicalPayload,
            preSerializedJson: prepared.serializedJson,
            externalStorage: prepared.externalStorage,
            ppq: conversion.document.ppq,
            durationTicks: conversion.document.duration_ticks,
            trackCount: prepared.trackCount,
            noteCount: prepared.noteCount,
            ...extractRevisionProjection(conversion.document),
            changeSummary:
              input.changeSummary ??
              `Converted from transcription job ${loaded.jobId} (${loaded.transcriptionResult.model_id}@${loaded.transcriptionResult.model_version})`,
          },
          storageOpts?.inlineMaxBytes ?? resolveInlineSnapshotMaxBytes(),
        );

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'SCORE_CREATED_FROM_TRANSCRIPTION',
            resourceType: 'SCORE',
            resourceId: score.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: {
              projectId: loaded.projectId,
              transcriptionJobId: loaded.jobId,
              revisionId: revision.id,
              noteCount: prepared.noteCount,
              storageMode: revision.storageMode,
              warningCount: conversion.warnings.length,
            },
          },
          tx,
        );

        return {
          score: {
            id: score.id,
            workspaceId: score.workspaceId,
            projectId: score.projectId,
            title: score.title,
            currentRevisionId: revision.id,
            version: 1,
            createdAt: score.createdAt,
          },
          revision: this.formatRevisionSummary(revision, {
            initialTempoBpm: conversion.document.tempo_map[0]?.bpm ?? null,
            initialTimeSignature: conversion.document.time_signature_map[0]
              ? {
                  numerator: conversion.document.time_signature_map[0].numerator,
                  denominator: conversion.document.time_signature_map[0].denominator,
                }
              : null,
            isCurrent: true,
          }),
          conversionWarnings: conversion.warnings,
          conversionStats: conversion.stats,
          document: conversion.document,
        };
      },
    );
  }

  async listScores(
    actorUserId: string,
    workspaceId: string,
    query?: { projectId?: string; limit?: number },
  ) {
    const take = Math.min(Math.max(query?.limit ?? 50, 1), 100);
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const scores = await tx.score.findMany({
          where: {
            workspaceId: ctx.workspaceId,
            deletedAt: null,
            ...(query?.projectId ? { projectId: query.projectId } : {}),
          },
          orderBy: { updatedAt: 'desc' },
          take,
          select: {
            id: true,
            workspaceId: true,
            projectId: true,
            title: true,
            currentRevisionId: true,
            version: true,
            createdAt: true,
            updatedAt: true,
          },
        });
        return { scores };
      },
    );
  }

  async getScore(actorUserId: string, workspaceId: string, scoreId: string) {
    const loaded = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const score = await tx.score.findFirst({
          where: { id: scoreId, workspaceId: ctx.workspaceId, deletedAt: null },
        });
        if (!score) {
          throw new NotFoundException({
            errorCode: 'SCORE_NOT_FOUND',
            message: 'Score not found in this workspace.',
          });
        }
        const pm = await tx.projectMember.findFirst({
          where: { projectId: score.projectId, workspaceId: ctx.workspaceId, userId: actorUserId },
          select: { role: true },
        });
        assertProjectPermission(ctx.role, pm?.role ?? null, 'project.read');

        const currentRevision = score.currentRevisionId
          ? await tx.scoreRevision.findFirst({
              where: { id: score.currentRevisionId, scoreId: score.id, workspaceId: ctx.workspaceId },
            })
          : null;

        return { score, currentRevision };
      },
    );

    const document = loaded.currentRevision
      ? await this.revisionStorage.loadVerifiedMusicIrDocument(loaded.currentRevision, {
          expectedWorkspaceId: workspaceId,
          expectedProjectId: loaded.score.projectId,
          expectedScoreId: loaded.score.id,
        })
      : null;

    return {
      score: {
        id: loaded.score.id,
        workspaceId: loaded.score.workspaceId,
        projectId: loaded.score.projectId,
        title: loaded.score.title,
        currentRevisionId: loaded.score.currentRevisionId,
        version: loaded.score.version,
        createdAt: loaded.score.createdAt,
        updatedAt: loaded.score.updatedAt,
      },
      currentRevision:
        loaded.currentRevision && document
          ? this.formatRevisionSummary(loaded.currentRevision, {
              initialTempoBpm: document.tempo_map[0]?.bpm ?? null,
              initialTimeSignature: document.time_signature_map[0]
                ? {
                    numerator: document.time_signature_map[0].numerator,
                    denominator: document.time_signature_map[0].denominator,
                  }
                : null,
              isCurrent: true,
            })
          : loaded.currentRevision
            ? this.formatRevisionSummary(loaded.currentRevision, { isCurrent: true })
            : null,
      document,
    };
  }

  async listRevisions(
    actorUserId: string,
    workspaceId: string,
    scoreId: string,
    query?: { limit?: number; beforeRevisionNumber?: number; order?: 'asc' | 'desc' },
  ) {
    const limit = Math.min(Math.max(query?.limit ?? 25, 1), 100);
    const take = limit + 1;
    const order = query?.order === 'asc' ? 'asc' : 'desc';
    const cursor = query?.beforeRevisionNumber ?? null;

    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const score = await tx.score.findFirst({
          where: { id: scoreId, workspaceId: ctx.workspaceId, deletedAt: null },
          select: { id: true, projectId: true, currentRevisionId: true, version: true },
        });
        if (!score) {
          throw new NotFoundException({
            errorCode: 'SCORE_NOT_FOUND',
            message: 'Score not found in this workspace.',
          });
        }
        const pm = await tx.projectMember.findFirst({
          where: { projectId: score.projectId, workspaceId: ctx.workspaceId, userId: actorUserId },
          select: { role: true },
        });
        assertProjectPermission(ctx.role, pm?.role ?? null, 'project.read');

        const totalCount = await tx.scoreRevision.count({
          where: { scoreId: score.id, workspaceId: ctx.workspaceId },
        });

        // Select strictly lightweight scalar columns (NEVER whole snapshot_inline_json,
        // S3 bucket/key, or user email). Uses COALESCE strictly as legacy fallback for
        // rows written prior to Migration 0012 without mutating immutable rows.
        const rows =
          order === 'asc'
            ? await tx.$queryRaw<RevisionHistoryRow[]>`
                SELECT
                  sr.id,
                  sr.score_id,
                  sr.revision_number,
                  sr.parent_revision_id,
                  pr.revision_number AS parent_revision_number,
                  sr.restored_from_revision_id,
                  rf.revision_number AS restored_from_revision_number,
                  sr.author_user_id,
                  up.display_name AS author_display_name,
                  sr.source_transcription_job_id,
                  sr.source,
                  COALESCE(
                    sr.document_source_type,
                    CASE
                      WHEN sr.storage_mode = 'INLINE_POSTGRES'
                        AND jsonb_typeof(sr.snapshot_inline_json) = 'object'
                      THEN LEFT(sr.snapshot_inline_json->'source_provenance'->>'source_type', 32)
                      ELSE NULL
                    END
                  ) AS document_source_type,
                  sr.ir_schema_version,
                  sr.content_checksum_sha256,
                  sr.snapshot_byte_size,
                  sr.storage_mode::text AS storage_mode,
                  sr.ppq,
                  sr.duration_ticks,
                  sr.track_count,
                  sr.note_count,
                  COALESCE(
                    sm.initial_tempo_bpm,
                    CASE
                      WHEN sr.storage_mode = 'INLINE_POSTGRES'
                        AND jsonb_typeof(sr.snapshot_inline_json) = 'object'
                        AND (sr.snapshot_inline_json->'tempo_map'->0->>'bpm') ~ '^[0-9]+(\\.[0-9]+)?$'
                      THEN (sr.snapshot_inline_json->'tempo_map'->0->>'bpm')::numeric
                      ELSE NULL
                    END
                  ) AS initial_tempo_bpm,
                  COALESCE(
                    sm.initial_time_num::int,
                    CASE
                      WHEN sr.storage_mode = 'INLINE_POSTGRES'
                        AND jsonb_typeof(sr.snapshot_inline_json) = 'object'
                        AND (sr.snapshot_inline_json->'time_signature_map'->0->>'numerator') ~ '^[0-9]+$'
                      THEN (sr.snapshot_inline_json->'time_signature_map'->0->>'numerator')::int
                      ELSE NULL
                    END
                  ) AS initial_time_num,
                  COALESCE(
                    sm.initial_time_den::int,
                    CASE
                      WHEN sr.storage_mode = 'INLINE_POSTGRES'
                        AND jsonb_typeof(sr.snapshot_inline_json) = 'object'
                        AND (sr.snapshot_inline_json->'time_signature_map'->0->>'denominator') ~ '^[0-9]+$'
                      THEN (sr.snapshot_inline_json->'time_signature_map'->0->>'denominator')::int
                      ELSE NULL
                    END
                  ) AS initial_time_den,
                  sr.change_summary,
                  sr.created_at
                FROM score_revisions sr
                LEFT JOIN score_metadata sm
                  ON sm.score_revision_id = sr.id AND sm.workspace_id = sr.workspace_id
                LEFT JOIN score_revisions pr
                  ON pr.id = sr.parent_revision_id AND pr.workspace_id = sr.workspace_id
                LEFT JOIN score_revisions rf
                  ON rf.id = sr.restored_from_revision_id AND rf.workspace_id = sr.workspace_id
                LEFT JOIN user_profiles up
                  ON up.user_id = sr.author_user_id
                WHERE sr.score_id = ${score.id}::uuid
                  AND sr.workspace_id = ${ctx.workspaceId}::uuid
                  AND (${cursor}::int IS NULL OR sr.revision_number > ${cursor}::int)
                ORDER BY sr.revision_number ASC
                LIMIT ${take}
              `
            : await tx.$queryRaw<RevisionHistoryRow[]>`
                SELECT
                  sr.id,
                  sr.score_id,
                  sr.revision_number,
                  sr.parent_revision_id,
                  pr.revision_number AS parent_revision_number,
                  sr.restored_from_revision_id,
                  rf.revision_number AS restored_from_revision_number,
                  sr.author_user_id,
                  up.display_name AS author_display_name,
                  sr.source_transcription_job_id,
                  sr.source,
                  COALESCE(
                    sr.document_source_type,
                    CASE
                      WHEN sr.storage_mode = 'INLINE_POSTGRES'
                        AND jsonb_typeof(sr.snapshot_inline_json) = 'object'
                      THEN LEFT(sr.snapshot_inline_json->'source_provenance'->>'source_type', 32)
                      ELSE NULL
                    END
                  ) AS document_source_type,
                  sr.ir_schema_version,
                  sr.content_checksum_sha256,
                  sr.snapshot_byte_size,
                  sr.storage_mode::text AS storage_mode,
                  sr.ppq,
                  sr.duration_ticks,
                  sr.track_count,
                  sr.note_count,
                  COALESCE(
                    sm.initial_tempo_bpm,
                    CASE
                      WHEN sr.storage_mode = 'INLINE_POSTGRES'
                        AND jsonb_typeof(sr.snapshot_inline_json) = 'object'
                        AND (sr.snapshot_inline_json->'tempo_map'->0->>'bpm') ~ '^[0-9]+(\\.[0-9]+)?$'
                      THEN (sr.snapshot_inline_json->'tempo_map'->0->>'bpm')::numeric
                      ELSE NULL
                    END
                  ) AS initial_tempo_bpm,
                  COALESCE(
                    sm.initial_time_num::int,
                    CASE
                      WHEN sr.storage_mode = 'INLINE_POSTGRES'
                        AND jsonb_typeof(sr.snapshot_inline_json) = 'object'
                        AND (sr.snapshot_inline_json->'time_signature_map'->0->>'numerator') ~ '^[0-9]+$'
                      THEN (sr.snapshot_inline_json->'time_signature_map'->0->>'numerator')::int
                      ELSE NULL
                    END
                  ) AS initial_time_num,
                  COALESCE(
                    sm.initial_time_den::int,
                    CASE
                      WHEN sr.storage_mode = 'INLINE_POSTGRES'
                        AND jsonb_typeof(sr.snapshot_inline_json) = 'object'
                        AND (sr.snapshot_inline_json->'time_signature_map'->0->>'denominator') ~ '^[0-9]+$'
                      THEN (sr.snapshot_inline_json->'time_signature_map'->0->>'denominator')::int
                      ELSE NULL
                    END
                  ) AS initial_time_den,
                  sr.change_summary,
                  sr.created_at
                FROM score_revisions sr
                LEFT JOIN score_metadata sm
                  ON sm.score_revision_id = sr.id AND sm.workspace_id = sr.workspace_id
                LEFT JOIN score_revisions pr
                  ON pr.id = sr.parent_revision_id AND pr.workspace_id = sr.workspace_id
                LEFT JOIN score_revisions rf
                  ON rf.id = sr.restored_from_revision_id AND rf.workspace_id = sr.workspace_id
                LEFT JOIN user_profiles up
                  ON up.user_id = sr.author_user_id
                WHERE sr.score_id = ${score.id}::uuid
                  AND sr.workspace_id = ${ctx.workspaceId}::uuid
                  AND (${cursor}::int IS NULL OR sr.revision_number < ${cursor}::int)
                ORDER BY sr.revision_number DESC
                LIMIT ${take}
              `;

        const hasMore = rows.length > limit;
        const page = hasMore ? rows.slice(0, limit) : rows;
        const nextCursor = hasMore ? (page[page.length - 1]?.revision_number ?? null) : null;

        return {
          scoreId: score.id,
          currentRevisionId: score.currentRevisionId,
          version: score.version,
          totalCount,
          limit,
          order,
          hasMore,
          nextCursor,
          revisions: page.map((r) => {
            const tempoNum =
              r.initial_tempo_bpm !== null && r.initial_tempo_bpm !== undefined
                ? Number(r.initial_tempo_bpm)
                : null;
            return this.formatRevisionSummary(
              {
                id: r.id,
                scoreId: r.score_id,
                revisionNumber: r.revision_number,
                parentRevisionId: r.parent_revision_id,
                restoredFromRevisionId: r.restored_from_revision_id,
                authorUserId: r.author_user_id,
                sourceTranscriptionJob: r.source_transcription_job_id,
                source: r.source,
                documentSourceType: r.document_source_type,
                irSchemaVersion: r.ir_schema_version,
                contentChecksumSha256: r.content_checksum_sha256,
                snapshotByteSize: r.snapshot_byte_size,
                storageMode: r.storage_mode,
                ppq: r.ppq,
                durationTicks: r.duration_ticks,
                trackCount: r.track_count,
                noteCount: r.note_count,
                changeSummary: r.change_summary,
                createdAt: r.created_at,
              },
              {
                parentRevisionNumber: r.parent_revision_number,
                restoredFromRevisionNumber: r.restored_from_revision_number,
                authorDisplayName: r.author_display_name,
                initialTempoBpm: tempoNum !== null && Number.isFinite(tempoNum) ? tempoNum : null,
                initialTimeSignature:
                  r.initial_time_num !== null && r.initial_time_den !== null
                    ? { numerator: r.initial_time_num, denominator: r.initial_time_den }
                    : null,
                isCurrent: r.id === score.currentRevisionId,
              },
            );
          }),
        };
      },
    );
  }

  async getRevision(
    actorUserId: string,
    workspaceId: string,
    scoreId: string,
    revisionId: string,
  ) {
    const loaded = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const score = await tx.score.findFirst({
          where: { id: scoreId, workspaceId: ctx.workspaceId, deletedAt: null },
          select: { id: true, projectId: true },
        });
        if (!score) {
          throw new NotFoundException({
            errorCode: 'SCORE_NOT_FOUND',
            message: 'Score not found in this workspace.',
          });
        }
        const pm = await tx.projectMember.findFirst({
          where: { projectId: score.projectId, workspaceId: ctx.workspaceId, userId: actorUserId },
          select: { role: true },
        });
        assertProjectPermission(ctx.role, pm?.role ?? null, 'project.read');

        const revision = await tx.scoreRevision.findFirst({
          where: { id: revisionId, scoreId: score.id, workspaceId: ctx.workspaceId },
        });
        if (!revision) {
          throw new NotFoundException({
            errorCode: 'SCORE_REVISION_NOT_FOUND',
            message: 'Score revision not found.',
          });
        }
        return { score, revision };
      },
    );

    const document = await this.revisionStorage.loadVerifiedMusicIrDocument(loaded.revision, {
      expectedWorkspaceId: workspaceId,
      expectedProjectId: loaded.score.projectId,
      expectedScoreId: loaded.score.id,
    });

    return {
      revision: this.formatRevisionSummary(loaded.revision, {
        initialTempoBpm: document.tempo_map[0]?.bpm ?? null,
        initialTimeSignature: document.time_signature_map[0]
          ? {
              numerator: document.time_signature_map[0].numerator,
              denominator: document.time_signature_map[0].denominator,
            }
          : null,
      }),
      document,
    };
  }

  /**
   * Appends a new immutable revision to an existing Score with strict optimistic concurrency
   * (`expectedParentRevisionId` + optional `expectedVersion`) serialized by PostgreSQL `FOR UPDATE`.
   */
  async createRevision(
    actorUserId: string,
    workspaceId: string,
    scoreId: string,
    input: {
      expectedParentRevisionId: string;
      expectedVersion?: number;
      document: unknown;
      source?: ScoreRevisionSource;
      changeSummary?: string;
    },
    meta: RequestMeta,
    storageOpts?: { inlineMaxBytes?: number; maxDocumentBytes?: number },
  ) {
    // 1. Pre-check score existence & project edit rights (fail fast before any S3 write)
    const metaCheck = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const score = await tx.score.findFirst({
          where: { id: scoreId, workspaceId: ctx.workspaceId, deletedAt: null },
          select: {
            id: true,
            projectId: true,
            title: true,
            currentRevisionId: true,
            version: true,
            project: { select: { status: true, deletedAt: true } },
          },
        });
        if (!score) {
          throw new NotFoundException({
            errorCode: 'SCORE_NOT_FOUND',
            message: 'Score not found in this workspace.',
          });
        }
        const pm = await tx.projectMember.findFirst({
          where: { projectId: score.projectId, workspaceId: ctx.workspaceId, userId: actorUserId },
          select: { role: true },
        });
        assertProjectPermission(ctx.role, pm?.role ?? null, 'project.update');
        if (score.project.status !== 'ACTIVE' || score.project.deletedAt !== null) {
          throw new ConflictException({
            errorCode: 'PROJECT_NOT_ACTIVE',
            message: 'Cannot create a revision for an archived or deleted project.',
          });
        }
        return score;
      },
    );

    const newRevisionId = randomUUID();
    const nowIso = new Date().toISOString();
    const doc = this.validateAndStampClientDocument({
      rawDocument: input.document,
      workspaceId,
      projectId: metaCheck.projectId,
      scoreId,
      revisionId: newRevisionId,
      parentRevisionId: input.expectedParentRevisionId,
      titleFallback: metaCheck.title,
      nowIso,
      maxDocumentBytes: storageOpts?.maxDocumentBytes,
    });

    let prepared: Awaited<ReturnType<ScoreRevisionStorageService['prepareMusicIrSnapshot']>>;
    try {
      prepared = await this.revisionStorage.prepareMusicIrSnapshot({
        document: doc,
        workspaceId,
        scoreId,
        revisionId: newRevisionId,
        validationOptions: {
          expectedWorkspaceId: workspaceId,
          expectedProjectId: metaCheck.projectId,
          expectedScoreId: scoreId,
          maxDocumentBytes: storageOpts?.maxDocumentBytes,
        },
        inlineMaxBytes: storageOpts?.inlineMaxBytes,
      });
    } catch (err) {
      mapMusicIrError(err);
    }

    // 2. Atomic FOR UPDATE optimistic concurrency check & immutable revision commit
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const locked = await tx.$queryRaw<LockedScoreRow[]>`
          SELECT id, workspace_id, project_id, title, current_revision_id, version, deleted_at
          FROM scores
          WHERE id = ${scoreId}::uuid AND workspace_id = ${ctx.workspaceId}::uuid
          FOR UPDATE
        `;
        const cur = locked[0];
        if (!cur || cur.deleted_at !== null) {
          throw new NotFoundException({
            errorCode: 'SCORE_NOT_FOUND',
            message: 'Score not found in this workspace.',
          });
        }

        const pm = await tx.projectMember.findFirst({
          where: { projectId: cur.project_id, workspaceId: ctx.workspaceId, userId: actorUserId },
          select: { role: true },
        });
        assertProjectPermission(ctx.role, pm?.role ?? null, 'project.update');

        const lockedProjects = await tx.$queryRaw<Array<{ status: string; deleted_at: Date | null }>>`
          SELECT status, deleted_at
          FROM projects
          WHERE id = ${cur.project_id}::uuid AND workspace_id = ${ctx.workspaceId}::uuid
          FOR SHARE
        `;
        const proj = lockedProjects[0];
        if (!proj || proj.status !== 'ACTIVE' || proj.deleted_at !== null) {
          throw new ConflictException({
            errorCode: 'PROJECT_NOT_ACTIVE',
            message: 'Cannot create a revision for an archived or deleted project.',
          });
        }

        if (
          cur.current_revision_id !== input.expectedParentRevisionId ||
          (input.expectedVersion !== undefined && cur.version !== input.expectedVersion)
        ) {
          throw new ConflictException({
            errorCode: 'OPTIMISTIC_CONCURRENCY_CONFLICT',
            message:
              'Score has been updated concurrently by another edit. Reload latest revision and reapply changes.',
            details: {
              expectedParentRevisionId: input.expectedParentRevisionId,
              currentRevisionId: cur.current_revision_id,
              currentVersion: cur.version,
            },
          });
        }

        const latest = await tx.scoreRevision.findFirst({
          where: { scoreId: cur.id, workspaceId: ctx.workspaceId },
          orderBy: { revisionNumber: 'desc' },
          select: { revisionNumber: true },
        });
        const nextRevisionNumber = (latest?.revisionNumber ?? 0) + 1;

        const revision = await this.revisionStorage.createImmutableRevision(
          tx,
          {
            revisionId: newRevisionId,
            workspaceId: ctx.workspaceId,
            scoreId: cur.id,
            revisionNumber: nextRevisionNumber,
            parentRevisionId: cur.current_revision_id ?? undefined,
            authorUserId: actorUserId,
            source: input.source ?? ScoreRevisionSource.USER_EDIT,
            irSchemaVersion: MUSIC_IR_SCHEMA_VERSION,
            snapshotPayload: prepared.canonicalPayload,
            preSerializedJson: prepared.serializedJson,
            externalStorage: prepared.externalStorage,
            ppq: doc.ppq,
            durationTicks: doc.duration_ticks,
            trackCount: prepared.trackCount,
            noteCount: prepared.noteCount,
            ...extractRevisionProjection(doc),
            titleUpdate: doc.title.slice(0, 200),
            changeSummary: input.changeSummary ?? `Revision ${nextRevisionNumber}`,
          },
          storageOpts?.inlineMaxBytes ?? resolveInlineSnapshotMaxBytes(),
        );

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'SCORE_REVISION_CREATED',
            resourceType: 'SCORE_REVISION',
            resourceId: revision.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: {
              scoreId: cur.id,
              revisionNumber: revision.revisionNumber,
              parentRevisionId: revision.parentRevisionId,
              storageMode: revision.storageMode,
              noteCount: prepared.noteCount,
              documentSourceType: doc.source_provenance?.source_type ?? null,
            },
          },
          tx,
        );

        return {
          scoreId: cur.id,
          version: cur.version + 1,
          revision: this.formatRevisionSummary(revision, {
            initialTempoBpm: doc.tempo_map[0]?.bpm ?? null,
            initialTimeSignature: doc.time_signature_map[0]
              ? {
                  numerator: doc.time_signature_map[0].numerator,
                  denominator: doc.time_signature_map[0].denominator,
                }
              : null,
            isCurrent: true,
          }),
          document: doc,
        };
      },
    );
  }

  /**
   * Restores a historical immutable revision by appending a NEW immutable head revision
   * (`source = RESTORE`, `parentRevisionId = currentHead`, `restoredFromRevisionId = targetRevisionId`).
   * Never mutates or deletes any prior revision!
   */
  async restoreRevision(
    actorUserId: string,
    workspaceId: string,
    scoreId: string,
    targetRevisionId: string,
    input: {
      expectedParentRevisionId?: string;
      expectedVersion?: number;
      changeSummary?: string;
    },
    meta: RequestMeta,
    storageOpts?: { inlineMaxBytes?: number; maxDocumentBytes?: number },
  ) {
    // 1. Load target historical revision & current score metadata under RLS + RBAC
    const loaded = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const score = await tx.score.findFirst({
          where: { id: scoreId, workspaceId: ctx.workspaceId, deletedAt: null },
          include: { project: { select: { status: true, deletedAt: true } } },
        });
        if (!score) {
          throw new NotFoundException({
            errorCode: 'SCORE_NOT_FOUND',
            message: 'Score not found in this workspace.',
          });
        }
        const pm = await tx.projectMember.findFirst({
          where: { projectId: score.projectId, workspaceId: ctx.workspaceId, userId: actorUserId },
          select: { role: true },
        });
        assertProjectPermission(ctx.role, pm?.role ?? null, 'project.update');
        if (score.project.status !== 'ACTIVE' || score.project.deletedAt !== null) {
          throw new ConflictException({
            errorCode: 'PROJECT_NOT_ACTIVE',
            message: 'Cannot restore a revision for an archived or deleted project.',
          });
        }

        const targetRev = await tx.scoreRevision.findFirst({
          where: { id: targetRevisionId, scoreId: score.id, workspaceId: ctx.workspaceId },
        });
        if (!targetRev) {
          throw new NotFoundException({
            errorCode: 'SCORE_REVISION_NOT_FOUND',
            message: 'Target revision to restore was not found for this score.',
          });
        }
        if (targetRev.id === score.currentRevisionId) {
          throw new ConflictException({
            errorCode: 'REVISION_ALREADY_CURRENT',
            message: 'Target revision is already the current head revision of this score.',
          });
        }
        return { score, targetRev };
      },
    );

    const historicalDoc = await this.revisionStorage.loadVerifiedMusicIrDocument(loaded.targetRev, {
      expectedWorkspaceId: workspaceId,
      expectedProjectId: loaded.score.projectId,
      expectedScoreId: loaded.score.id,
    });

    const newRevisionId = randomUUID();
    const nowIso = new Date().toISOString();
    const expectedParent = input.expectedParentRevisionId ?? loaded.score.currentRevisionId;

    const restoredDoc: MusicIrScoreDocument = synchronizeDerivedSeconds({
      ...historicalDoc,
      revision_id: newRevisionId,
      parent_revision_id: expectedParent,
      updated_at: nowIso,
    });

    let prepared: Awaited<ReturnType<ScoreRevisionStorageService['prepareMusicIrSnapshot']>>;
    try {
      prepared = await this.revisionStorage.prepareMusicIrSnapshot({
        document: restoredDoc,
        workspaceId,
        scoreId,
        revisionId: newRevisionId,
        validationOptions: {
          expectedWorkspaceId: workspaceId,
          expectedProjectId: loaded.score.projectId,
          expectedScoreId: loaded.score.id,
          maxDocumentBytes: storageOpts?.maxDocumentBytes,
        },
        inlineMaxBytes: storageOpts?.inlineMaxBytes,
      });
    } catch (err) {
      mapMusicIrError(err);
    }

    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const locked = await tx.$queryRaw<LockedScoreRow[]>`
          SELECT id, workspace_id, project_id, title, current_revision_id, version, deleted_at
          FROM scores
          WHERE id = ${scoreId}::uuid AND workspace_id = ${ctx.workspaceId}::uuid
          FOR UPDATE
        `;
        const cur = locked[0];
        if (!cur || cur.deleted_at !== null) {
          throw new NotFoundException({
            errorCode: 'SCORE_NOT_FOUND',
            message: 'Score not found in this workspace.',
          });
        }
        const pm = await tx.projectMember.findFirst({
          where: { projectId: cur.project_id, workspaceId: ctx.workspaceId, userId: actorUserId },
          select: { role: true },
        });
        assertProjectPermission(ctx.role, pm?.role ?? null, 'project.update');
        const lockedProjects = await tx.$queryRaw<Array<{ status: string; deleted_at: Date | null }>>`
          SELECT status, deleted_at
          FROM projects
          WHERE id = ${cur.project_id}::uuid AND workspace_id = ${ctx.workspaceId}::uuid
          FOR SHARE
        `;
        const proj = lockedProjects[0];
        if (!proj || proj.status !== 'ACTIVE' || proj.deleted_at !== null) {
          throw new ConflictException({
            errorCode: 'PROJECT_NOT_ACTIVE',
            message: 'Cannot restore a revision for an archived or deleted project.',
          });
        }
        if (
          (expectedParent !== null && cur.current_revision_id !== expectedParent) ||
          (input.expectedVersion !== undefined && cur.version !== input.expectedVersion)
        ) {
          throw new ConflictException({
            errorCode: 'OPTIMISTIC_CONCURRENCY_CONFLICT',
            message: 'Score head revision changed while restoring; please retry with latest head.',
            details: {
              expectedParentRevisionId: expectedParent,
              currentRevisionId: cur.current_revision_id,
              currentVersion: cur.version,
            },
          });
        }

        const latest = await tx.scoreRevision.findFirst({
          where: { scoreId: cur.id, workspaceId: ctx.workspaceId },
          orderBy: { revisionNumber: 'desc' },
          select: { revisionNumber: true },
        });
        const nextRevisionNumber = (latest?.revisionNumber ?? 0) + 1;

        const newRev = await this.revisionStorage.createImmutableRevision(
          tx,
          {
            revisionId: newRevisionId,
            workspaceId: ctx.workspaceId,
            scoreId: cur.id,
            revisionNumber: nextRevisionNumber,
            parentRevisionId: cur.current_revision_id ?? undefined,
            restoredFromRevisionId: loaded.targetRev.id,
            authorUserId: actorUserId,
            sourceTranscriptionJob: loaded.targetRev.sourceTranscriptionJob ?? undefined,
            source: ScoreRevisionSource.RESTORE,
            irSchemaVersion: MUSIC_IR_SCHEMA_VERSION,
            snapshotPayload: prepared.canonicalPayload,
            preSerializedJson: prepared.serializedJson,
            externalStorage: prepared.externalStorage,
            ppq: restoredDoc.ppq,
            durationTicks: restoredDoc.duration_ticks,
            trackCount: prepared.trackCount,
            noteCount: prepared.noteCount,
            ...extractRevisionProjection(restoredDoc),
            titleUpdate: restoredDoc.title.slice(0, 200),
            changeSummary:
              input.changeSummary ??
              `Restored from revision #${loaded.targetRev.revisionNumber} (${loaded.targetRev.id})`,
          },
          storageOpts?.inlineMaxBytes ?? resolveInlineSnapshotMaxBytes(),
        );

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'SCORE_REVISION_RESTORED',
            resourceType: 'SCORE_REVISION',
            resourceId: newRev.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: {
              scoreId: cur.id,
              restoredFromRevisionId: loaded.targetRev.id,
              restoredFromRevisionNumber: loaded.targetRev.revisionNumber,
              newRevisionNumber: newRev.revisionNumber,
            },
          },
          tx,
        );

        return {
          scoreId: cur.id,
          version: cur.version + 1,
          revision: this.formatRevisionSummary(newRev, {
            restoredFromRevisionNumber: loaded.targetRev.revisionNumber,
            initialTempoBpm: restoredDoc.tempo_map[0]?.bpm ?? null,
            initialTimeSignature: restoredDoc.time_signature_map[0]
              ? {
                  numerator: restoredDoc.time_signature_map[0].numerator,
                  denominator: restoredDoc.time_signature_map[0].denominator,
                }
              : null,
            isCurrent: true,
          }),
          document: restoredDoc,
        };
      },
    );
  }

  /**
   * Computes a structured note/track/tempo/time-signature diff between any two immutable
   * revisions of the same score under RLS and `project.read` authorization.
   */
  async diffRevisions(
    actorUserId: string,
    workspaceId: string,
    scoreId: string,
    fromRevisionId: string,
    toRevisionId: string,
    options?: {
      format?: 'legacy' | 'structured';
      offset?: number;
      limit?: number;
      matchingMode?: 'auto' | 'id_first' | 'musical_only';
    },
  ) {
    const loaded = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const score = await tx.score.findFirst({
          where: { id: scoreId, workspaceId: ctx.workspaceId, deletedAt: null },
          select: { id: true, projectId: true },
        });
        if (!score) {
          throw new NotFoundException({
            errorCode: 'SCORE_NOT_FOUND',
            message: 'Score not found in this workspace.',
          });
        }
        const pm = await tx.projectMember.findFirst({
          where: { projectId: score.projectId, workspaceId: ctx.workspaceId, userId: actorUserId },
          select: { role: true },
        });
        assertProjectPermission(ctx.role, pm?.role ?? null, 'project.read');

        const [fromRev, toRev] = await Promise.all([
          tx.scoreRevision.findFirst({
            where: { id: fromRevisionId, scoreId: score.id, workspaceId: ctx.workspaceId },
          }),
          tx.scoreRevision.findFirst({
            where: { id: toRevisionId, scoreId: score.id, workspaceId: ctx.workspaceId },
          }),
        ]);
        if (!fromRev || !toRev) {
          throw new NotFoundException({
            errorCode: 'SCORE_REVISION_NOT_FOUND',
            message: 'One or both score revisions were not found.',
          });
        }
        return { score, fromRev, toRev };
      },
    );

    const [fromDoc, toDoc] = await Promise.all([
      this.revisionStorage.loadVerifiedMusicIrDocument(loaded.fromRev, {
        expectedWorkspaceId: workspaceId,
        expectedProjectId: loaded.score.projectId,
        expectedScoreId: loaded.score.id,
      }),
      this.revisionStorage.loadVerifiedMusicIrDocument(loaded.toRev, {
        expectedWorkspaceId: workspaceId,
        expectedProjectId: loaded.score.projectId,
        expectedScoreId: loaded.score.id,
      }),
    ]);

    if (options?.format === 'structured') {
      return {
        scoreId,
        fromRevisionNumber: loaded.fromRev.revisionNumber,
        toRevisionNumber: loaded.toRev.revisionNumber,
        structuredDiff: diffMusicScores(fromDoc, toDoc, {
          offset: options.offset,
          limit: options.limit,
          matchingMode: options.matchingMode,
          includeOverlay: false,
        }),
      };
    }

    return {
      scoreId,
      fromRevisionNumber: loaded.fromRev.revisionNumber,
      toRevisionNumber: loaded.toRev.revisionNumber,
      diff: diffMusicIrRevisions(fromDoc, toDoc),
    };
  }

  private formatRevisionSummary(
    rev: {
      id: string;
      scoreId: string;
      revisionNumber: number;
      parentRevisionId: string | null;
      restoredFromRevisionId: string | null;
      authorUserId: string | null;
      sourceTranscriptionJob: string | null;
      source: ScoreRevisionSource;
      documentSourceType?: string | null;
      irSchemaVersion: string;
      contentChecksumSha256: string;
      snapshotByteSize: number;
      storageMode: string;
      ppq: number;
      durationTicks: number;
      trackCount: number;
      noteCount: number;
      changeSummary: string | null;
      createdAt: Date;
    },
    extras?: {
      parentRevisionNumber?: number | null;
      restoredFromRevisionNumber?: number | null;
      authorDisplayName?: string | null;
      initialTempoBpm?: number | null;
      initialTimeSignature?: { numerator: number; denominator: number } | null;
      isCurrent?: boolean;
    },
  ) {
    if (!rev.contentChecksumSha256) {
      throw new InternalServerErrorException('Revision checksum missing.');
    }
    return {
      id: rev.id,
      scoreId: rev.scoreId,
      revisionNumber: rev.revisionNumber,
      parentRevisionId: rev.parentRevisionId,
      parentRevisionNumber: extras?.parentRevisionNumber ?? null,
      restoredFromRevisionId: rev.restoredFromRevisionId,
      restoredFromRevisionNumber: extras?.restoredFromRevisionNumber ?? null,
      authorUserId: rev.authorUserId,
      authorDisplayName: extras?.authorDisplayName ?? null,
      sourceTranscriptionJobId: rev.sourceTranscriptionJob,
      source: rev.source,
      documentSourceType: rev.documentSourceType ?? null,
      irSchemaVersion: rev.irSchemaVersion,
      contentChecksumSha256: rev.contentChecksumSha256,
      snapshotByteSize: rev.snapshotByteSize,
      storageMode: rev.storageMode,
      ppq: rev.ppq,
      durationTicks: rev.durationTicks,
      trackCount: rev.trackCount,
      noteCount: rev.noteCount,
      initialTempoBpm: extras?.initialTempoBpm ?? null,
      initialTimeSignature: extras?.initialTimeSignature ?? null,
      isCurrent: extras?.isCurrent ?? false,
      changeSummary: rev.changeSummary,
      createdAt: rev.createdAt,
    };
  }
}
