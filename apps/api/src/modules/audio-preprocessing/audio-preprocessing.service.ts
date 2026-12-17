import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AudioPreprocessingJobStatus,
  MediaAssetStatus,
  OutboxEventStatus,
  Prisma,
  WorkspaceMemberRole,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { AiIntegrationConfig } from '../../common/config/ai-integration.config.js';
import type { MediaConfig } from '../../common/config/media.config.js';
import { QUEUE_CONFIG_TOKEN, type QueueConfig } from '../../common/config/queue.config.js';
import { RedactedSecurityLogger } from '../../common/logging/redacted-logger.js';
import { TenantContextService } from '../../infrastructure/database/tenant-context.service.js';
import { OutboxService } from '../../infrastructure/outbox/outbox.service.js';
import {
  MEDIA_CONFIG_TOKEN,
  OBJECT_STORAGE_TOKEN,
  type ObjectStoragePort,
} from '../../infrastructure/storage/object-storage.port.js';
import {
  type AiPreprocessingJobStatusResponse,
  type AudioSegmentArtifact,
  INTERNAL_AI_CONTRACT_VERSION,
  PreprocessingResultSchema,
} from '../ai-integration/ai-contract.schemas.js';
import {
  AI_INTEGRATION_CONFIG_TOKEN,
  AI_TRANSCRIPTION_CLIENT_TOKEN,
  AiIntegrationError,
  type AiTranscriptionClientPort,
} from '../ai-integration/ai-transcription-client.port.js';
import { AuditLogService } from '../audit-governance/audit-log.service.js';
import type { RequestMeta } from '../identity-access/auth.service.js';
import { TranscriptionMetricsService } from '../transcription/transcription-metrics.service.js';

const ALL_WS_ROLES: readonly WorkspaceMemberRole[] = [
  WorkspaceMemberRole.OWNER,
  WorkspaceMemberRole.ADMIN,
  WorkspaceMemberRole.EDITOR,
  WorkspaceMemberRole.MEMBER,
  WorkspaceMemberRole.VIEWER,
];

const PREPROCESS_WRITE_ROLES: readonly WorkspaceMemberRole[] = [
  WorkspaceMemberRole.OWNER,
  WorkspaceMemberRole.ADMIN,
  WorkspaceMemberRole.EDITOR,
];

const ALLOWED_SOURCE_ASSET_STATUSES = new Set<MediaAssetStatus>([
  MediaAssetStatus.READY,
  MediaAssetStatus.VERIFIED,
  MediaAssetStatus.UPLOADED,
]);

const TERMINAL_PREP_STATUSES = new Set<AudioPreprocessingJobStatus>([
  AudioPreprocessingJobStatus.COMPLETED,
  AudioPreprocessingJobStatus.FAILED,
  AudioPreprocessingJobStatus.CANCELLED,
]);

interface LockedPrepJobRow {
  id: string;
  workspace_id: string;
  media_asset_id: string;
  profile_id: string;
  profile_version: string;
  status: AudioPreprocessingJobStatus;
  attempt_count: number;
  max_attempts: number;
  correlation_id: string | null;
  original_sha256_hex: string;
  lease_owner: string | null;
  lease_expires_at: Date | null;
}

@Injectable()
export class AudioPreprocessingService {
  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly outbox: OutboxService,
    private readonly auditLog: AuditLogService,
    @Inject(AI_INTEGRATION_CONFIG_TOKEN) private readonly aiConfig: AiIntegrationConfig,
    @Inject(AI_TRANSCRIPTION_CLIENT_TOKEN) private readonly aiClient: AiTranscriptionClientPort,
    @Inject(QUEUE_CONFIG_TOKEN) private readonly queueConfig: QueueConfig,
    @Inject(MEDIA_CONFIG_TOKEN) private readonly mediaConfig: MediaConfig,
    @Inject(OBJECT_STORAGE_TOKEN) private readonly storage: ObjectStoragePort,
    private readonly metrics: TranscriptionMetricsService,
    private readonly logger: RedactedSecurityLogger,
  ) {}

  private requirePreprocessingClient(): Required<
    Pick<
      AiTranscriptionClientPort,
      'listPreprocessingProfiles' | 'submitPreprocessingJob' | 'getPreprocessingJobStatus'
    >
  > {
    if (
      !this.aiClient.listPreprocessingProfiles ||
      !this.aiClient.submitPreprocessingJob ||
      !this.aiClient.getPreprocessingJobStatus
    ) {
      throw new HttpException(
        {
          errorCode: 'PREPROCESSING_CLIENT_UNAVAILABLE',
          message: 'Internal audio preprocessing client is not configured.',
          retryable: false,
        },
        503,
      );
    }
    return this.aiClient as Required<
      Pick<
        AiTranscriptionClientPort,
        'listPreprocessingProfiles' | 'submitPreprocessingJob' | 'getPreprocessingJobStatus'
      >
    >;
  }

  async listProfiles(actorUserId: string, workspaceId: string, meta: RequestMeta) {
    await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async () => true,
    );
    const client = this.requirePreprocessingClient();
    try {
      const profiles = await client.listPreprocessingProfiles({
        requestId: meta.requestId,
        correlationId: meta.requestId,
      });
      this.metrics.setPythonWorkerAvailability(true);
      return { profiles };
    } catch (err) {
      if (err instanceof AiIntegrationError && err.httpStatus >= 503) {
        this.metrics.setPythonWorkerAvailability(false);
      }
      throw this.mapAiError(err);
    }
  }

  /**
   * Atomically creates a durable audio preprocessing job + Transactional Outbox event + Audit Log
   * inside a single PostgreSQL ACID transaction under FORCE ROW LEVEL SECURITY.
   * Returns 202 Accepted immediately without holding HTTP open during FFmpeg execution.
   */
  async createPreprocessingJob(
    actorUserId: string,
    workspaceId: string,
    input: {
      mediaAssetId: string;
      profileId?: string;
      profileVersion?: string;
      idempotencyKey?: string;
      maxAttempts?: number;
      maxFileSizeBytes?: number;
      maxDurationSec?: number;
      maxSegmentDurationSec?: number;
      options?: Record<string, unknown>;
    },
    meta: RequestMeta,
  ) {
    const profileId = input.profileId ?? 'piano_transcription_v1';
    const profileVersion = input.profileVersion ?? '1.0.0';
    const correlationId = meta.requestId || `prep_${randomUUID()}`;
    const maxAttempts = input.maxAttempts ?? this.queueConfig.jobMaxAttempts;

    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      PREPROCESS_WRITE_ROLES,
      async (tx, ctx) => {
        if (input.idempotencyKey) {
          const existing = await tx.audioPreprocessingJob.findFirst({
            where: { workspaceId: ctx.workspaceId, idempotencyKey: input.idempotencyKey },
          });
          if (existing) {
            return {
              jobId: existing.id,
              outboxEventId: null,
              workspaceId: existing.workspaceId,
              mediaAssetId: existing.mediaAssetId,
              profileId: existing.profileId,
              profileVersion: existing.profileVersion,
              status: existing.status,
              correlationId: existing.correlationId ?? correlationId,
              idempotentReplay: true,
              createdAt: existing.createdAt,
            };
          }
        }

        const asset = await tx.mediaAsset.findFirst({
          where: { id: input.mediaAssetId, workspaceId: ctx.workspaceId },
          select: {
            id: true,
            status: true,
            storageBucket: true,
            storageKey: true,
            originalFilename: true,
            mimeType: true,
            verifiedSha256Hex: true,
            sha256Hex: true,
          },
        });

        if (!asset) {
          throw new NotFoundException({
            errorCode: 'MEDIA_ASSET_NOT_FOUND',
            message: 'Media asset not found in this workspace.',
          });
        }

        if (!ALLOWED_SOURCE_ASSET_STATUSES.has(asset.status)) {
          throw new ConflictException({
            errorCode: 'MEDIA_ASSET_NOT_PREPROCESSABLE',
            message: `Media asset in status ${asset.status} cannot be preprocessed.`,
          });
        }

        const originalSha256 = (asset.verifiedSha256Hex ?? asset.sha256Hex).toLowerCase();

        const job = await tx.audioPreprocessingJob.create({
          data: {
            workspaceId: ctx.workspaceId,
            mediaAssetId: asset.id,
            requestedByUserId: actorUserId,
            profileId,
            profileVersion,
            status: AudioPreprocessingJobStatus.PENDING,
            maxAttempts,
            correlationId,
            idempotencyKey: input.idempotencyKey ?? null,
            originalSha256Hex: originalSha256,
            parametersJson: {
              maxFileSizeBytes: input.maxFileSizeBytes ?? null,
              maxDurationSec: input.maxDurationSec ?? null,
              maxSegmentDurationSec: input.maxSegmentDurationSec ?? null,
            } as Prisma.InputJsonValue,
          },
        });

        const outboxEvent = await this.outbox.enqueue(tx, {
          workspaceId: ctx.workspaceId,
          aggregateId: job.id,
          aggregateType: 'AUDIO_PREPROCESSING_JOB',
          eventType: 'audio.preprocessing.requested',
          payload: {
            jobId: job.id,
            workspaceId: ctx.workspaceId,
            mediaAssetId: asset.id,
            correlationId,
            profileId,
            profileVersion,
            maxFileSizeBytes: input.maxFileSizeBytes ?? null,
            maxDurationSec: input.maxDurationSec ?? null,
            maxSegmentDurationSec: input.maxSegmentDurationSec ?? null,
            options: (input.options ?? {}) as Record<string, never>,
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'AUDIO_PREPROCESSING_JOB_CREATED',
            resourceType: 'AUDIO_PREPROCESSING_JOB',
            resourceId: job.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: {
              mediaAssetId: asset.id,
              profileId,
              profileVersion,
              correlationId,
            },
          },
          tx,
        );

        return {
          jobId: job.id,
          outboxEventId: outboxEvent.id,
          workspaceId: ctx.workspaceId,
          mediaAssetId: asset.id,
          profileId,
          profileVersion,
          status: job.status,
          correlationId,
          idempotentReplay: false,
          createdAt: job.createdAt,
        };
      },
    );
  }

  /**
   * Dispatches a preprocessing job to the Python AI service (`202 Accepted`):
   * - Acquires FOR UPDATE row lock and increments monotonic `attemptCount` (fencing generation).
   * - Enforces workspace-isolated `derived/` output prefix (original object is read-only).
   * - Marks `outbox_events = PUBLISHED` strictly AFTER Python acknowledges acceptance.
   */
  async dispatchPreprocessingJob(
    workspaceId: string,
    jobId: string,
    dispatchInput: {
      correlationId: string;
      requestId: string;
      outboxEventId?: string;
      leaseOwner?: string;
      profileId?: string;
      profileVersion?: string | null;
      maxFileSizeBytes?: number | null;
      maxDurationSec?: number | null;
      maxSegmentDurationSec?: number | null;
      timeoutSec?: number;
      options?: Record<string, unknown>;
      traceparent?: string;
    },
  ) {
    this.metrics.recordDispatchAttempt();
    const client = this.requirePreprocessingClient();
    const leaseOwner = dispatchInput.leaseOwner ?? `nest-prep-relay-${process.pid}`;
    const leaseExpiresAt = new Date(Date.now() + this.queueConfig.jobExecutionLeaseSeconds * 1000);

    const prepared = await this.tenantContext.runForBackgroundJob(
      { workspaceId, jobId, workerName: leaseOwner },
      async (tx) => {
        const locked = await tx.$queryRaw<LockedPrepJobRow[]>`
          SELECT
            id, workspace_id, media_asset_id, profile_id, profile_version, status,
            attempt_count, max_attempts, correlation_id, original_sha256_hex,
            lease_owner, lease_expires_at
          FROM audio_preprocessing_jobs
          WHERE id = ${jobId}::uuid AND workspace_id = ${workspaceId}::uuid
          FOR UPDATE
        `;
        const row = locked[0];
        if (!row) {
          throw new NotFoundException({
            errorCode: 'PREPROCESSING_JOB_NOT_FOUND',
            message: 'Audio preprocessing job not found.',
          });
        }
        if (TERMINAL_PREP_STATUSES.has(row.status)) {
          if (dispatchInput.outboxEventId) {
            await tx.outboxEvent.updateMany({
              where: {
                id: dispatchInput.outboxEventId,
                status: { in: [OutboxEventStatus.UNPUBLISHED, OutboxEventStatus.PROCESSING] },
              },
              data: {
                status: OutboxEventStatus.PUBLISHED,
                publishedAt: new Date(),
                leaseOwner: null,
                leaseExpiresAt: null,
              },
            });
          }
          return { alreadyTerminal: true as const, status: row.status };
        }

        const asset = await tx.mediaAsset.findFirst({
          where: { id: row.media_asset_id, workspaceId },
          select: {
            id: true,
            storageBucket: true,
            storageKey: true,
            originalFilename: true,
            mimeType: true,
            verifiedSha256Hex: true,
            sha256Hex: true,
          },
        });
        if (!asset) {
          throw new NotFoundException({
            errorCode: 'MEDIA_ASSET_NOT_FOUND',
            message: 'Source media asset not found for preprocessing job.',
          });
        }

        const nextGeneration = row.attempt_count + 1;
        await tx.audioPreprocessingJob.update({
          where: { id: jobId },
          data: {
            status: AudioPreprocessingJobStatus.QUEUED,
            attemptCount: nextGeneration,
            leaseOwner,
            leaseExpiresAt,
            heartbeatAt: new Date(),
            startedAt: row.attempt_count === 0 ? new Date() : undefined,
          },
        });

        return {
          alreadyTerminal: false as const,
          attemptNumber: nextGeneration,
          profileId: dispatchInput.profileId ?? row.profile_id,
          profileVersion: dispatchInput.profileVersion ?? row.profile_version,
          originalSha256: row.original_sha256_hex,
          asset,
        };
      },
    );

    if (prepared.alreadyTerminal) {
      this.metrics.recordDuplicateDispatch();
      return { jobId, status: prepared.status, alreadyTerminal: true };
    }

    const outputPrefix = `workspaces/${workspaceId}/derived/${prepared.asset.id}/preprocessed/${prepared.profileId}/${prepared.profileVersion}/${jobId}`;

    try {
      const accepted = await client.submitPreprocessingJob(
        {
          contract_version: INTERNAL_AI_CONTRACT_VERSION,
          job_id: jobId,
          workspace_id: workspaceId,
          media_asset_id: prepared.asset.id,
          correlation_id: dispatchInput.correlationId,
          request_id: dispatchInput.requestId,
          fencing_generation: prepared.attemptNumber,
          profile_id: prepared.profileId,
          profile_version: prepared.profileVersion,
          storage_bucket: prepared.asset.storageBucket,
          source_storage_key: prepared.asset.storageKey,
          output_storage_prefix: outputPrefix,
          expected_original_sha256: prepared.originalSha256,
          original_filename: prepared.asset.originalFilename,
          declared_mime_type: prepared.asset.mimeType,
          max_file_size_bytes: dispatchInput.maxFileSizeBytes ?? null,
          max_duration_sec: dispatchInput.maxDurationSec ?? null,
          max_segment_duration_sec: dispatchInput.maxSegmentDurationSec ?? null,
          timeout_sec: dispatchInput.timeoutSec ?? this.aiConfig.defaultInferenceTimeoutSec,
          options: dispatchInput.options ?? {},
        },
        {
          requestId: dispatchInput.requestId,
          correlationId: dispatchInput.correlationId,
          traceparent: dispatchInput.traceparent,
        },
      );

      this.metrics.setPythonWorkerAvailability(true);
      if (accepted.idempotent_replay) {
        this.metrics.recordDuplicateDispatch();
      }

      const activeLeaseExpires = new Date(
        Date.now() + this.queueConfig.jobExecutionLeaseSeconds * 1000,
      );

      await this.tenantContext.runForBackgroundJob(
        { workspaceId, jobId, workerName: leaseOwner },
        async (tx) => {
          const locked = await tx.$queryRaw<LockedPrepJobRow[]>`
            SELECT id, workspace_id, media_asset_id, profile_id, profile_version, status, attempt_count, max_attempts, correlation_id, original_sha256_hex, lease_owner, lease_expires_at
            FROM audio_preprocessing_jobs
            WHERE id = ${jobId}::uuid AND workspace_id = ${workspaceId}::uuid
            FOR UPDATE
          `;
          const cur = locked[0];
          if (cur && !TERMINAL_PREP_STATUSES.has(cur.status)) {
            const effectiveGeneration = Math.max(cur.attempt_count, accepted.fencing_generation ?? 1);
            await tx.audioPreprocessingJob.update({
              where: { id: jobId },
              data: {
                status: AudioPreprocessingJobStatus.PREPROCESSING,
                attemptCount: effectiveGeneration,
                profileId: accepted.profile_id,
                profileVersion: accepted.profile_version,
                leaseOwner,
                leaseExpiresAt: activeLeaseExpires,
                heartbeatAt: new Date(),
                errorCode: null,
                errorMessage: null,
              },
            });
          }

          if (dispatchInput.outboxEventId) {
            await this.outbox.markPublished(dispatchInput.outboxEventId, tx);
          } else {
            await tx.outboxEvent.updateMany({
              where: {
                aggregateId: jobId,
                aggregateType: 'AUDIO_PREPROCESSING_JOB',
                status: { in: [OutboxEventStatus.UNPUBLISHED, OutboxEventStatus.PROCESSING] },
              },
              data: {
                status: OutboxEventStatus.PUBLISHED,
                publishedAt: new Date(),
                leaseOwner: null,
                leaseExpiresAt: null,
              },
            });
          }
        },
      );

      return {
        jobId,
        status: AudioPreprocessingJobStatus.PREPROCESSING,
        aiStatus: accepted.status,
        profileId: accepted.profile_id,
        profileVersion: accepted.profile_version,
        fencingGeneration: Math.max(prepared.attemptNumber, accepted.fencing_generation ?? 1),
        idempotentReplay: accepted.idempotent_replay,
      };
    } catch (err) {
      this.metrics.recordDispatchFailure();
      const mapped = err instanceof AiIntegrationError ? err : null;
      const errCode = mapped?.errorCode ?? 'PREPROCESSING_DISPATCH_FAILED';
      const errMsg = mapped?.message ?? (err instanceof Error ? err.message : 'Dispatch failed');
      const retryable = mapped?.retryable ?? true;
      if (mapped && mapped.httpStatus >= 503) {
        this.metrics.setPythonWorkerAvailability(false);
      }

      await this.tenantContext.runForBackgroundJob(
        { workspaceId, jobId, workerName: leaseOwner },
        async (tx) => {
          const locked = await tx.$queryRaw<LockedPrepJobRow[]>`
            SELECT id, workspace_id, media_asset_id, profile_id, profile_version, status, attempt_count, max_attempts, correlation_id, original_sha256_hex, lease_owner, lease_expires_at
            FROM audio_preprocessing_jobs
            WHERE id = ${jobId}::uuid AND workspace_id = ${workspaceId}::uuid
            FOR UPDATE
          `;
          const cur = locked[0];
          if (!cur || TERMINAL_PREP_STATUSES.has(cur.status)) return;

          const exhaust = !retryable || cur.attempt_count >= cur.max_attempts;
          await tx.audioPreprocessingJob.update({
            where: { id: jobId },
            data: {
              status: exhaust
                ? AudioPreprocessingJobStatus.FAILED
                : AudioPreprocessingJobStatus.QUEUED,
              errorCode: errCode.slice(0, 64),
              errorMessage: errMsg.slice(0, 1000),
              leaseOwner: null,
              leaseExpiresAt: null,
              ...(exhaust ? { completedAt: new Date(), deadLetteredAt: new Date() } : {}),
            },
          });
          if (exhaust) {
            this.metrics.recordDeadLetter();
          }
        },
      );

      this.logger.log({
        level: 'warn',
        event: 'audio.preprocessing.dispatch_failed',
        requestId: dispatchInput.requestId,
        workspaceId,
        metadata: { jobId, errCode, retryable },
      });

      throw this.mapAiError(err);
    }
  }

  async syncPreprocessingJobStatus(
    actorUserId: string,
    workspaceId: string,
    jobId: string,
    meta: RequestMeta,
  ) {
    await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const exists = await tx.audioPreprocessingJob.findFirst({
          where: { id: jobId, workspaceId: ctx.workspaceId },
          select: { id: true },
        });
        if (!exists) {
          throw new NotFoundException({
            errorCode: 'PREPROCESSING_JOB_NOT_FOUND',
            message: 'Audio preprocessing job not found in this workspace.',
          });
        }
      },
    );

    const client = this.requirePreprocessingClient();
    let aiStatus: AiPreprocessingJobStatusResponse;
    try {
      aiStatus = await client.getPreprocessingJobStatus(jobId, {
        requestId: meta.requestId,
        correlationId: meta.requestId,
      });
      this.metrics.setPythonWorkerAvailability(true);
    } catch (err) {
      if (err instanceof AiIntegrationError && err.httpStatus >= 503) {
        this.metrics.setPythonWorkerAvailability(false);
      }
      throw this.mapAiError(err);
    }

    return this.reconcilePreprocessingStatus(workspaceId, jobId, aiStatus);
  }

  /**
   * Fenced, atomic PostgreSQL result commit for audio preprocessing:
   * - Locks row FOR UPDATE under FORCE ROW LEVEL SECURITY.
   * - Enforces terminal-state immutability (COMPLETED/FAILED/CANCELLED cannot be overwritten).
   * - Enforces monotonic fencing generation (`incomingGen >= attempt_count`).
   * - Validates workspace key prefix & immutable original SHA-256 invariant before commit.
   */
  async reconcilePreprocessingStatus(
    workspaceId: string,
    jobId: string,
    aiStatus: AiPreprocessingJobStatusResponse,
    opts?: { fencingGeneration?: number },
  ) {
    return this.tenantContext.runForBackgroundJob(
      { workspaceId, jobId, workerName: 'audio-preprocessing-reconciler' },
      async (tx) => {
        const locked = await tx.$queryRaw<LockedPrepJobRow[]>`
          SELECT id, workspace_id, media_asset_id, profile_id, profile_version, status, attempt_count, max_attempts, correlation_id, original_sha256_hex, lease_owner, lease_expires_at
          FROM audio_preprocessing_jobs
          WHERE id = ${jobId}::uuid AND workspace_id = ${workspaceId}::uuid
          FOR UPDATE
        `;
        const cur = locked[0];
        if (!cur) {
          throw new NotFoundException({
            errorCode: 'PREPROCESSING_JOB_NOT_FOUND',
            message: 'Audio preprocessing job not found.',
          });
        }

        const incomingGen = opts?.fencingGeneration ?? aiStatus.fencing_generation;
        const isStaleGeneration = incomingGen !== undefined && incomingGen < cur.attempt_count;

        if (TERMINAL_PREP_STATUSES.has(cur.status)) {
          if (isStaleGeneration) {
            this.logger.log({
              level: 'warn',
              event: 'audio.preprocessing.stale_fencing_rejected',
              requestId: cur.correlation_id ?? jobId,
              workspaceId,
              metadata: {
                jobId,
                incomingGeneration: incomingGen,
                currentGeneration: cur.attempt_count,
                currentStatus: cur.status,
              },
            });
          }
          return {
            jobId,
            status: cur.status,
            alreadyCommitted: true,
            staleFencingRejected: isStaleGeneration,
            aiStatus: aiStatus.status,
          };
        }

        if (isStaleGeneration) {
          this.logger.log({
            level: 'warn',
            event: 'audio.preprocessing.stale_fencing_rejected',
            requestId: cur.correlation_id ?? jobId,
            workspaceId,
            metadata: {
              jobId,
              incomingGeneration: incomingGen,
              currentGeneration: cur.attempt_count,
              currentStatus: cur.status,
            },
          });
          return {
            jobId,
            status: cur.status,
            alreadyCommitted: false,
            staleFencingRejected: true,
            aiStatus: aiStatus.status,
          };
        }

        const nextGeneration =
          incomingGen !== undefined ? Math.max(cur.attempt_count, incomingGen) : cur.attempt_count;

        if (aiStatus.status === 'SUCCEEDED' && aiStatus.result) {
          const validated = PreprocessingResultSchema.parse(aiStatus.result);
          const expectedDerivedPrefix = `workspaces/${workspaceId}/derived/`;
          if (!validated.processed_storage_key.startsWith(expectedDerivedPrefix)) {
            throw new BadRequestException({
              errorCode: 'CROSS_WORKSPACE_ARTIFACT_VIOLATION',
              message: 'Processed storage key escaped authorized workspace derived prefix.',
            });
          }
          if (validated.original_sha256.toLowerCase() !== cur.original_sha256_hex.toLowerCase()) {
            throw new ConflictException({
              errorCode: 'ORIGINAL_SHA256_MISMATCH',
              message: 'Preprocessing result original SHA-256 diverged from authoritative asset.',
            });
          }

          await tx.audioPreprocessingJob.update({
            where: { id: jobId },
            data: {
              status: AudioPreprocessingJobStatus.COMPLETED,
              attemptCount: nextGeneration,
              profileId: validated.profile_id,
              profileVersion: validated.profile_version,
              leaseOwner: null,
              leaseExpiresAt: null,
              processedStorageBucket: validated.processed_storage_bucket,
              processedStorageKey: validated.processed_storage_key,
              processedSha256Hex: validated.processed_sha256.toLowerCase(),
              processedByteSize: BigInt(validated.processed_byte_size),
              durationMs: validated.duration_ms,
              sampleRateHz: validated.sample_rate_hz,
              channels: validated.channels,
              codecName: validated.codec_name,
              bitDepth: validated.bit_depth,
              ffmpegVersion: validated.ffmpeg_version.slice(0, 128),
              peakDbfs:
                validated.signal_analysis.peak_dbfs !== null
                  ? new Prisma.Decimal(validated.signal_analysis.peak_dbfs.toFixed(3))
                  : null,
              rmsDbfs:
                validated.signal_analysis.rms_dbfs !== null
                  ? new Prisma.Decimal(validated.signal_analysis.rms_dbfs.toFixed(3))
                  : null,
              clippingDetected: validated.signal_analysis.clipping_detected,
              clippedSampleCount: validated.signal_analysis.clipped_sample_count,
              silenceRatio: new Prisma.Decimal(validated.signal_analysis.silence_ratio.toFixed(5)),
              isMostlySilent: validated.signal_analysis.is_mostly_silent,
              segmentCount: validated.segments.length,
              segmentsJson: validated.segments as unknown as Prisma.InputJsonValue,
              parametersJson: validated.processing_parameters as Prisma.InputJsonValue,
              validationResultJson: validated.validation_report as unknown as Prisma.InputJsonValue,
              warningsJson: validated.warnings as unknown as Prisma.InputJsonValue,
              errorCode: null,
              errorMessage: null,
              completedAt: new Date(),
            },
          });

          await this.auditLog.record(
            {
              workspaceId,
              actorRole: 'PREPROCESSING_RECONCILER',
              action: 'AUDIO_PREPROCESSING_JOB_COMPLETED',
              resourceType: 'AUDIO_PREPROCESSING_JOB',
              resourceId: jobId,
              requestId: cur.correlation_id ?? jobId,
              metadata: {
                profileId: validated.profile_id,
                profileVersion: validated.profile_version,
                processedSha256Prefix: validated.processed_sha256.slice(0, 12),
                durationMs: validated.duration_ms,
                segmentCount: validated.segments.length,
                clippingDetected: validated.signal_analysis.clipping_detected,
                isMostlySilent: validated.signal_analysis.is_mostly_silent,
              },
            },
            tx,
          );

          return {
            jobId,
            status: AudioPreprocessingJobStatus.COMPLETED,
            alreadyCommitted: false,
            staleFencingRejected: false,
            fencingGeneration: nextGeneration,
            result: validated,
          };
        }

        if (
          aiStatus.status === 'FAILED' ||
          aiStatus.status === 'TIMED_OUT' ||
          aiStatus.status === 'CANCELLED'
        ) {
          const errCode = aiStatus.error?.error_code ?? aiStatus.status;
          const errMsg =
            aiStatus.error?.message ?? `Audio preprocessing ended with ${aiStatus.status}`;
          const isRetryable = aiStatus.error?.retryable ?? aiStatus.status !== 'FAILED';

          if (isRetryable && nextGeneration < cur.max_attempts) {
            await tx.audioPreprocessingJob.update({
              where: { id: jobId },
              data: {
                status: AudioPreprocessingJobStatus.QUEUED,
                attemptCount: nextGeneration,
                leaseOwner: null,
                leaseExpiresAt: null,
                errorCode: errCode.slice(0, 64),
                errorMessage: errMsg.slice(0, 1000),
              },
            });

            await this.outbox.enqueue(tx, {
              workspaceId,
              aggregateId: jobId,
              aggregateType: 'AUDIO_PREPROCESSING_JOB',
              eventType: 'audio.preprocessing.requested',
              payload: {
                jobId,
                workspaceId,
                mediaAssetId: cur.media_asset_id,
                correlationId: cur.correlation_id ?? `prep_${jobId}`,
                profileId: cur.profile_id,
                profileVersion: cur.profile_version,
                retryAfterFailure: true,
              },
            });

            this.metrics.recordJobRecovery();
            return {
              jobId,
              status: AudioPreprocessingJobStatus.QUEUED,
              alreadyCommitted: false,
              staleFencingRejected: false,
              requeued: true,
              error: aiStatus.error,
            };
          }

          await tx.audioPreprocessingJob.update({
            where: { id: jobId },
            data: {
              status: AudioPreprocessingJobStatus.FAILED,
              attemptCount: nextGeneration,
              errorCode: errCode.slice(0, 64),
              errorMessage: errMsg.slice(0, 1000),
              ...(aiStatus.error?.validation_report
                ? {
                    validationResultJson:
                      aiStatus.error.validation_report as unknown as Prisma.InputJsonValue,
                  }
                : {}),
              leaseOwner: null,
              leaseExpiresAt: null,
              completedAt: new Date(),
              deadLetteredAt: isRetryable ? new Date() : null,
            },
          });

          if (isRetryable) {
            this.metrics.recordDeadLetter();
          }

          return {
            jobId,
            status: AudioPreprocessingJobStatus.FAILED,
            alreadyCommitted: false,
            staleFencingRejected: false,
            error: aiStatus.error,
          };
        }

        await tx.audioPreprocessingJob.update({
          where: { id: jobId },
          data: { heartbeatAt: new Date(), attemptCount: nextGeneration },
        });

        return {
          jobId,
          status: cur.status,
          alreadyCommitted: false,
          staleFencingRejected: false,
          aiStatus: aiStatus.status,
        };
      },
    );
  }

  /**
   * Bounded, concurrency-safe reconciler for abandoned or Redis-lost audio preprocessing jobs.
   */
  async reconcileAbandonedPreprocessingJobsForWorkspace(
    workspaceId: string,
    options?: { workerId?: string; requestId?: string; batchLimit?: number },
  ) {
    const workerId = options?.workerId ?? `prep-reconciler-${process.pid}`;
    const requestId = options?.requestId ?? `prec_${randomUUID().slice(0, 8)}`;
    const batchLimit = Math.min(Math.max(options?.batchLimit ?? 50, 1), 100);
    const client = this.requirePreprocessingClient();

    const expiredJobs = await this.tenantContext.runForBackgroundJob(
      { workspaceId, jobId: 'reconcile-prep-abandoned', workerName: workerId },
      async (tx) => {
        return tx.audioPreprocessingJob.findMany({
          where: {
            workspaceId,
            status: {
              in: [AudioPreprocessingJobStatus.QUEUED, AudioPreprocessingJobStatus.PREPROCESSING],
            },
            leaseExpiresAt: { lte: new Date() },
          },
          orderBy: { leaseExpiresAt: 'asc' },
          take: batchLimit,
        });
      },
    );

    let extendedHealthy = 0;
    let recovered = 0;
    let completed = 0;
    let deadLettered = 0;
    let unavailableDeferred = 0;

    const maxHardRuntimeMs = Math.max(
      this.aiConfig.defaultInferenceTimeoutSec * 1000 * 2,
      1_800_000,
    );

    for (const job of expiredJobs) {
      const correlationId = job.correlationId ?? `prep_${job.id}`;
      let aiStatus: AiPreprocessingJobStatusResponse | null = null;
      let aiReachable = true;
      let aiUnavailableReason: string | null = null;

      try {
        aiStatus = await client.getPreprocessingJobStatus(job.id, { requestId, correlationId });
        this.metrics.setPythonWorkerAvailability(true);
      } catch (err) {
        if (err instanceof AiIntegrationError && err.httpStatus === 404) {
          aiStatus = null;
        } else {
          aiReachable = false;
          aiUnavailableReason = err instanceof Error ? err.message : 'AI/Redis unavailable';
          this.metrics.setPythonWorkerAvailability(false);
        }
      }

      if (aiStatus?.status === 'SUCCEEDED' && aiStatus.result) {
        const res = await this.reconcilePreprocessingStatus(workspaceId, job.id, aiStatus);
        if (
          !res.alreadyCommitted &&
          !res.staleFencingRejected &&
          res.status === AudioPreprocessingJobStatus.COMPLETED
        ) {
          completed += 1;
        }
        continue;
      }

      const nowMs = Date.now();
      const elapsedMs = job.startedAt ? nowMs - job.startedAt.getTime() : 0;
      const aiLeaseExpiresMs = aiStatus?.lease_expires_at
        ? Date.parse(aiStatus.lease_expires_at)
        : Number.NaN;
      const isHealthyLongRunning =
        aiReachable &&
        (aiStatus?.status === 'RUNNING' || aiStatus?.status === 'QUEUED') &&
        Number.isFinite(aiLeaseExpiresMs) &&
        aiLeaseExpiresMs > nowMs &&
        elapsedMs < maxHardRuntimeMs;

      const nonRetryableError =
        aiStatus?.status === 'FAILED' && aiStatus.error && !aiStatus.error.retryable;

      await this.tenantContext.runForBackgroundJob(
        { workspaceId, jobId: job.id, workerName: workerId },
        async (tx) => {
          const locked = await tx.$queryRaw<LockedPrepJobRow[]>`
            SELECT id, workspace_id, media_asset_id, profile_id, profile_version, status, attempt_count, max_attempts, correlation_id, original_sha256_hex, lease_owner, lease_expires_at
            FROM audio_preprocessing_jobs
            WHERE id = ${job.id}::uuid AND workspace_id = ${workspaceId}::uuid
            FOR UPDATE SKIP LOCKED
          `;
          const cur = locked[0];
          if (!cur || TERMINAL_PREP_STATUSES.has(cur.status)) return;
          if (!cur.lease_expires_at || cur.lease_expires_at.getTime() > Date.now()) return;

          if (isHealthyLongRunning) {
            const extendedUntil = new Date(
              Math.max(
                aiLeaseExpiresMs,
                Date.now() + this.queueConfig.jobExecutionLeaseSeconds * 1000,
              ),
            );
            await tx.audioPreprocessingJob.update({
              where: { id: cur.id },
              data: {
                leaseOwner: aiStatus?.lease_owner ?? cur.lease_owner,
                leaseExpiresAt: extendedUntil,
                heartbeatAt: new Date(),
              },
            });
            extendedHealthy += 1;
            return;
          }

          this.metrics.recordLeaseExpiration();

          if (!aiReachable && cur.attempt_count >= cur.max_attempts && elapsedMs < maxHardRuntimeMs) {
            const deferSec = Math.min(30, this.queueConfig.jobExecutionLeaseSeconds);
            await tx.audioPreprocessingJob.update({
              where: { id: cur.id },
              data: { leaseExpiresAt: new Date(Date.now() + deferSec * 1000) },
            });
            unavailableDeferred += 1;
            return;
          }

          if (nonRetryableError || cur.attempt_count >= cur.max_attempts) {
            const errCode = nonRetryableError
              ? (aiStatus?.error?.error_code ?? 'PREPROCESSING_NON_RETRYABLE_FAILURE')
              : 'PREPROCESSING_ABANDONED_MAX_RETRIES';
            const errMsg = nonRetryableError
              ? (aiStatus?.error?.message ?? 'Non-retryable audio preprocessing failure.')
              : `Audio preprocessing job remained abandoned after ${cur.attempt_count}/${cur.max_attempts} attempts.`;

            await tx.audioPreprocessingJob.update({
              where: { id: cur.id },
              data: {
                status: AudioPreprocessingJobStatus.FAILED,
                errorCode: errCode.slice(0, 64),
                errorMessage: errMsg.slice(0, 1000),
                leaseOwner: null,
                leaseExpiresAt: null,
                completedAt: new Date(),
                deadLetteredAt: new Date(),
              },
            });
            this.metrics.recordAbandonedJob();
            this.metrics.recordDeadLetter();
            deadLettered += 1;
            return;
          }

          const storedParams = (job.parametersJson ?? {}) as Record<string, unknown>;
          await tx.audioPreprocessingJob.update({
            where: { id: cur.id },
            data: {
              status: AudioPreprocessingJobStatus.QUEUED,
              leaseOwner: null,
              leaseExpiresAt: null,
              errorCode: aiReachable ? 'LEASE_EXPIRED_RECOVERY' : 'AI_UNREACHABLE_RECOVERY',
              errorMessage: 'Abandoned audio preprocessing job recovered from PostgreSQL.',
            },
          });

          await this.outbox.enqueue(tx, {
            workspaceId,
            aggregateId: cur.id,
            aggregateType: 'AUDIO_PREPROCESSING_JOB',
            eventType: 'audio.preprocessing.requested',
            payload: {
              jobId: cur.id,
              workspaceId,
              mediaAssetId: cur.media_asset_id,
              correlationId,
              profileId: cur.profile_id,
              profileVersion: cur.profile_version,
              maxFileSizeBytes: (storedParams.maxFileSizeBytes as number | null) ?? null,
              maxDurationSec: (storedParams.maxDurationSec as number | null) ?? null,
              maxSegmentDurationSec: (storedParams.maxSegmentDurationSec as number | null) ?? null,
              recoveredFromAbandonment: true,
            },
          });

          this.metrics.recordAbandonedJob();
          this.metrics.recordJobRecovery();
          recovered += 1;

          this.logger.log({
            level: aiReachable ? 'info' : 'warn',
            event: 'audio.preprocessing.abandoned_recovered',
            requestId,
            workspaceId,
            metadata: {
              jobId: cur.id,
              attemptCount: cur.attempt_count,
              aiReachable,
              reason: aiUnavailableReason,
            },
          });
        },
      );
    }

    return {
      workspaceId,
      inspectedExpiredJobs: expiredJobs.length,
      extendedHealthy,
      recovered,
      completed,
      deadLettered,
      unavailableDeferred,
    };
  }

  async getPreprocessingJob(actorUserId: string, workspaceId: string, jobId: string) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const job = await tx.audioPreprocessingJob.findFirst({
          where: { id: jobId, workspaceId: ctx.workspaceId },
        });
        if (!job) {
          throw new NotFoundException({
            errorCode: 'PREPROCESSING_JOB_NOT_FOUND',
            message: 'Audio preprocessing job not found in this workspace.',
          });
        }
        return {
          ...job,
          processedByteSize: job.processedByteSize?.toString() ?? null,
          peakDbfs: job.peakDbfs !== null ? Number(job.peakDbfs) : null,
          rmsDbfs: job.rmsDbfs !== null ? Number(job.rmsDbfs) : null,
          silenceRatio: job.silenceRatio !== null ? Number(job.silenceRatio) : null,
        };
      },
    );
  }

  /**
   * Generates a short-lived private presigned GET URL strictly for a COMPLETED preprocessing
   * artifact owned by the caller's authorized workspace. Never logs the signed URL.
   */
  async getProcessedArtifactDownloadUrl(
    actorUserId: string,
    workspaceId: string,
    jobId: string,
    segmentIndex: number | undefined,
    meta: RequestMeta,
  ) {
    const target = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const job = await tx.audioPreprocessingJob.findFirst({
          where: { id: jobId, workspaceId: ctx.workspaceId },
        });
        if (!job) {
          throw new NotFoundException({
            errorCode: 'PREPROCESSING_JOB_NOT_FOUND',
            message: 'Audio preprocessing job not found in this workspace.',
          });
        }
        if (
          job.status !== AudioPreprocessingJobStatus.COMPLETED ||
          !job.processedStorageBucket ||
          !job.processedStorageKey
        ) {
          throw new ConflictException({
            errorCode: 'PREPROCESSING_ARTIFACT_NOT_READY',
            message: `Processed artifact is not available while job status is ${job.status}.`,
          });
        }

        const expectedPrefix = `workspaces/${ctx.workspaceId}/derived/`;
        let bucket = job.processedStorageBucket;
        let key = job.processedStorageKey;
        let expectedSha256 = job.processedSha256Hex;
        let filename = `preprocessed-${job.id.slice(0, 8)}.wav`;

        if (segmentIndex !== undefined) {
          const segs = (Array.isArray(job.segmentsJson) ? job.segmentsJson : []) as AudioSegmentArtifact[];
          const found = segs.find((s) => s.segment_index === segmentIndex);
          if (!found) {
            throw new NotFoundException({
              errorCode: 'PREPROCESSING_SEGMENT_NOT_FOUND',
              message: `Segment index ${segmentIndex} does not exist for this preprocessing job.`,
            });
          }
          bucket = found.storage_bucket;
          key = found.storage_key;
          expectedSha256 = found.sha256_hex;
          filename = `preprocessed-${job.id.slice(0, 8)}-seg-${segmentIndex}.wav`;
        }

        if (!key.startsWith(expectedPrefix)) {
          throw new ConflictException({
            errorCode: 'CROSS_WORKSPACE_ARTIFACT_VIOLATION',
            message: 'Artifact storage key does not match workspace ownership.',
          });
        }

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'AUDIO_PREPROCESSED_ARTIFACT_URL_ISSUED',
            resourceType: 'AUDIO_PREPROCESSING_JOB',
            resourceId: job.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { segmentIndex: segmentIndex ?? null },
          },
          tx,
        );

        return { bucket, key, expectedSha256, filename };
      },
    );

    const expiresInSeconds = this.mediaConfig.downloadUrlTtlSeconds;
    const downloadUrl = await this.storage.createPresignedGetUrl({
      bucket: target.bucket,
      key: target.key,
      contentDisposition: `attachment; filename="${target.filename}"`,
      responseContentType: 'audio/wav',
      responseCacheControl: 'private, no-store, max-age=0',
      expiresInSeconds,
    });

    return {
      jobId,
      segmentIndex: segmentIndex ?? null,
      expectedSha256: target.expectedSha256,
      expiresInSeconds,
      downloadUrl,
    };
  }

  async cancelPreprocessingJob(
    actorUserId: string,
    workspaceId: string,
    jobId: string,
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      PREPROCESS_WRITE_ROLES,
      async (tx, ctx) => {
        const locked = await tx.$queryRaw<LockedPrepJobRow[]>`
          SELECT id, workspace_id, media_asset_id, profile_id, profile_version, status, attempt_count, max_attempts, correlation_id, original_sha256_hex, lease_owner, lease_expires_at
          FROM audio_preprocessing_jobs
          WHERE id = ${jobId}::uuid AND workspace_id = ${ctx.workspaceId}::uuid
          FOR UPDATE
        `;
        const cur = locked[0];
        if (!cur) {
          throw new NotFoundException({
            errorCode: 'PREPROCESSING_JOB_NOT_FOUND',
            message: 'Audio preprocessing job not found.',
          });
        }
        if (TERMINAL_PREP_STATUSES.has(cur.status)) {
          throw new ConflictException({
            errorCode: 'JOB_ALREADY_TERMINAL',
            message: `Cannot cancel preprocessing job already in terminal state ${cur.status}.`,
          });
        }

        await tx.audioPreprocessingJob.update({
          where: { id: cur.id },
          data: {
            status: AudioPreprocessingJobStatus.CANCELLED,
            leaseOwner: null,
            leaseExpiresAt: null,
            completedAt: new Date(),
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'AUDIO_PREPROCESSING_JOB_CANCELLED',
            resourceType: 'AUDIO_PREPROCESSING_JOB',
            resourceId: cur.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
          },
          tx,
        );

        return { jobId: cur.id, status: AudioPreprocessingJobStatus.CANCELLED };
      },
    );
  }

  private mapAiError(err: unknown): HttpException {
    if (err instanceof HttpException) return err;
    if (err instanceof AiIntegrationError) {
      return new HttpException(
        { errorCode: err.errorCode, message: err.message, retryable: err.retryable },
        err.httpStatus,
      );
    }
    return new HttpException(
      {
        errorCode: 'AUDIO_PREPROCESSING_ERROR',
        message: 'Unexpected audio preprocessing error.',
        retryable: true,
      },
      502,
    );
  }
}
