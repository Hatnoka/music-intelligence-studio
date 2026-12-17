import { z } from 'zod';

const queueConfigSchema = z.object({
  redisHost: z.string().min(1).default('127.0.0.1'),
  redisPort: z.coerce.number().int().min(1).max(65535).default(6379),
  redisPassword: z.string().optional(),
  redisDb: z.coerce.number().int().min(0).max(15).default(0),
  relayQueueName: z.string().min(1).default('mis-transcription-dispatch'),
  outboxPollIntervalMs: z.coerce.number().int().min(50).max(60000).default(500),
  outboxBatchSize: z.coerce.number().int().min(1).max(200).default(25),
  outboxLeaseSeconds: z.coerce.number().int().min(2).max(600).default(30),
  outboxMaxRetries: z.coerce.number().int().min(1).max(20).default(5),
  outboxBaseBackoffMs: z.coerce.number().int().min(50).max(60000).default(1000),
  outboxMaxBackoffMs: z.coerce.number().int().min(100).max(600000).default(60000),
  jobExecutionLeaseSeconds: z.coerce.number().int().min(2).max(1800).default(120),
  jobMaxAttempts: z.coerce.number().int().min(1).max(10).default(3),
  reconcileIntervalMs: z.coerce.number().int().min(500).max(300000).default(15000),
  autoStartRelay: z.boolean().default(false),
});

export type QueueConfig = z.infer<typeof queueConfigSchema>;

export const QUEUE_CONFIG_TOKEN = Symbol('QUEUE_CONFIG_TOKEN');

export function loadQueueConfig(env: NodeJS.ProcessEnv = process.env): QueueConfig {
  const isProd = env.NODE_ENV === 'production' || env.NODE_ENV === 'staging';
  if (isProd && !env.REDIS_PASSWORD) {
    throw new Error('Production/staging requires least-privilege REDIS_PASSWORD from secrets manager.');
  }

  return queueConfigSchema.parse({
    redisHost: env.REDIS_HOST ?? '127.0.0.1',
    redisPort: env.REDIS_PORT ?? 6379,
    redisPassword: env.REDIS_PASSWORD ?? (isProd ? undefined : 'CHANGE_ME_LOCAL_DEV_ONLY'),
    redisDb: env.REDIS_DB ?? 0,
    relayQueueName: env.OUTBOX_RELAY_QUEUE_NAME ?? 'mis-transcription-dispatch',
    outboxPollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS ?? 500,
    outboxBatchSize: env.OUTBOX_BATCH_SIZE ?? 25,
    outboxLeaseSeconds: env.OUTBOX_LEASE_SECONDS ?? 30,
    outboxMaxRetries: env.OUTBOX_MAX_RETRIES ?? 5,
    outboxBaseBackoffMs: env.OUTBOX_BASE_BACKOFF_MS ?? 1000,
    outboxMaxBackoffMs: env.OUTBOX_MAX_BACKOFF_MS ?? 60000,
    jobExecutionLeaseSeconds: env.JOB_EXECUTION_LEASE_SECONDS ?? 120,
    jobMaxAttempts: env.JOB_MAX_ATTEMPTS ?? 3,
    reconcileIntervalMs: env.JOB_RECONCILE_INTERVAL_MS ?? 15000,
    autoStartRelay: env.OUTBOX_RELAY_AUTO_START === 'true',
  });
}
