import { z } from 'zod';

const authConfigSchema = z.object({
  nodeEnv: z.enum(['development', 'test', 'production']).default('development'),
  apiPort: z.coerce.number().int().positive().default(4000),
  jwtAccessSecret: z.string().min(32),
  mfaEncryptionKeyHex: z.string().regex(/^[0-9a-fA-F]{64}$/, 'Must be 64 hex chars (32 bytes)'),
  ipHashSalt: z.string().min(16),
  corsAllowedOrigins: z.array(z.string().url()).min(1),
  cookieSecure: z.boolean(),
  cookieSameSite: z.enum(['lax', 'strict', 'none']).default('lax'),
  webAccessTokenTtlSec: z.coerce.number().int().min(60).max(1800).default(900),
  adminAccessTokenTtlSec: z.coerce.number().int().min(60).max(900).default(600),
  refreshTokenTtlDays: z.coerce.number().int().min(1).max(30).default(7),
  adminRefreshTokenTtlHours: z.coerce.number().int().min(1).max(24).default(8),
  emailVerifyTtlMinutes: z.coerce.number().int().min(5).max(1440).default(60),
  passwordResetTtlMinutes: z.coerce.number().int().min(5).max(120).default(30),
  mfaChallengeTtlMinutes: z.coerce.number().int().min(1).max(15).default(5),
  maxFailedLoginAttempts: z.coerce.number().int().min(3).max(20).default(5),
  lockoutDurationMinutes: z.coerce.number().int().min(1).max(120).default(15),
  totpIssuer: z.string().min(1).default('Music Intelligence Studio'),
});

export type AuthConfig = z.infer<typeof authConfigSchema>;

export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const nodeEnv = (env.NODE_ENV as 'development' | 'test' | 'production') || 'development';
  const isProd = nodeEnv === 'production';

  const jwtAccessSecret = env.JWT_ACCESS_SECRET;
  const mfaEncryptionKeyHex = env.MFA_ENCRYPTION_KEY;
  const ipHashSalt = env.IP_HASH_SALT;

  if (isProd && (!jwtAccessSecret || !mfaEncryptionKeyHex || !ipHashSalt)) {
    throw new Error(
      'Production requires JWT_ACCESS_SECRET, MFA_ENCRYPTION_KEY, and IP_HASH_SALT from environment/secrets manager.',
    );
  }

  const rawOrigins =
    env.CORS_ALLOWED_ORIGINS ??
    [env.WEB_APP_URL ?? 'http://localhost:3000', env.ADMIN_APP_URL ?? 'http://localhost:3001'].join(
      ',',
    );

  const corsAllowedOrigins = rawOrigins
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  return authConfigSchema.parse({
    nodeEnv,
    apiPort: env.API_PORT ?? 4000,
    // Non-production fallback is strictly ephemeral dev/test only; production throws above.
    jwtAccessSecret:
      jwtAccessSecret ?? 'dev-only-jwt-secret-must-be-replaced-via-env-32bytes',
    mfaEncryptionKeyHex:
      mfaEncryptionKeyHex ?? '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    ipHashSalt: ipHashSalt ?? 'dev-only-ip-hash-salt-replace',
    corsAllowedOrigins,
    cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : isProd,
    cookieSameSite: (env.COOKIE_SAME_SITE as 'lax' | 'strict' | 'none') ?? 'lax',
    webAccessTokenTtlSec: env.WEB_ACCESS_TOKEN_TTL_SEC ?? 900,
    adminAccessTokenTtlSec: env.ADMIN_ACCESS_TOKEN_TTL_SEC ?? 600,
    refreshTokenTtlDays: env.REFRESH_TOKEN_TTL_DAYS ?? 7,
    adminRefreshTokenTtlHours: env.ADMIN_REFRESH_TOKEN_TTL_HOURS ?? 8,
    emailVerifyTtlMinutes: env.EMAIL_VERIFY_TTL_MINUTES ?? 60,
    passwordResetTtlMinutes: env.PASSWORD_RESET_TTL_MINUTES ?? 30,
    mfaChallengeTtlMinutes: env.MFA_CHALLENGE_TTL_MINUTES ?? 5,
    maxFailedLoginAttempts: env.MAX_FAILED_LOGIN_ATTEMPTS ?? 5,
    lockoutDurationMinutes: env.LOCKOUT_DURATION_MINUTES ?? 15,
    totpIssuer: env.TOTP_ISSUER ?? 'Music Intelligence Studio',
  });
}
