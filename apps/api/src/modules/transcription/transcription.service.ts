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
  TranscriptionJobStatus,
  WorkspaceMemberRole,
} from '@prisma/client';
import { canonicalizeJson } from '@mis/music-ir';
import { createHash, randomUUID } from 'node:crypto';
import type { AiIntegrationConfig } from '../../common/config/ai-integration.config.js';
import { QUEUE_CONFIG_TOKEN, type QueueConfig } from '../../common/config/queue.config.js';
import { RedactedSecurityLogger } from '../../common/logging/redacted-logger.js';
import { TenantContextService } from '../../infrastructure/database/tenant-context.service.js';
import { OutboxService } from '../../infrastructure/outbox/outbox.service.js';
import {
  type AiJobStatusResponse,
  type AudioFormat,
  AudioFormatSchema,
  CanonicalTranscriptionResultSchema,
  INTERNAL_AI_CONTRACT_VERSION,
  type InstrumentType,
} from '../ai-integration/ai-contract.schemas.js';
import {
  AI_INTEGRATION_CONFIG_TOKEN,
  AI_TRANSCRIPTION_CLIENT_TOKEN,
  AiIntegrationError,
  type AiTranscriptionClientPort,
} from '../ai-integration/ai-transcription-client.port.js';
import { AuditLogService } from '../audit-governance/audit-log.service.js';
import type { RequestMeta } from '../identity-access/auth.service.js';
import { TranscriptionMetricsService } from './transcription-metrics.service.js';

const ALL_WS_ROLES: readonly WorkspaceMemberRole[] = [
  WorkspaceMemberRole.OWNER,
  WorkspaceMemberRole.ADMIN,
  WorkspaceMemberRole.EDITOR,
  WorkspaceMemberRole.MEMBER,
  WorkspaceMemberRole.VIEWER,
];

const TRANSCRIBE_WS_ROLES: readonly WorkspaceMemberRole[] = [
  WorkspaceMemberRole.OWNER,
  WorkspaceMemberRole.ADMIN,
  WorkspaceMemberRole.EDITOR,
];

const TERMINAL_JOB_STATUSES = new Set<TranscriptionJobStatus>([
  TranscriptionJobStatus.COMPLETED,
  TranscriptionJobStatus.FAILED,
  TranscriptionJobStatus.CANCELLED,
]);

interface LockedTranscriptionJobRow {
  id: string;
  workspace_id: string;
  project_id: string;
  preprocessing_job_id: string | null;
  status: TranscriptionJobStatus;
  attempt_count: number;
  max_attempts: number;
  correlation_id: string | null;
  lease_owner: string | null;
  lease_expires_at: Date | null;
}

@Injectable()
export class TranscriptionService {
  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly outbox: OutboxService,
    private readonly auditLog: AuditLogService,
    @Inject(AI_INTEGRATION_CONFIG_TOKEN) private readonly aiConfig: AiIntegrationConfig,
    @Inject(AI_TRANSCRIPTION_CLIENT_TOKEN) private readonly aiClient: AiTranscriptionClientPort,
    @Inject(QUEUE_CONFIG_TOKEN) private readonly queueConfig: QueueConfig,
    private readonly metrics: TranscriptionMetricsService,
    private readonly logger: RedactedSecurityLogger,
  ) {}

  async listAvailableModels(actorUserId: string, workspaceId: string, meta: RequestMeta) {
    await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async () => true,
    );

    try {
      const models = await this.aiClient.listModels({
        requestId: meta.requestId,
        correlationId: meta.requestId,
      });
      this.metrics.setPythonWorkerAvailability(true);
      return { models };
    } catch (err) {
      if (err instanceof AiIntegrationError && err.httpStatus >= 503) {
        this.metrics.setPythonWorkerAvailability(false);
      }
      throw this.mapAiError(err);
    }
  }

  /**
   * Creates a transcription job atomically inside a single PostgreSQL ACID transaction:
   * - Verifies Workspace membership, Project ownership/status, and verified READY MediaAsset.
   * - Creates `transcription_jobs` (PENDING), `transcription_inputs`, `job_events`,
   *   `outbox_events` (`transcription.job.requested`), and `audit_logs`.
   */
  async createTranscriptionJob(
    actorUserId: string,
    workspaceId: string,
    input: {
      projectId: string;
      mediaAssetId: string;
      preprocessingJobId?: string;
      instrument?: InstrumentType;
      providerId?: string;
      modelId?: string;
      modelVersion?: string;
      maxAttempts?: number;
      options?: Record<string, unknown>;
    },
    meta: RequestMeta,
  ) {
    const instrument: InstrumentType = input.instrument ?? 'piano';
    const correlationId = meta.requestId || `corr_${randomUUID()}`;
    const maxAttempts = input.maxAttempts ?? this.queueConfig.jobMaxAttempts;

    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      TRANSCRIBE_WS_ROLES,
      async (tx, ctx) => {
        const project = await tx.project.findFirst({
          where: { id: input.projectId, workspaceId: ctx.workspaceId, status: 'ACTIVE' },
          select: { id: true },
        });
        if (!project) {
          throw new NotFoundException({
            errorCode: 'PROJECT_NOT_FOUND',
            message: 'Active project not found in this workspace.',
          });
        }

        const asset = await tx.mediaAsset.findFirst({
          where: { id: input.mediaAssetId, workspaceId: ctx.workspaceId },
          select: {
            id: true,
            status: true,
            storageBucket: true,
            storageKey: true,
            verifiedSha256Hex: true,
            sha256Hex: true,
            byteSize: true,
            containerFormat: true,
            durationMs: true,
            sampleRateHz: true,
            channels: true,
          },
        });

        if (!asset) {
          throw new NotFoundException({
            errorCode: 'MEDIA_ASSET_NOT_FOUND',
            message: 'Media asset not found in this workspace.',
          });
        }

        let verifiedPrepJob: {
          id: string;
          mediaAssetId: string;
          status: AudioPreprocessingJobStatus;
          profileId: string;
          profileVersion: string;
          processedStorageBucket: string | null;
          processedStorageKey: string | null;
          processedSha256Hex: string | null;
          durationMs: number | null;
          sampleRateHz: number | null;
          channels: number | null;
        } | null = null;

        if (input.preprocessingJobId) {
          const prepJob = await tx.audioPreprocessingJob.findFirst({
            where: { id: input.preprocessingJobId, workspaceId: ctx.workspaceId },
            select: {
              id: true,
              mediaAssetId: true,
              status: true,
              profileId: true,
              profileVersion: true,
              processedStorageBucket: true,
              processedStorageKey: true,
              processedSha256Hex: true,
              durationMs: true,
              sampleRateHz: true,
              channels: true,
            },
          });
          if (!prepJob) {
            throw new NotFoundException({
              errorCode: 'PREPROCESSING_JOB_NOT_FOUND',
              message: 'Audio preprocessing job not found in this workspace.',
            });
          }
          if (prepJob.mediaAssetId !== asset.id) {
            throw new BadRequestException({
              errorCode: 'PREPROCESSING_ASSET_MISMATCH',
              message: 'Preprocessing job does not belong to the specified media asset.',
            });
          }
          if (
            prepJob.status !== AudioPreprocessingJobStatus.COMPLETED ||
            !prepJob.processedStorageBucket ||
            !prepJob.processedStorageKey ||
            !prepJob.processedSha256Hex
          ) {
            throw new ConflictException({
              errorCode: 'PREPROCESSING_JOB_NOT_READY',
              message: `Audio preprocessing job in status ${prepJob.status} cannot be used for transcription.`,
            });
          }
          verifiedPrepJob = prepJob;
        }

        const assetAllowed =
          asset.status === MediaAssetStatus.READY ||
          asset.status === MediaAssetStatus.VERIFIED ||
          (verifiedPrepJob !== null && asset.status === MediaAssetStatus.UPLOADED);

        if (!assetAllowed) {
          throw new ConflictException({
            errorCode: 'MEDIA_ASSET_NOT_READY',
            message: `Media asset in status ${asset.status} cannot be transcribed.`,
          });
        }

        const effectiveDurationMs = verifiedPrepJob?.durationMs ?? asset.durationMs;
        const effectiveSampleRateHz = verifiedPrepJob?.sampleRateHz ?? asset.sampleRateHz;
        const effectiveChannels = verifiedPrepJob?.channels ?? asset.channels;
        const parsedFormat = AudioFormatSchema.safeParse(
          (verifiedPrepJob ? 'wav' : asset.containerFormat)?.toLowerCase(),
        );
        if (
          !parsedFormat.success ||
          !effectiveDurationMs ||
          !effectiveSampleRateHz ||
          !effectiveChannels
        ) {
          throw new BadRequestException({
            errorCode: 'MEDIA_METADATA_INCOMPLETE',
            message: 'Media asset is missing verified audio metadata required for transcription.',
          });
        }

        const job = await tx.transcriptionJob.create({
          data: {
            workspaceId: ctx.workspaceId,
            projectId: project.id,
            requestedByUserId: actorUserId,
            preprocessingJobId: verifiedPrepJob?.id ?? null,
            status: TranscriptionJobStatus.PENDING,
            progressPct: 0,
            estimatedCredits: 0n,
            maxAttempts,
            correlationId,
          },
        });

        await tx.transcriptionInput.create({
          data: {
            workspaceId: ctx.workspaceId,
            transcriptionJobId: job.id,
            mediaAssetId: asset.id,
          },
        });

        await tx.jobEvent.create({
          data: {
            workspaceId: ctx.workspaceId,
            transcriptionJobId: job.id,
            fromStatus: null,
            toStatus: TranscriptionJobStatus.PENDING,
            message: `Transcription job created for instrument=${instrument}`,
          },
        });

        const outboxEvent = await this.outbox.enqueue(tx, {
          workspaceId: ctx.workspaceId,
          aggregateId: job.id,
          aggregateType: 'TRANSCRIPTION_JOB',
          eventType: 'transcription.job.requested',
          payload: {
            jobId: job.id,
            workspaceId: ctx.workspaceId,
            projectId: project.id,
            mediaAssetId: asset.id,
            preprocessingJobId: verifiedPrepJob?.id ?? null,
            correlationId,
            instrument,
            providerId: input.providerId ?? null,
            modelId: input.modelId ?? null,
            modelVersion: input.modelVersion ?? null,
            options: (input.options ?? {}) as Record<string, never>,
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'TRANSCRIPTION_JOB_CREATED',
            resourceType: 'TRANSCRIPTION_JOB',
            resourceId: job.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: {
              projectId: project.id,
              mediaAssetId: asset.id,
              preprocessingJobId: verifiedPrepJob?.id ?? null,
              instrument,
              correlationId,
            },
          },
          tx,
        );

        return {
          jobId: job.id,
          outboxEventId: outboxEvent.id,
          workspaceId: ctx.workspaceId,
          projectId: project.id,
          mediaAssetId: asset.id,
          preprocessingJobId: verifiedPrepJob?.id ?? null,
          status: job.status,
          correlationId,
          createdAt: job.createdAt,
        };
      },
    );
  }

  /**
   * Orchestration dispatch step (invoked by BullMQ Outbox Relay Worker or recovery):
   * - Acquires row lock FOR UPDATE on transcription_jobs.
   * - Sends authenticated, non-blocking `202 Accepted` dispatch to Python AI Service.
   * - ONLY marks the associated outbox event PUBLISHED AFTER successful Python acknowledgement.
   * - Sets durable PostgreSQL execution lease (`lease_owner`, `lease_expires_at`, `heartbeat_at`).
   */
  async dispatchJobToAiService(
    workspaceId: string,
    jobId: string,
    dispatchInput: {
      correlationId: string;
      requestId: string;
      outboxEventId?: string;
      leaseOwner?: string;
      instrument?: InstrumentType;
      providerId?: string | null;
      modelId?: string | null;
      modelVersion?: string | null;
      timeoutSec?: number;
      options?: Record<string, unknown>;
      traceparent?: string;
    },
  ) {
    this.metrics.recordDispatchAttempt();
    const leaseOwner = dispatchInput.leaseOwner ?? `nest-relay-${process.pid}`;
    const leaseExpiresAt = new Date(Date.now() + this.queueConfig.jobExecutionLeaseSeconds * 1000);

    const prepared = await this.tenantContext.runForBackgroundJob(
      { workspaceId, jobId, workerName: leaseOwner },
      async (tx) => {
        const locked = await tx.$queryRaw<LockedTranscriptionJobRow[]>`
          SELECT
            id, workspace_id, project_id, preprocessing_job_id, status, attempt_count,
            max_attempts, correlation_id, lease_owner, lease_expires_at
          FROM transcription_jobs
          WHERE id = ${jobId}::uuid AND workspace_id = ${workspaceId}::uuid
          FOR UPDATE
        `;
        const row = locked[0];
        if (!row) {
          throw new NotFoundException({
            errorCode: 'TRANSCRIPTION_JOB_NOT_FOUND',
            message: 'Transcription job not found.',
          });
        }
        if (TERMINAL_JOB_STATUSES.has(row.status)) {
          if (dispatchInput.outboxEventId) {
            await tx.outboxEvent.updateMany({
              where: {
                id: dispatchInput.outboxEventId,
                status: { in: [OutboxEventStatus.UNPUBLISHED, OutboxEventStatus.PROCESSING] },
              },
              data: { status: OutboxEventStatus.PUBLISHED, publishedAt: new Date(), leaseOwner: null, leaseExpiresAt: null },
            });
          }
          return { alreadyTerminal: true as const, status: row.status };
        }

        const input = await tx.transcriptionInput.findFirst({
          where: { transcriptionJobId: jobId, workspaceId },
          include: { mediaAsset: true },
        });
        if (!input) {
          throw new NotFoundException({
            errorCode: 'TRANSCRIPTION_INPUT_NOT_FOUND',
            message: 'No media asset linked to this transcription job.',
          });
        }

        const asset = input.mediaAsset;
        const audioFormat = (asset.containerFormat?.toLowerCase() ?? 'wav') as AudioFormat;
        const prepJob = row.preprocessing_job_id
          ? await tx.audioPreprocessingJob.findFirst({
              where: {
                id: row.preprocessing_job_id,
                workspaceId,
                status: AudioPreprocessingJobStatus.COMPLETED,
              },
              select: {
                id: true,
                profileId: true,
                profileVersion: true,
                processedStorageBucket: true,
                processedStorageKey: true,
                processedSha256Hex: true,
                durationMs: true,
                sampleRateHz: true,
                channels: true,
              },
            })
          : null;

        await tx.transcriptionJob.update({
          where: { id: jobId },
          data: {
            status: TranscriptionJobStatus.QUEUED,
            attemptCount: { increment: 1 },
            leaseOwner,
            leaseExpiresAt,
            heartbeatAt: new Date(),
            startedAt: row.attempt_count === 0 ? new Date() : undefined,
          },
        });

        await tx.jobEvent.create({
          data: {
            workspaceId,
            transcriptionJobId: jobId,
            fromStatus: row.status,
            toStatus: TranscriptionJobStatus.QUEUED,
            message: `Dispatching job to internal AI service (attempt ${row.attempt_count + 1})`,
          },
        });

        return {
          alreadyTerminal: false as const,
          status: TranscriptionJobStatus.QUEUED,
          attemptNumber: row.attempt_count + 1,
          maxAttempts: row.max_attempts,
          asset,
          prepJob,
          audioFormat,
        };
      },
    );

    if (prepared.alreadyTerminal) {
      this.metrics.recordDuplicateDispatch();
      return { jobId, status: prepared.status, alreadyTerminal: true };
    }

    try {
      const accepted = await this.aiClient.submitJob(
        {
          contract_version: INTERNAL_AI_CONTRACT_VERSION,
          job_id: jobId,
          correlation_id: dispatchInput.correlationId,
          request_id: dispatchInput.requestId,
          provider_id: dispatchInput.providerId ?? null,
          model_id: dispatchInput.modelId ?? null,
          model_version: dispatchInput.modelVersion ?? null,
          instrument: dispatchInput.instrument ?? 'piano',
          fencing_generation: prepared.attemptNumber,
          audio_source: {
            media_asset_id: prepared.asset.id,
            storage_bucket: prepared.asset.storageBucket,
            storage_key: prepared.asset.storageKey,
            expected_sha256: prepared.asset.verifiedSha256Hex ?? prepared.asset.sha256Hex,
            byte_size: Number(prepared.asset.byteSize),
            audio_format: prepared.audioFormat,
            duration_ms: prepared.prepJob?.durationMs ?? prepared.asset.durationMs ?? 1000,
            sample_rate_hz: prepared.prepJob?.sampleRateHz ?? prepared.asset.sampleRateHz ?? 44100,
            channels: prepared.prepJob?.channels ?? prepared.asset.channels ?? 1,
            ...(prepared.prepJob
              ? {
                  preprocessing_job_id: prepared.prepJob.id,
                  preprocessing_profile_id: prepared.prepJob.profileId,
                  preprocessing_profile_version: prepared.prepJob.profileVersion,
                  processed_storage_bucket: prepared.prepJob.processedStorageBucket,
                  processed_storage_key: prepared.prepJob.processedStorageKey,
                  processed_sha256: prepared.prepJob.processedSha256Hex,
                }
              : {}),
          },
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
          const locked = await tx.$queryRaw<LockedTranscriptionJobRow[]>`
            SELECT id, workspace_id, project_id, preprocessing_job_id, status, attempt_count, max_attempts, correlation_id, lease_owner, lease_expires_at
            FROM transcription_jobs
            WHERE id = ${jobId}::uuid AND workspace_id = ${workspaceId}::uuid
            FOR UPDATE
          `;
          const cur = locked[0];
          if (cur && !TERMINAL_JOB_STATUSES.has(cur.status)) {
            const effectiveGeneration = Math.max(cur.attempt_count, accepted.fencing_generation ?? 1);
            await tx.transcriptionJob.update({
              where: { id: jobId },
              data: {
                status: TranscriptionJobStatus.TRANSCRIBING,
                progressPct: 25,
                attemptCount: effectiveGeneration,
                leaseOwner,
                leaseExpiresAt: activeLeaseExpires,
                heartbeatAt: new Date(),
                errorCode: null,
                errorMessage: null,
              },
            });

            await tx.jobEvent.create({
              data: {
                workspaceId,
                transcriptionJobId: jobId,
                fromStatus: cur.status,
                toStatus: TranscriptionJobStatus.TRANSCRIBING,
                message: `Accepted by AI provider ${accepted.provider_id}/${accepted.model_id}@${accepted.model_version} (gen=${effectiveGeneration}, replay=${accepted.idempotent_replay})`,
              },
            });
          }

          // Mark outbox PUBLISHED strictly AFTER Python 202 acknowledgement!
          if (dispatchInput.outboxEventId) {
            await this.outbox.markPublished(dispatchInput.outboxEventId, tx);
          } else {
            await tx.outboxEvent.updateMany({
              where: {
                aggregateId: jobId,
                aggregateType: 'TRANSCRIPTION_JOB',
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
        status: TranscriptionJobStatus.TRANSCRIBING,
        aiStatus: accepted.status,
        providerId: accepted.provider_id,
        modelId: accepted.model_id,
        modelVersion: accepted.model_version,
        fencingGeneration: Math.max(prepared.attemptNumber, accepted.fencing_generation ?? 1),
        idempotentReplay: accepted.idempotent_replay,
      };
    } catch (err) {
      this.metrics.recordDispatchFailure();
      const mapped = err instanceof AiIntegrationError ? err : null;
      const errCode = mapped?.errorCode ?? 'AI_DISPATCH_FAILED';
      const errMsg = mapped?.message ?? (err instanceof Error ? err.message : 'AI dispatch error');
      const retryable = mapped?.retryable ?? true;
      if (mapped && mapped.httpStatus >= 503) {
        this.metrics.setPythonWorkerAvailability(false);
      }

      await this.tenantContext.runForBackgroundJob(
        { workspaceId, jobId, workerName: leaseOwner },
        async (tx) => {
          const locked = await tx.$queryRaw<LockedTranscriptionJobRow[]>`
            SELECT id, workspace_id, project_id, preprocessing_job_id, status, attempt_count, max_attempts, correlation_id, lease_owner, lease_expires_at
            FROM transcription_jobs
            WHERE id = ${jobId}::uuid AND workspace_id = ${workspaceId}::uuid
            FOR UPDATE
          `;
          const cur = locked[0];
          if (!cur || TERMINAL_JOB_STATUSES.has(cur.status)) return;

          const exhaust = !retryable || cur.attempt_count >= cur.max_attempts;
          const nextStatus = exhaust
            ? TranscriptionJobStatus.FAILED
            : TranscriptionJobStatus.QUEUED;

          await tx.transcriptionJob.update({
            where: { id: jobId },
            data: {
              status: nextStatus,
              errorCode: errCode.slice(0, 64),
              errorMessage: errMsg.slice(0, 1000),
              leaseOwner: null,
              leaseExpiresAt: null,
              ...(exhaust ? { completedAt: new Date(), deadLetteredAt: new Date() } : {}),
            },
          });

          await tx.jobEvent.create({
            data: {
              workspaceId,
              transcriptionJobId: jobId,
              fromStatus: cur.status,
              toStatus: nextStatus,
              message: `Dispatch error (${errCode}, retryable=${retryable}): ${errMsg.slice(0, 300)}`,
            },
          });

          if (exhaust) {
            this.metrics.recordDeadLetter();
          }
        },
      );

      this.logger.log({
        level: 'warn',
        event: 'transcription.dispatch.failed',
        requestId: dispatchInput.requestId,
        workspaceId,
        metadata: { jobId, errCode, retryable },
      });

      throw this.mapAiError(err);
    }
  }

  /**
   * Reconciles abandoned or stuck jobs in QUEUED/TRANSCRIBING whose PostgreSQL lease expired.
   * - Queries Python AI service first to avoid duplicate work if inference actually finished
   *   OR is still healthy and actively heartbeating a long-running inference.
   * - Re-validates lease expiration inside FOR UPDATE SKIP LOCKED so concurrent reconcilers
   *   cannot double-claim or double-recover the same job.
   * - Handles Python/Redis unavailability gracefully without falsely failing healthy jobs.
   * - Moves permanently stuck / exhausted jobs to terminal FAILED + dead_lettered_at.
   */
  async reconcileAbandonedJobsForWorkspace(
    workspaceId: string,
    options?: { workerId?: string; requestId?: string; batchLimit?: number },
  ) {
    const workerId = options?.workerId ?? `reconciler-${process.pid}`;
    const requestId = options?.requestId ?? `rec_${randomUUID().slice(0, 8)}`;
    const batchLimit = Math.min(Math.max(options?.batchLimit ?? 50, 1), 100);

    const expiredJobs = await this.tenantContext.runForBackgroundJob(
      { workspaceId, jobId: 'reconcile-abandoned', workerName: workerId },
      async (tx) => {
        return tx.transcriptionJob.findMany({
          where: {
            workspaceId,
            status: { in: [TranscriptionJobStatus.QUEUED, TranscriptionJobStatus.TRANSCRIBING] },
            leaseExpiresAt: { lte: new Date() },
          },
          include: { inputs: { take: 1 } },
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
      const correlationId = job.correlationId ?? `corr_${job.id}`;

      // Check Python AI service state first before deciding extension vs recovery vs terminal commit
      let aiStatus: AiJobStatusResponse | null = null;
      let aiReachable = true;
      let aiUnavailableReason: string | null = null;
      try {
        aiStatus = await this.aiClient.getJobStatus(job.id, { requestId, correlationId });
        this.metrics.setPythonWorkerAvailability(true);
      } catch (err) {
        if (err instanceof AiIntegrationError && err.httpStatus === 404) {
          aiStatus = null; // Python/Redis lost ephemeral state or crashed before persisting
        } else {
          aiReachable = false;
          aiUnavailableReason = err instanceof Error ? err.message : 'AI/Redis unavailable';
          this.metrics.setPythonWorkerAvailability(false);
        }
      }

      if (aiStatus?.status === 'SUCCEEDED' && aiStatus.result) {
        const res = await this.reconcileAiStatus(workspaceId, job.id, aiStatus);
        if (
          !res.alreadyCommitted &&
          !res.staleFencingRejected &&
          res.status === TranscriptionJobStatus.COMPLETED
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
          const locked = await tx.$queryRaw<LockedTranscriptionJobRow[]>`
            SELECT id, workspace_id, project_id, preprocessing_job_id, status, attempt_count, max_attempts, correlation_id, lease_owner, lease_expires_at
            FROM transcription_jobs
            WHERE id = ${job.id}::uuid AND workspace_id = ${workspaceId}::uuid
            FOR UPDATE SKIP LOCKED
          `;
          const cur = locked[0];
          if (!cur || TERMINAL_JOB_STATUSES.has(cur.status)) return;

          // Re-verify inside lock that the lease is STILL expired (prevents double-claim by concurrent reconcilers)
          if (!cur.lease_expires_at || cur.lease_expires_at.getTime() > Date.now()) {
            return;
          }

          // Protect healthy long-running inference: extend PG lease instead of failing/re-queueing!
          if (isHealthyLongRunning) {
            const extendedUntil = new Date(
              Math.max(aiLeaseExpiresMs, Date.now() + this.queueConfig.jobExecutionLeaseSeconds * 1000),
            );
            await tx.transcriptionJob.update({
              where: { id: cur.id },
              data: {
                leaseOwner: aiStatus?.lease_owner ?? cur.lease_owner,
                leaseExpiresAt: extendedUntil,
                heartbeatAt: new Date(),
              },
            });
            extendedHealthy += 1;
            this.logger.log({
              level: 'info',
              event: 'transcription.job.lease_extended_healthy',
              requestId,
              workspaceId,
              metadata: {
                jobId: cur.id,
                aiStatus: aiStatus?.status,
                aiLeaseOwner: aiStatus?.lease_owner,
                extendedUntil: extendedUntil.toISOString(),
              },
            });
            return;
          }

          this.metrics.recordLeaseExpiration();

          // Transient Python/Redis outage when max attempts reached: defer rather than falsely failing!
          if (!aiReachable && cur.attempt_count >= cur.max_attempts && elapsedMs < maxHardRuntimeMs) {
            const deferSec = Math.min(30, this.queueConfig.jobExecutionLeaseSeconds);
            await tx.transcriptionJob.update({
              where: { id: cur.id },
              data: {
                leaseExpiresAt: new Date(Date.now() + deferSec * 1000),
              },
            });
            unavailableDeferred += 1;
            this.logger.log({
              level: 'warn',
              event: 'transcription.job.reconcile_ai_unavailable_deferred',
              requestId,
              workspaceId,
              metadata: {
                jobId: cur.id,
                attemptCount: cur.attempt_count,
                deferSeconds: deferSec,
                reason: aiUnavailableReason,
              },
            });
            return;
          }

          if (nonRetryableError || cur.attempt_count >= cur.max_attempts) {
            const errCode = nonRetryableError
              ? (aiStatus?.error?.error_code ?? 'AI_NON_RETRYABLE_FAILURE')
              : 'JOB_ABANDONED_MAX_RETRIES';
            const errMsg = nonRetryableError
              ? (aiStatus?.error?.message ?? 'Non-retryable AI failure during reconciliation.')
              : `Job remained stuck past lease expiration after ${cur.attempt_count}/${cur.max_attempts} attempts.`;

            await tx.transcriptionJob.update({
              where: { id: cur.id },
              data: {
                status: TranscriptionJobStatus.FAILED,
                errorCode: errCode.slice(0, 64),
                errorMessage: errMsg.slice(0, 1000),
                leaseOwner: null,
                leaseExpiresAt: null,
                completedAt: new Date(),
                deadLetteredAt: new Date(),
              },
            });

            await tx.jobEvent.create({
              data: {
                workspaceId,
                transcriptionJobId: cur.id,
                fromStatus: cur.status,
                toStatus: TranscriptionJobStatus.FAILED,
                message: `Reconciler dead-lettered abandoned job (${errCode})`,
              },
            });

            this.metrics.recordAbandonedJob();
            this.metrics.recordDeadLetter();
            deadLettered += 1;

            this.logger.log({
              level: 'warn',
              event: 'transcription.job.abandoned_dead_lettered',
              requestId,
              workspaceId,
              metadata: { jobId: cur.id, attemptCount: cur.attempt_count, errCode },
            });
            return;
          }

          // Recoverable abandoned job (including full Redis data-loss recovery from PostgreSQL!):
          // reset to QUEUED and emit a fresh outbox event for relay!
          const inputAssetId = job.inputs[0]?.mediaAssetId;
          if (!inputAssetId) return;

          await tx.transcriptionJob.update({
            where: { id: cur.id },
            data: {
              status: TranscriptionJobStatus.QUEUED,
              leaseOwner: null,
              leaseExpiresAt: null,
              errorCode: aiReachable ? 'LEASE_EXPIRED_RECOVERY' : 'AI_UNREACHABLE_RECOVERY',
              errorMessage: aiReachable
                ? 'Abandoned job recovered from PostgreSQL by reconciler and re-enqueued.'
                : 'AI/Redis temporarily unreachable; job re-enqueued for bounded outbox retry.',
            },
          });

          await tx.jobEvent.create({
            data: {
              workspaceId,
              transcriptionJobId: cur.id,
              fromStatus: cur.status,
              toStatus: TranscriptionJobStatus.QUEUED,
              message: `Recovered abandoned job after lease expiry (attempt ${cur.attempt_count}/${cur.max_attempts}, aiReachable=${aiReachable})`,
            },
          });

          const origOutbox = await tx.outboxEvent.findFirst({
            where: {
              aggregateId: cur.id,
              aggregateType: 'TRANSCRIPTION_JOB',
              eventType: 'transcription.job.requested',
            },
            orderBy: { createdAt: 'asc' },
            select: { payload: true },
          });
          const origPayload = (origOutbox?.payload ?? {}) as Record<string, unknown>;

          await this.outbox.enqueue(tx, {
            workspaceId,
            aggregateId: cur.id,
            aggregateType: 'TRANSCRIPTION_JOB',
            eventType: 'transcription.job.requested',
            payload: {
              jobId: cur.id,
              workspaceId,
              projectId: cur.project_id,
              mediaAssetId: inputAssetId,
              preprocessingJobId: cur.preprocessing_job_id,
              correlationId,
              instrument: (origPayload.instrument as string | undefined) ?? 'piano',
              providerId: (origPayload.providerId as string | null | undefined) ?? null,
              modelId: (origPayload.modelId as string | null | undefined) ?? null,
              modelVersion: (origPayload.modelVersion as string | null | undefined) ?? null,
              options: (origPayload.options ?? {}) as Record<string, never>,
              recoveredFromAbandonment: true,
            },
          });

          this.metrics.recordAbandonedJob();
          this.metrics.recordJobRecovery();
          recovered += 1;

          this.logger.log({
            level: aiReachable ? 'info' : 'warn',
            event: aiReachable
              ? 'transcription.job.abandoned_recovered'
              : 'transcription.job.reconcile_ai_unavailable_recovered',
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

  async syncJobStatusFromAiService(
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
        const exists = await tx.transcriptionJob.findFirst({
          where: { id: jobId, workspaceId: ctx.workspaceId },
          select: { id: true },
        });
        if (!exists) {
          throw new NotFoundException({
            errorCode: 'TRANSCRIPTION_JOB_NOT_FOUND',
            message: 'Transcription job not found in this workspace.',
          });
        }
      },
    );

    let aiStatus: AiJobStatusResponse;
    try {
      aiStatus = await this.aiClient.getJobStatus(jobId, {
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

    return this.reconcileAiStatus(workspaceId, jobId, aiStatus);
  }

  async reconcileAiStatus(
    workspaceId: string,
    jobId: string,
    aiStatus: AiJobStatusResponse,
    opts?: { fencingGeneration?: number },
  ) {
    return this.tenantContext.runForBackgroundJob(
      { workspaceId, jobId, workerName: 'transcription-reconciler' },
      async (tx) => {
        const locked = await tx.$queryRaw<LockedTranscriptionJobRow[]>`
          SELECT id, workspace_id, project_id, status, attempt_count, max_attempts, correlation_id, lease_owner, lease_expires_at
          FROM transcription_jobs
          WHERE id = ${jobId}::uuid AND workspace_id = ${workspaceId}::uuid
          FOR UPDATE
        `;
        const cur = locked[0];
        if (!cur) {
          throw new NotFoundException({
            errorCode: 'TRANSCRIPTION_JOB_NOT_FOUND',
            message: 'Transcription job not found.',
          });
        }

        const incomingGen = opts?.fencingGeneration ?? aiStatus.fencing_generation;
        const isStaleGeneration = incomingGen !== undefined && incomingGen < cur.attempt_count;

        // 1. Terminal-state immutability guard: prevents overwriting COMPLETED/FAILED/CANCELLED!
        if (TERMINAL_JOB_STATUSES.has(cur.status)) {
          if (isStaleGeneration) {
            this.logger.log({
              level: 'warn',
              event: 'transcription.job.stale_fencing_rejected',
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

        // 2. Monotonic fencing-generation guard: blocks stale split-brain commits even before newer attempt finishes!
        if (isStaleGeneration) {
          this.logger.log({
            level: 'warn',
            event: 'transcription.job.stale_fencing_rejected',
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
          const validatedResult = CanonicalTranscriptionResultSchema.parse(aiStatus.result);
          const canonicalResult = canonicalizeJson(validatedResult);
          const serialized = JSON.stringify(canonicalResult);
          const digest = createHash('sha256').update(serialized, 'utf8').digest('hex');
          const outputStorageKey = `workspaces/${workspaceId}/transcriptions/${jobId}/canonical-result.v1.json`;

          await tx.transcriptionOutput.createMany({
            data: [
              {
                workspaceId,
                transcriptionJobId: jobId,
                artifactType: 'CANONICAL_TRANSCRIPTION_RESULT_V1',
                storageBucket: 'internal-ai-result',
                storageKey: outputStorageKey,
                byteSize: BigInt(Buffer.byteLength(serialized, 'utf8')),
                sha256Hex: digest,
                resultJson: canonicalResult as unknown as Prisma.InputJsonValue,
              },
            ],
            skipDuplicates: true,
          });

          await tx.transcriptionJob.update({
            where: { id: jobId },
            data: {
              status: TranscriptionJobStatus.COMPLETED,
              progressPct: 100,
              attemptCount: nextGeneration,
              leaseOwner: null,
              leaseExpiresAt: null,
              errorCode: null,
              errorMessage: null,
              completedAt: new Date(),
            },
          });

          await tx.jobEvent.create({
            data: {
              workspaceId,
              transcriptionJobId: jobId,
              fromStatus: cur.status,
              toStatus: TranscriptionJobStatus.COMPLETED,
              message: `Completed via ${validatedResult.provider_id}/${validatedResult.model_id}@${validatedResult.model_version} (gen=${nextGeneration}, sha256=${digest.slice(0, 12)})`,
            },
          });

          return {
            jobId,
            status: TranscriptionJobStatus.COMPLETED,
            alreadyCommitted: false,
            staleFencingRejected: false,
            fencingGeneration: nextGeneration,
            result: validatedResult,
          };
        }

        if (
          aiStatus.status === 'FAILED' ||
          aiStatus.status === 'TIMED_OUT' ||
          aiStatus.status === 'CANCELLED'
        ) {
          const errCode = aiStatus.error?.error_code ?? aiStatus.status;
          const errMsg = aiStatus.error?.message ?? `AI execution ended with ${aiStatus.status}`;
          const isRetryable = aiStatus.error?.retryable ?? aiStatus.status !== 'FAILED';

          // If retryable and attempts remain, transition back to QUEUED & schedule recovery outbox
          if (isRetryable && nextGeneration < cur.max_attempts) {
            const inputRow = await tx.transcriptionInput.findFirst({
              where: { transcriptionJobId: jobId, workspaceId },
              select: { mediaAssetId: true },
            });

            await tx.transcriptionJob.update({
              where: { id: jobId },
              data: {
                status: TranscriptionJobStatus.QUEUED,
                attemptCount: nextGeneration,
                leaseOwner: null,
                leaseExpiresAt: null,
                errorCode: errCode.slice(0, 64),
                errorMessage: errMsg.slice(0, 1000),
              },
            });

            await tx.jobEvent.create({
              data: {
                workspaceId,
                transcriptionJobId: jobId,
                fromStatus: cur.status,
                toStatus: TranscriptionJobStatus.QUEUED,
                message: `Retryable AI failure (${errCode}); re-queuing (attempt ${nextGeneration}/${cur.max_attempts})`,
              },
            });

            if (inputRow) {
              const origOutbox = await tx.outboxEvent.findFirst({
                where: {
                  aggregateId: jobId,
                  aggregateType: 'TRANSCRIPTION_JOB',
                  eventType: 'transcription.job.requested',
                },
                orderBy: { createdAt: 'asc' },
                select: { payload: true },
              });
              const origPayload = (origOutbox?.payload ?? {}) as Record<string, unknown>;

              await this.outbox.enqueue(tx, {
                workspaceId,
                aggregateId: jobId,
                aggregateType: 'TRANSCRIPTION_JOB',
                eventType: 'transcription.job.requested',
                payload: {
                  jobId,
                  workspaceId,
                  projectId: cur.project_id,
                  mediaAssetId: inputRow.mediaAssetId,
                  preprocessingJobId: cur.preprocessing_job_id,
                  correlationId: cur.correlation_id ?? `corr_${jobId}`,
                  instrument: (origPayload.instrument as string | undefined) ?? 'piano',
                  providerId: (origPayload.providerId as string | null | undefined) ?? null,
                  modelId: (origPayload.modelId as string | null | undefined) ?? null,
                  modelVersion: (origPayload.modelVersion as string | null | undefined) ?? null,
                  options: (origPayload.options ?? {}) as Record<string, never>,
                  retryAfterFailure: true,
                },
              });
            }
            this.metrics.recordJobRecovery();

            return {
              jobId,
              status: TranscriptionJobStatus.QUEUED,
              alreadyCommitted: false,
              staleFencingRejected: false,
              requeued: true,
              error: aiStatus.error,
            };
          }

          await tx.transcriptionJob.update({
            where: { id: jobId },
            data: {
              status: TranscriptionJobStatus.FAILED,
              attemptCount: nextGeneration,
              errorCode: errCode.slice(0, 64),
              errorMessage: errMsg.slice(0, 1000),
              leaseOwner: null,
              leaseExpiresAt: null,
              completedAt: new Date(),
              deadLetteredAt: new Date(),
            },
          });

          await tx.jobEvent.create({
            data: {
              workspaceId,
              transcriptionJobId: jobId,
              fromStatus: cur.status,
              toStatus: TranscriptionJobStatus.FAILED,
              message: `AI execution failed terminally (${errCode}): ${errMsg.slice(0, 300)}`,
            },
          });
          this.metrics.recordDeadLetter();

          return {
            jobId,
            status: TranscriptionJobStatus.FAILED,
            alreadyCommitted: false,
            staleFencingRejected: false,
            error: aiStatus.error,
          };
        }

        // Still running in Python: refresh PostgreSQL heartbeat & fencing generation
        await tx.transcriptionJob.update({
          where: { id: jobId },
          data: {
            heartbeatAt: new Date(),
            attemptCount: nextGeneration,
          },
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

  async cancelTranscriptionJob(
    actorUserId: string,
    workspaceId: string,
    jobId: string,
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      TRANSCRIBE_WS_ROLES,
      async (tx, ctx) => {
        const locked = await tx.$queryRaw<LockedTranscriptionJobRow[]>`
          SELECT id, workspace_id, project_id, preprocessing_job_id, status, attempt_count, max_attempts, correlation_id, lease_owner, lease_expires_at
          FROM transcription_jobs
          WHERE id = ${jobId}::uuid AND workspace_id = ${ctx.workspaceId}::uuid
          FOR UPDATE
        `;
        const cur = locked[0];
        if (!cur) {
          throw new NotFoundException({
            errorCode: 'TRANSCRIPTION_JOB_NOT_FOUND',
            message: 'Transcription job not found.',
          });
        }
        if (TERMINAL_JOB_STATUSES.has(cur.status)) {
          throw new ConflictException({
            errorCode: 'JOB_ALREADY_TERMINAL',
            message: `Cannot cancel job already in terminal state ${cur.status}.`,
          });
        }

        await tx.transcriptionJob.update({
          where: { id: cur.id },
          data: {
            status: TranscriptionJobStatus.CANCELLED,
            leaseOwner: null,
            leaseExpiresAt: null,
            completedAt: new Date(),
          },
        });

        await tx.jobEvent.create({
          data: {
            workspaceId: ctx.workspaceId,
            transcriptionJobId: cur.id,
            fromStatus: cur.status,
            toStatus: TranscriptionJobStatus.CANCELLED,
            message: 'Cancelled by authorized workspace member',
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'TRANSCRIPTION_JOB_CANCELLED',
            resourceType: 'TRANSCRIPTION_JOB',
            resourceId: cur.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
          },
          tx,
        );

        return { jobId: cur.id, status: TranscriptionJobStatus.CANCELLED };
      },
    );
  }

  async getTranscriptionJob(actorUserId: string, workspaceId: string, jobId: string) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const job = await tx.transcriptionJob.findFirst({
          where: { id: jobId, workspaceId: ctx.workspaceId },
          include: {
            inputs: true,
            outputs: true,
            events: { orderBy: { createdAt: 'asc' } },
          },
        });
        if (!job) {
          throw new NotFoundException({
            errorCode: 'TRANSCRIPTION_JOB_NOT_FOUND',
            message: 'Transcription job not found in this workspace.',
          });
        }
        return {
          ...job,
          estimatedCredits: job.estimatedCredits.toString(),
          finalCredits: job.finalCredits?.toString() ?? null,
          outputs: job.outputs.map((o) => ({ ...o, byteSize: o.byteSize.toString() })),
        };
      },
    );
  }

  /**
   * Customer-facing workspace-scoped transcription observability metrics.
   * - Server-side verified OWNER or ADMIN membership in `workspaceId`.
   * - Strictly scoped to `ctx.workspaceId` under FORCE ROW LEVEL SECURITY.
   * - Never exposes cross-workspace counts or internal global orchestration counters.
   */
  async getObservabilityMetrics(actorUserId: string, workspaceId: string) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      [WorkspaceMemberRole.OWNER, WorkspaceMemberRole.ADMIN],
      async (tx, ctx) => {
        const [grouped, deadLettered, outboxStats] = await Promise.all([
          tx.transcriptionJob.groupBy({
            by: ['status'],
            where: { workspaceId: ctx.workspaceId },
            _count: { _all: true },
          }),
          tx.transcriptionJob.count({
            where: { workspaceId: ctx.workspaceId, deadLetteredAt: { not: null } },
          }),
          this.outbox.getMetrics(ctx.workspaceId),
        ]);

        const counts: Record<TranscriptionJobStatus, number> = {
          [TranscriptionJobStatus.PENDING]: 0,
          [TranscriptionJobStatus.QUEUED]: 0,
          [TranscriptionJobStatus.PREPROCESSING]: 0,
          [TranscriptionJobStatus.TRANSCRIBING]: 0,
          [TranscriptionJobStatus.POSTPROCESSING]: 0,
          [TranscriptionJobStatus.COMPLETED]: 0,
          [TranscriptionJobStatus.FAILED]: 0,
          [TranscriptionJobStatus.CANCELLED]: 0,
        };
        let total = 0;
        for (const row of grouped) {
          counts[row.status] = row._count._all;
          total += row._count._all;
        }

        return {
          workspaceId: ctx.workspaceId,
          jobs: {
            total,
            pending: counts[TranscriptionJobStatus.PENDING],
            queued: counts[TranscriptionJobStatus.QUEUED],
            preprocessing: counts[TranscriptionJobStatus.PREPROCESSING],
            transcribing: counts[TranscriptionJobStatus.TRANSCRIBING],
            postprocessing: counts[TranscriptionJobStatus.POSTPROCESSING],
            completed: counts[TranscriptionJobStatus.COMPLETED],
            failed: counts[TranscriptionJobStatus.FAILED],
            cancelled: counts[TranscriptionJobStatus.CANCELLED],
            deadLettered,
          },
          outbox: outboxStats,
        };
      },
    );
  }

  /**
   * Internal platform-wide operational metrics exclusively exposed through the
   * independent Admin API (`GET /api/v1/admin/transcription-metrics`) guarded by
   * Admin channel session, MFA, and `admin.audit.read` permission.
   */
  async getGlobalOperationalMetrics() {
    const outboxStats = await this.outbox.getMetrics();
    const orchStats = this.metrics.snapshot();
    return {
      outbox: outboxStats,
      orchestration: orchStats,
    };
  }

  private mapAiError(err: unknown): HttpException {
    if (err instanceof HttpException) {
      return err;
    }
    if (err instanceof AiIntegrationError) {
      return new HttpException(
        {
          errorCode: err.errorCode,
          message: err.message,
          retryable: err.retryable,
        },
        err.httpStatus,
      );
    }
    return new HttpException(
      {
        errorCode: 'AI_INTEGRATION_ERROR',
        message: 'Unexpected AI integration error.',
        retryable: true,
      },
      502,
    );
  }
}
