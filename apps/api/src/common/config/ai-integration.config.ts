import { z } from 'zod';

const aiIntegrationConfigSchema = z.object({
  aiServiceBaseUrl: z.string().url(),
  internalAuthSecret: z.string().min(16),
  callerServiceId: z.string().min(1).default('mis-api'),
  dispatchTimeoutMs: z.coerce.number().int().min(500).max(30000).default(5000),
  pollTimeoutMs: z.coerce.number().int().min(500).max(30000).default(5000),
  defaultInferenceTimeoutSec: z.coerce.number().positive().max(1800).default(120),
  maxDispatchRetries: z.coerce.number().int().min(1).max(10).default(3),
});

export type AiIntegrationConfig = z.infer<typeof aiIntegrationConfigSchema>;

export function loadAiIntegrationConfig(env: NodeJS.ProcessEnv = process.env): AiIntegrationConfig {
  const isProd = env.NODE_ENV === 'production' || env.NODE_ENV === 'staging';
  const secret = env.AI_INTERNAL_AUTH_SECRET;
  const baseUrl = env.AI_SERVICE_BASE_URL;

  if (isProd) {
    if (!secret || secret.length < 32) {
      throw new Error(
        'Production/staging requires AI_INTERNAL_AUTH_SECRET (>= 32 chars) from secrets manager.',
      );
    }
    if (!baseUrl) {
      throw new Error('Production/staging requires AI_SERVICE_BASE_URL.');
    }
  }

  return aiIntegrationConfigSchema.parse({
    aiServiceBaseUrl: baseUrl ?? 'http://127.0.0.1:8000',
    internalAuthSecret: secret ?? 'local-dev-ephemeral-hmac-secret-32chars',
    callerServiceId: env.AI_CALLER_SERVICE_ID ?? 'mis-api',
    dispatchTimeoutMs: env.AI_DISPATCH_TIMEOUT_MS ?? 5000,
    pollTimeoutMs: env.AI_POLL_TIMEOUT_MS ?? 5000,
    defaultInferenceTimeoutSec: env.AI_DEFAULT_INFERENCE_TIMEOUT_SEC ?? 120,
    maxDispatchRetries: env.AI_MAX_DISPATCH_RETRIES ?? 3,
  });
}
