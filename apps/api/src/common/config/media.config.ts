import { z } from 'zod';

export const ALLOWED_AUDIO_FORMATS = ['wav', 'mp3', 'flac', 'm4a', 'aac', 'ogg'] as const;
export type AllowedAudioFormat = (typeof ALLOWED_AUDIO_FORMATS)[number];

const mediaConfigSchema = z.object({
  s3Endpoint: z.string().url().optional(),
  s3Region: z.string().min(1).default('us-east-1'),
  s3BucketMedia: z.string().min(3).default('mis-media-private-dev'),
  s3AccessKeyId: z.string().min(1),
  s3SecretAccessKey: z.string().min(1),
  s3ForcePathStyle: z.boolean().default(true),
  maxFileSizeBytes: z.coerce.number().int().positive().default(200 * 1024 * 1024), // 200 MiB
  multipartThresholdBytes: z.coerce.number().int().positive().default(25 * 1024 * 1024), // 25 MiB
  multipartPartSizeBytes: z.coerce.number().int().positive().default(10 * 1024 * 1024), // 10 MiB
  maxAudioDurationMs: z.coerce.number().int().positive().default(30 * 60 * 1000), // 30 minutes
  maxChannels: z.coerce.number().int().min(1).max(16).default(8),
  maxConcurrentUploadsPerWorkspace: z.coerce.number().int().min(1).max(50).default(5),
  defaultWorkspaceQuotaBytes: z.coerce.bigint().default(5n * 1024n * 1024n * 1024n), // 5 GiB
  uploadSessionTtlSeconds: z.coerce.number().int().min(60).max(3600).default(900),
  downloadUrlTtlSeconds: z.coerce.number().int().min(30).max(900).default(300),
  previewUrlTtlSeconds: z.coerce.number().int().min(30).max(300).default(120),
  ffprobeTimeoutMs: z.coerce.number().int().min(1000).max(60000).default(15000),
  softDeleteRetentionDays: z.coerce.number().int().min(1).max(365).default(30),
  reconcileBatchLimit: z.coerce.number().int().min(1).max(1000).default(200),
  reconcileTimeoutMs: z.coerce.number().int().min(1000).max(120000).default(30000),
  reconcileRateLimitMax: z.coerce.number().int().min(1).max(100).default(3),
  reconcileRateLimitWindowMs: z.coerce.number().int().min(1000).default(60 * 60 * 1000),
  workerMode: z.enum(['inline', 'external']).default('inline'),
  workerLeaseSeconds: z.coerce.number().int().min(10).max(600).default(60),
  workerMaxAttempts: z.coerce.number().int().min(1).max(10).default(3),
  workerBaseBackoffMs: z.coerce.number().int().min(100).max(60000).default(2000),
});

export type MediaConfig = z.infer<typeof mediaConfigSchema>;

export function loadMediaConfig(env: NodeJS.ProcessEnv = process.env): MediaConfig {
  const isProd = env.NODE_ENV === 'production';
  const accessKeyId = env.S3_ACCESS_KEY_ID;
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY;

  if (isProd && (!accessKeyId || !secretAccessKey)) {
    throw new Error(
      'Production requires S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY from secrets manager.',
    );
  }

  return mediaConfigSchema.parse({
    s3Endpoint: env.S3_ENDPOINT ?? (isProd ? undefined : 'http://localhost:9000'),
    s3Region: env.S3_REGION ?? 'us-east-1',
    s3BucketMedia: env.S3_BUCKET_MEDIA ?? 'mis-media-private-dev',
    s3AccessKeyId: accessKeyId ?? 'CHANGE_ME_LOCAL_DEV_ONLY',
    s3SecretAccessKey: secretAccessKey ?? 'CHANGE_ME_LOCAL_DEV_ONLY',
    s3ForcePathStyle: env.S3_FORCE_PATH_STYLE ? env.S3_FORCE_PATH_STYLE === 'true' : !isProd,
    maxFileSizeBytes: env.MEDIA_MAX_FILE_SIZE_BYTES ?? 200 * 1024 * 1024,
    multipartThresholdBytes: env.MEDIA_MULTIPART_THRESHOLD_BYTES ?? 25 * 1024 * 1024,
    multipartPartSizeBytes: env.MEDIA_MULTIPART_PART_SIZE_BYTES ?? 10 * 1024 * 1024,
    maxAudioDurationMs: env.MEDIA_MAX_AUDIO_DURATION_MS ?? 30 * 60 * 1000,
    maxChannels: env.MEDIA_MAX_CHANNELS ?? 8,
    maxConcurrentUploadsPerWorkspace: env.MEDIA_MAX_CONCURRENT_UPLOADS ?? 5,
    defaultWorkspaceQuotaBytes: env.MEDIA_DEFAULT_WORKSPACE_QUOTA_BYTES ?? 5n * 1024n * 1024n * 1024n,
    uploadSessionTtlSeconds: env.MEDIA_UPLOAD_TTL_SECONDS ?? 900,
    downloadUrlTtlSeconds: env.MEDIA_DOWNLOAD_TTL_SECONDS ?? 300,
    previewUrlTtlSeconds: env.MEDIA_PREVIEW_URL_TTL_SECONDS ?? 120,
    ffprobeTimeoutMs: env.MEDIA_FFPROBE_TIMEOUT_MS ?? 15000,
    softDeleteRetentionDays: env.MEDIA_SOFT_DELETE_RETENTION_DAYS ?? 30,
    reconcileBatchLimit: env.MEDIA_RECONCILE_BATCH_LIMIT ?? 200,
    reconcileTimeoutMs: env.MEDIA_RECONCILE_TIMEOUT_MS ?? 30000,
    reconcileRateLimitMax: env.MEDIA_RECONCILE_RATE_LIMIT_MAX ?? 3,
    reconcileRateLimitWindowMs: env.MEDIA_RECONCILE_RATE_LIMIT_WINDOW_MS ?? 60 * 60 * 1000,
    workerMode: env.MEDIA_WORKER_MODE ?? 'inline',
    workerLeaseSeconds: env.MEDIA_WORKER_LEASE_SECONDS ?? 60,
    workerMaxAttempts: env.MEDIA_WORKER_MAX_ATTEMPTS ?? 3,
    workerBaseBackoffMs: env.MEDIA_WORKER_BASE_BACKOFF_MS ?? 2000,
  });
}
