import { Injectable } from '@nestjs/common';
import { OutboxEvent, OutboxEventStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service.js';

export interface EnqueueOutboxEventInput {
  workspaceId?: string;
  aggregateId: string;
  aggregateType: string;
  eventType: string;
  payload: Prisma.InputJsonValue;
}

export interface ClaimOutboxBatchOptions {
  leaseOwner?: string;
  leaseSeconds?: number;
  aggregateType?: string;
  eventType?: string;
  eventTypes?: string[];
}

export interface OutboxBackoffOptions {
  maxRetries: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  forceDeadLetter?: boolean;
}

export interface OutboxMetricsSnapshot {
  backlogCount: number;
  processingCount: number;
  deadLetterCount: number;
  oldestUnpublishedEventAgeMs: number;
}

@Injectable()
export class OutboxService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Writes an outbox event strictly inside the caller's PostgreSQL ACID transaction.
   * If the business transaction rolls back, the outbox event is rolled back atomically.
   */
  async enqueue(
    tx: Prisma.TransactionClient,
    input: EnqueueOutboxEventInput,
  ): Promise<OutboxEvent> {
    return tx.outboxEvent.create({
      data: {
        workspaceId: input.workspaceId ?? null,
        aggregateId: input.aggregateId,
        aggregateType: input.aggregateType,
        eventType: input.eventType,
        payload: input.payload,
        status: OutboxEventStatus.UNPUBLISHED,
      },
    });
  }

  /**
   * Claims a batch of due UNPUBLISHED events — OR previously PROCESSING events whose
   * relay lease expired after a NestJS process crash — using FOR UPDATE SKIP LOCKED.
   * Preserves chronological ordering per aggregate/creation time.
   */
  async claimPendingBatch(
    batchSize = 25,
    options?: ClaimOutboxBatchOptions,
  ): Promise<OutboxEvent[]> {
    const leaseOwner = options?.leaseOwner ?? `relay-${process.pid}`;
    const leaseSeconds = options?.leaseSeconds ?? 30;
    const aggFilter = options?.aggregateType ?? null;
    const evtFilter = options?.eventType ?? null;
    const evtTypes = options?.eventTypes && options.eventTypes.length > 0 ? options.eventTypes : null;

    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.$queryRaw<OutboxEvent[]>`
        WITH next_events AS (
          SELECT id
          FROM outbox_events
          WHERE (
            (status = 'UNPUBLISHED' AND available_at <= NOW())
            OR (status = 'PROCESSING' AND lease_expires_at IS NOT NULL AND lease_expires_at <= NOW())
          )
          AND (${aggFilter}::varchar IS NULL OR aggregate_type = ${aggFilter}::varchar)
          AND (${evtFilter}::varchar IS NULL OR event_type = ${evtFilter}::varchar)
          AND (${evtTypes}::varchar[] IS NULL OR event_type = ANY(${evtTypes}::varchar[]))
          ORDER BY available_at ASC, created_at ASC
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE outbox_events oe
        SET
          status = 'PROCESSING',
          lease_owner = ${leaseOwner},
          lease_expires_at = NOW() + (${leaseSeconds} * INTERVAL '1 second'),
          updated_at = NOW()
        FROM next_events ne
        WHERE oe.id = ne.id
        RETURNING
          oe.id,
          oe.workspace_id AS "workspaceId",
          oe.aggregate_id AS "aggregateId",
          oe.aggregate_type AS "aggregateType",
          oe.event_type AS "eventType",
          oe.payload,
          oe.status,
          oe.retry_count AS "retryCount",
          oe.last_error AS "lastError",
          oe.lease_owner AS "leaseOwner",
          oe.lease_expires_at AS "leaseExpiresAt",
          oe.available_at AS "availableAt",
          oe.published_at AS "publishedAt",
          oe.created_at AS "createdAt",
          oe.updated_at AS "updatedAt"
      `;
      return claimed;
    });
  }

  async markPublished(eventId: string, tx?: Prisma.TransactionClient): Promise<OutboxEvent> {
    const db = tx ?? this.prisma;
    return db.outboxEvent.update({
      where: { id: eventId },
      data: {
        status: OutboxEventStatus.PUBLISHED,
        publishedAt: new Date(),
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: null,
      },
    });
  }

  async markRetryOrDeadLetter(
    eventId: string,
    errorMessage: string,
    maxRetries = 5,
    backoffSeconds = 30,
  ): Promise<OutboxEvent> {
    const current = await this.prisma.outboxEvent.findUniqueOrThrow({
      where: { id: eventId },
      select: { retryCount: true },
    });

    const nextRetryCount = current.retryCount + 1;
    const isDeadLetter = nextRetryCount >= maxRetries;

    return this.prisma.outboxEvent.update({
      where: { id: eventId },
      data: {
        retryCount: nextRetryCount,
        lastError: errorMessage.slice(0, 1000),
        leaseOwner: null,
        leaseExpiresAt: null,
        status: isDeadLetter ? OutboxEventStatus.DEAD_LETTER : OutboxEventStatus.UNPUBLISHED,
        availableAt: new Date(Date.now() + backoffSeconds * 1000),
      },
    });
  }

  /**
   * Schedules an outbox retry with bounded exponential backoff + ±25% jitter,
   * transitioning to DEAD_LETTER once maxRetries is exhausted or on non-retryable failures.
   */
  async markRetryWithExponentialBackoff(
    eventId: string,
    errorMessage: string,
    opts: OutboxBackoffOptions,
  ): Promise<{ event: OutboxEvent; deadLettered: boolean; delayMs: number }> {
    const current = await this.prisma.outboxEvent.findUniqueOrThrow({
      where: { id: eventId },
      select: { retryCount: true },
    });

    const nextRetryCount = current.retryCount + 1;
    const deadLettered = Boolean(opts.forceDeadLetter) || nextRetryCount >= opts.maxRetries;
    const rawExp = Math.min(opts.maxBackoffMs, opts.baseBackoffMs * Math.pow(2, current.retryCount));
    const jitterFactor = 0.75 + Math.random() * 0.5;
    const delayMs = deadLettered ? 0 : Math.max(50, Math.round(rawExp * jitterFactor));

    const event = await this.prisma.outboxEvent.update({
      where: { id: eventId },
      data: {
        retryCount: nextRetryCount,
        lastError: errorMessage.slice(0, 1000),
        leaseOwner: null,
        leaseExpiresAt: null,
        status: deadLettered ? OutboxEventStatus.DEAD_LETTER : OutboxEventStatus.UNPUBLISHED,
        availableAt: new Date(Date.now() + delayMs),
      },
    });

    return { event, deadLettered, delayMs };
  }

  async getMetrics(workspaceId?: string): Promise<OutboxMetricsSnapshot> {
    const scope = workspaceId ? { workspaceId } : {};
    const [backlogCount, processingCount, deadLetterCount, oldest] = await Promise.all([
      this.prisma.outboxEvent.count({
        where: { ...scope, status: OutboxEventStatus.UNPUBLISHED },
      }),
      this.prisma.outboxEvent.count({
        where: { ...scope, status: OutboxEventStatus.PROCESSING },
      }),
      this.prisma.outboxEvent.count({
        where: { ...scope, status: OutboxEventStatus.DEAD_LETTER },
      }),
      this.prisma.outboxEvent.findFirst({
        where: { ...scope, status: OutboxEventStatus.UNPUBLISHED },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
    ]);

    const oldestUnpublishedEventAgeMs = oldest
      ? Math.max(0, Date.now() - oldest.createdAt.getTime())
      : 0;

    return {
      backlogCount,
      processingCount,
      deadLetterCount,
      oldestUnpublishedEventAgeMs,
    };
  }
}
