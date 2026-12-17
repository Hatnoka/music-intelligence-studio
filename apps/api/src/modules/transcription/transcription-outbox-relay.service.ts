import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { WorkspaceStatus } from '@prisma/client';
import { type Job, Queue, Worker } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { QUEUE_CONFIG_TOKEN, type QueueConfig } from '../../common/config/queue.config.js';
import { RedactedSecurityLogger } from '../../common/logging/redacted-logger.js';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { OutboxService } from '../../infrastructure/outbox/outbox.service.js';
import type { InstrumentType } from '../ai-integration/ai-contract.schemas.js';
import { AiIntegrationError } from '../ai-integration/ai-transcription-client.port.js';
import { AudioPreprocessingService } from '../audio-preprocessing/audio-preprocessing.service.js';
import { TranscriptionMetricsService } from './transcription-metrics.service.js';
import { TranscriptionService } from './transcription.service.js';

export interface TranscriptionOutboxJobPayload {
  eventType?: 'transcription.job.requested' | 'audio.preprocessing.requested';
  outboxEventId: string;
  workspaceId: string;
  jobId: string;
  correlationId: string;
  instrument?: InstrumentType;
  providerId?: string | null;
  modelId?: string | null;
  modelVersion?: string | null;
  profileId?: string;
  profileVersion?: string | null;
  maxFileSizeBytes?: number | null;
  maxDurationSec?: number | null;
  maxSegmentDurationSec?: number | null;
  options?: Record<string, unknown>;
}

/**
 * Continuously running NestJS Outbox Relay + BullMQ Dispatch Worker.
 *
 * Delivery Semantics: **At-least-once delivery with idempotent consumers.**
 * - Polls `outbox_events` with `SELECT ... FOR UPDATE SKIP LOCKED` (recovering expired PROCESSING leases).
 * - Enqueues into BullMQ (`Queue`) using deterministic `jobId = outboxEvent.id` to deduplicate bursts.
 * - BullMQ `Worker` dispatches to Python AI Service (`202 Accepted`).
 * - Marks `outbox_events = PUBLISHED` ONLY AFTER successful dispatch acknowledgement from Python.
 * - Applies exponential backoff with ±25% jitter and dead-letters after max retries.
 */
@Injectable()
export class TranscriptionOutboxRelayService implements OnModuleInit, OnModuleDestroy {
  private readonly relayInstanceId = `nest-outbox-relay-${process.pid}-${randomUUID().slice(0, 6)}`;
  private queue: Queue<TranscriptionOutboxJobPayload> | null = null;
  private worker: Worker<TranscriptionOutboxJobPayload> | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private polling = false;
  private reconciling = false;
  private reconcileCursorWorkspaceId: string | null = null;
  private running = false;

  constructor(
    @Inject(QUEUE_CONFIG_TOKEN) private readonly config: QueueConfig,
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly transcriptionService: TranscriptionService,
    private readonly audioPreprocessingService: AudioPreprocessingService,
    private readonly metrics: TranscriptionMetricsService,
    private readonly logger: RedactedSecurityLogger,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.config.autoStartRelay) {
      await this.start();
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  private buildRedisConnection() {
    return {
      host: this.config.redisHost,
      port: this.config.redisPort,
      ...(this.config.redisPassword ? { password: this.config.redisPassword } : {}),
      db: this.config.redisDb,
      maxRetriesPerRequest: null,
    };
  }

  async start(options?: {
    queueName?: string;
    pollIntervalMs?: number;
    reconcileIntervalMs?: number;
  }): Promise<void> {
    if (this.running) return;
    const queueName = options?.queueName ?? this.config.relayQueueName;
    const connection = this.buildRedisConnection();

    this.queue = new Queue<TranscriptionOutboxJobPayload>(queueName, {
      connection,
      defaultJobOptions: {
        removeOnComplete: 500,
        removeOnFail: 500,
        attempts: 1, // Retry scheduling & backoff+jitter are durably governed by PostgreSQL outbox_events
      },
    });

    this.worker = new Worker<TranscriptionOutboxJobPayload>(
      queueName,
      async (bullJob: Job<TranscriptionOutboxJobPayload>) => {
        await this.processDispatchPayload(bullJob.data);
      },
      {
        connection,
        concurrency: 4,
      },
    );

    await this.worker.waitUntilReady();
    this.running = true;

    const intervalMs = options?.pollIntervalMs ?? this.config.outboxPollIntervalMs;
    const reconcileMs = options?.reconcileIntervalMs ?? this.config.reconcileIntervalMs;
    this.pollTimer = setInterval(() => {
      void this.pollAndEnqueueOnce();
    }, intervalMs);
    this.reconcileTimer = setInterval(() => {
      void this.reconcileActiveWorkspacesOnce();
    }, reconcileMs);

    this.logger.log({
      level: 'info',
      event: 'outbox_relay.started',
      requestId: this.relayInstanceId,
      metadata: { queueName, intervalMs, reconcileMs },
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.worker) {
      await this.worker.close();
      this.worker = null;
    }
    if (this.queue) {
      await this.queue.close();
      this.queue = null;
    }
  }

  /**
   * Periodic bounded reconciliation sweep over active workspaces (respects PostgreSQL RLS!).
   * Uses a round-robin workspace cursor and bounded batch limits per sweep;
   * concurrent reconcilers are serialized safely inside `reconcileAbandonedJobsForWorkspace`
   * via `FOR UPDATE SKIP LOCKED` + in-lock lease expiration re-check.
   */
  async reconcileActiveWorkspacesOnce(
    workspaceBatchLimit = 25,
    jobsPerWorkspaceLimit = 25,
  ): Promise<{
    workspacesScanned: number;
    extendedHealthy: number;
    recovered: number;
    completed: number;
    deadLettered: number;
    unavailableDeferred: number;
  }> {
    if (this.reconciling) {
      return {
        workspacesScanned: 0,
        extendedHealthy: 0,
        recovered: 0,
        completed: 0,
        deadLettered: 0,
        unavailableDeferred: 0,
      };
    }
    this.reconciling = true;
    const boundedWsLimit = Math.min(Math.max(workspaceBatchLimit, 1), 100);
    let workspacesScanned = 0;
    let extendedHealthy = 0;
    let recovered = 0;
    let completed = 0;
    let deadLettered = 0;
    let unavailableDeferred = 0;

    try {
      const workspaces = await this.prisma.workspace.findMany({
        where: { status: WorkspaceStatus.ACTIVE, deletedAt: null },
        orderBy: { id: 'asc' },
        take: boundedWsLimit,
        ...(this.reconcileCursorWorkspaceId
          ? { cursor: { id: this.reconcileCursorWorkspaceId }, skip: 1 }
          : {}),
        select: { id: true },
      });

      if (workspaces.length < boundedWsLimit) {
        this.reconcileCursorWorkspaceId = null;
      } else {
        this.reconcileCursorWorkspaceId = workspaces[workspaces.length - 1]?.id ?? null;
      }

      for (const ws of workspaces) {
        workspacesScanned += 1;
        try {
          const summary = await this.transcriptionService.reconcileAbandonedJobsForWorkspace(
            ws.id,
            {
              workerId: this.relayInstanceId,
              batchLimit: jobsPerWorkspaceLimit,
            },
          );
          extendedHealthy += summary.extendedHealthy;
          recovered += summary.recovered;
          completed += summary.completed;
          deadLettered += summary.deadLettered;
          unavailableDeferred += summary.unavailableDeferred;

          const prepSummary =
            await this.audioPreprocessingService.reconcileAbandonedPreprocessingJobsForWorkspace(
              ws.id,
              {
                workerId: this.relayInstanceId,
                batchLimit: jobsPerWorkspaceLimit,
              },
            );
          extendedHealthy += prepSummary.extendedHealthy;
          recovered += prepSummary.recovered;
          completed += prepSummary.completed;
          deadLettered += prepSummary.deadLettered;
          unavailableDeferred += prepSummary.unavailableDeferred;
        } catch (wsErr) {
          this.logger.log({
            level: 'warn',
            event: 'outbox_relay.reconcile_workspace_error',
            requestId: this.relayInstanceId,
            workspaceId: ws.id,
            metadata: { error: wsErr instanceof Error ? wsErr.message : 'unknown' },
          });
        }
      }

      return {
        workspacesScanned,
        extendedHealthy,
        recovered,
        completed,
        deadLettered,
        unavailableDeferred,
      };
    } catch (err) {
      this.logger.log({
        level: 'error',
        event: 'outbox_relay.reconcile_sweep_error',
        requestId: this.relayInstanceId,
        metadata: { error: err instanceof Error ? err.message : 'unknown' },
      });
      return {
        workspacesScanned,
        extendedHealthy,
        recovered,
        completed,
        deadLettered,
        unavailableDeferred,
      };
    } finally {
      this.reconciling = false;
    }
  }

  /**
   * Claims due UNPUBLISHED (or lease-expired PROCESSING) outbox events and enqueues into BullMQ.
   * Never marks outbox rows PUBLISHED here — acknowledgement happens only after Python accepts!
   */
  async pollAndEnqueueOnce(): Promise<number> {
    if (this.polling || !this.queue) return 0;
    this.polling = true;
    try {
      const claimed = await this.outbox.claimPendingBatch(this.config.outboxBatchSize, {
        leaseOwner: this.relayInstanceId,
        leaseSeconds: this.config.outboxLeaseSeconds,
        eventTypes: ['transcription.job.requested', 'audio.preprocessing.requested'],
      });

      for (const evt of claimed) {
        const raw = evt.payload as Record<string, unknown>;
        const eventType =
          evt.eventType === 'audio.preprocessing.requested'
            ? ('audio.preprocessing.requested' as const)
            : ('transcription.job.requested' as const);
        const payload: TranscriptionOutboxJobPayload = {
          eventType,
          outboxEventId: evt.id,
          workspaceId: String(raw.workspaceId ?? evt.workspaceId ?? ''),
          jobId: String(raw.jobId ?? evt.aggregateId),
          correlationId: String(raw.correlationId ?? `corr_${evt.aggregateId}`),
          instrument: (raw.instrument as InstrumentType | undefined) ?? 'piano',
          providerId: (raw.providerId as string | null | undefined) ?? null,
          modelId: (raw.modelId as string | null | undefined) ?? null,
          modelVersion: (raw.modelVersion as string | null | undefined) ?? null,
          profileId: (raw.profileId as string | undefined) ?? undefined,
          profileVersion: (raw.profileVersion as string | null | undefined) ?? null,
          maxFileSizeBytes: (raw.maxFileSizeBytes as number | null | undefined) ?? null,
          maxDurationSec: (raw.maxDurationSec as number | null | undefined) ?? null,
          maxSegmentDurationSec: (raw.maxSegmentDurationSec as number | null | undefined) ?? null,
          options: (raw.options as Record<string, unknown> | undefined) ?? {},
        };

        // Deterministic jobId per outbox attempt prevents duplicate BullMQ entries while allowing lease recovery
        const bullJobId = `outbox_${evt.id}_r${evt.retryCount}`;
        await this.queue.add(eventType, payload, { jobId: bullJobId });
      }

      return claimed.length;
    } catch (err) {
      this.logger.log({
        level: 'error',
        event: 'outbox_relay.poll_error',
        requestId: this.relayInstanceId,
        metadata: { error: err instanceof Error ? err.message : 'unknown' },
      });
      return 0;
    } finally {
      this.polling = false;
    }
  }

  /**
   * Processes a single BullMQ dispatch job: calls Python AI Service (`202 Accepted`),
   * leaving `outbox_events` PUBLISHED only after acknowledgement, or scheduling
   * PostgreSQL exponential backoff with jitter / DEAD_LETTER on failure.
   */
  async processDispatchPayload(data: TranscriptionOutboxJobPayload): Promise<void> {
    try {
      if (data.eventType === 'audio.preprocessing.requested') {
        await this.audioPreprocessingService.dispatchPreprocessingJob(
          data.workspaceId,
          data.jobId,
          {
            correlationId: data.correlationId,
            requestId: `relay_${data.outboxEventId.slice(0, 8)}`,
            outboxEventId: data.outboxEventId,
            leaseOwner: this.relayInstanceId,
            profileId: data.profileId,
            profileVersion: data.profileVersion,
            maxFileSizeBytes: data.maxFileSizeBytes,
            maxDurationSec: data.maxDurationSec,
            maxSegmentDurationSec: data.maxSegmentDurationSec,
            options: data.options,
          },
        );
      } else {
        await this.transcriptionService.dispatchJobToAiService(data.workspaceId, data.jobId, {
          correlationId: data.correlationId,
          requestId: `relay_${data.outboxEventId.slice(0, 8)}`,
          outboxEventId: data.outboxEventId,
          leaseOwner: this.relayInstanceId,
          instrument: data.instrument,
          providerId: data.providerId,
          modelId: data.modelId,
          modelVersion: data.modelVersion,
          options: data.options,
        });
      }
    } catch (err) {
      const retryable = this.isRetryableError(err);
      const errMsg = err instanceof Error ? err.message : 'Unknown dispatch failure';

      const retryRes = await this.outbox.markRetryWithExponentialBackoff(
        data.outboxEventId,
        errMsg,
        {
          maxRetries: this.config.outboxMaxRetries,
          baseBackoffMs: this.config.outboxBaseBackoffMs,
          maxBackoffMs: this.config.outboxMaxBackoffMs,
          forceDeadLetter: !retryable,
        },
      );

      if (retryRes.deadLettered) {
        this.metrics.recordDeadLetter();
        this.logger.log({
          level: 'warn',
          event: 'outbox_relay.event_dead_lettered',
          requestId: data.correlationId,
          workspaceId: data.workspaceId,
          metadata: {
            outboxEventId: data.outboxEventId,
            jobId: data.jobId,
            retryCount: retryRes.event.retryCount,
          },
        });
      } else {
        this.logger.log({
          level: 'info',
          event: 'outbox_relay.retry_scheduled',
          requestId: data.correlationId,
          workspaceId: data.workspaceId,
          metadata: {
            outboxEventId: data.outboxEventId,
            jobId: data.jobId,
            retryCount: retryRes.event.retryCount,
            delayMs: retryRes.delayMs,
          },
        });
      }
    }
  }

  private isRetryableError(err: unknown): boolean {
    if (err instanceof AiIntegrationError) {
      return err.retryable;
    }
    if (typeof err === 'object' && err !== null && 'getResponse' in err) {
      const resp = (err as { getResponse: () => unknown }).getResponse();
      if (typeof resp === 'object' && resp !== null && 'retryable' in resp) {
        return Boolean((resp as { retryable: unknown }).retryable);
      }
    }
    return true;
  }
}
