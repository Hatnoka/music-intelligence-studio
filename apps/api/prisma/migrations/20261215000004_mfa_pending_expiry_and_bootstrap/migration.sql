-- =============================================================================
-- Migration 0004: MFA Pending Expiration & Admin MFA Bootstrap Challenge Purpose
-- Additive-only migration; preserves all Phase 02 & Phase 03 migrations intact.
-- =============================================================================

CREATE TYPE "MfaChallengePurpose" AS ENUM ('LOGIN_VERIFY', 'ADMIN_MFA_BOOTSTRAP');

ALTER TABLE "mfa_totp_factors"
  ADD COLUMN "pending_expires_at" TIMESTAMPTZ(6);

ALTER TABLE "mfa_challenges"
  ADD COLUMN "purpose" "MfaChallengePurpose" NOT NULL DEFAULT 'LOGIN_VERIFY';

CREATE INDEX "mfa_challenges_user_id_purpose_expires_at_idx"
  ON "mfa_challenges" ("user_id", "purpose", "expires_at");
