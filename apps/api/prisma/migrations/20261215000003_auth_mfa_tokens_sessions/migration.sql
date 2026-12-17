-- =============================================================================
-- Migration 0003: Authentication Tokens, MFA (TOTP + Recovery Codes),
-- Session Rotation Tracking, Login Throttling Fields, and RBAC Baseline Seed
-- =============================================================================

-- 1. Additive Enum Updates (non-breaking)
ALTER TYPE "WorkspaceMemberRole" ADD VALUE IF NOT EXISTS 'MEMBER';

CREATE TYPE "AuthChannel" AS ENUM ('WEB', 'ADMIN');

-- 2. User Security & Login Throttling Columns
ALTER TABLE "users"
  ADD COLUMN "failed_login_attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "locked_until" TIMESTAMPTZ(6),
  ADD COLUMN "last_login_at" TIMESTAMPTZ(6),
  ADD COLUMN "password_changed_at" TIMESTAMPTZ(6);

ALTER TABLE "users"
  ADD CONSTRAINT "chk_users_failed_login_nonneg" CHECK ("failed_login_attempts" >= 0);

-- 3. Session Rotation & Channel Tracking Columns
ALTER TABLE "sessions"
  ADD COLUMN "auth_channel" "AuthChannel" NOT NULL DEFAULT 'WEB',
  ADD COLUMN "replaced_by_session_id" UUID,
  ADD COLUMN "device_label" VARCHAR(120),
  ADD COLUMN "last_used_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX "sessions_user_id_auth_channel_revoked_at_idx"
  ON "sessions" ("user_id", "auth_channel", "revoked_at");

-- 4. Email Verification Tokens (SHA-256 hashed only, never plaintext)
CREATE TABLE "email_verification_tokens" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "token_hash" CHAR(64) NOT NULL,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "consumed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "email_verification_tokens_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "email_verification_tokens_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "email_verification_tokens_token_hash_key" ON "email_verification_tokens"("token_hash");
CREATE INDEX "email_verification_tokens_user_id_expires_at_idx" ON "email_verification_tokens"("user_id", "expires_at");

-- 5. Password Reset Tokens (one-time, SHA-256 hashed only)
CREATE TABLE "password_reset_tokens" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "token_hash" CHAR(64) NOT NULL,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "consumed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "password_reset_tokens_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "password_reset_tokens_token_hash_key" ON "password_reset_tokens"("token_hash");
CREATE INDEX "password_reset_tokens_user_id_expires_at_idx" ON "password_reset_tokens"("user_id", "expires_at");

-- 6. TOTP MFA Factors (AES-256-GCM encrypted secret + last_used_time_step anti-replay)
CREATE TABLE "mfa_totp_factors" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "secret_ciphertext" TEXT NOT NULL,
  "verified_at" TIMESTAMPTZ(6),
  "last_used_time_step" BIGINT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mfa_totp_factors_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "mfa_totp_factors_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "mfa_totp_factors_user_id_key" ON "mfa_totp_factors"("user_id");

-- 7. MFA Recovery Codes (SHA-256 hashed only, single-use)
CREATE TABLE "mfa_recovery_codes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "code_hash" CHAR(64) NOT NULL,
  "used_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mfa_recovery_codes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "mfa_recovery_codes_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "mfa_recovery_codes_code_hash_key" ON "mfa_recovery_codes"("code_hash");
CREATE INDEX "mfa_recovery_codes_user_id_used_at_idx" ON "mfa_recovery_codes"("user_id", "used_at");

-- 8. Short-Lived MFA Login Challenges (hashed only)
CREATE TABLE "mfa_challenges" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "auth_channel" "AuthChannel" NOT NULL DEFAULT 'WEB',
  "token_hash" CHAR(64) NOT NULL,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "consumed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mfa_challenges_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "mfa_challenges_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "mfa_challenges_token_hash_key" ON "mfa_challenges"("token_hash");
CREATE INDEX "mfa_challenges_user_id_expires_at_idx" ON "mfa_challenges"("user_id", "expires_at");

-- 9. Least-Privilege Grants for mis_app on New Tables
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mis_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      email_verification_tokens,
      password_reset_tokens,
      mfa_totp_factors,
      mfa_recovery_codes,
      mfa_challenges
    TO mis_app;
  END IF;
END
$$;

-- 10. Baseline Platform RBAC Roles & Granular Admin Permissions (Idempotent Seed)
INSERT INTO "roles" ("code", "name", "description", "is_system") VALUES
  ('SUPER_ADMIN', 'Super Administrator', 'Full platform governance with mandatory MFA', true),
  ('SUPPORT_ADMIN', 'Support Administrator', 'User support, session revocation, and account recovery', true),
  ('SECURITY_AUDITOR', 'Security Auditor', 'Read-only access to security audit logs', true)
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "permissions" ("code", "resource", "action", "description") VALUES
  ('admin.users.read', 'admin.users', 'read', 'View user security status'),
  ('admin.users.lock', 'admin.users', 'lock', 'Lock or unlock user accounts'),
  ('admin.sessions.revoke', 'admin.sessions', 'revoke', 'Revoke active user sessions'),
  ('admin.audit.read', 'admin.audit', 'read', 'Read security audit logs')
ON CONFLICT ("code") DO NOTHING;

-- Map least-privilege permissions to each admin role (no blanket access by default)
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r.id, p.id
FROM "roles" r
JOIN "permissions" p ON (
  (r.code = 'SUPER_ADMIN' AND p.code IN ('admin.users.read', 'admin.users.lock', 'admin.sessions.revoke', 'admin.audit.read'))
  OR (r.code = 'SUPPORT_ADMIN' AND p.code IN ('admin.users.read', 'admin.sessions.revoke'))
  OR (r.code = 'SECURITY_AUDITOR' AND p.code IN ('admin.audit.read'))
)
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
