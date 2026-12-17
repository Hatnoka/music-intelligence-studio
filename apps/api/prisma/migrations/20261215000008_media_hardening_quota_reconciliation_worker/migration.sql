-- =============================================================================
-- Migration 0008: Media Storage Hardening — Physical/Retained Quota Accounting,
-- Permanent Delete Retry State, Bounded Reconciliation Jobs, & Worker Lease Jobs
-- Additive-only migration; preserves Migrations 0001-0007 intact.
-- =============================================================================

-- 1. Add PURGED terminal state to MediaAssetStatus
ALTER TYPE "MediaAssetStatus" ADD VALUE IF NOT EXISTS 'PURGED';

-- 2. New Job Status Enums
CREATE TYPE "MediaReconciliationJobStatus" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED');
CREATE TYPE "MediaVerificationJobStatus" AS ENUM ('QUEUED', 'PROCESSING', 'COMPLETED', 'RETRY_SCHEDULED', 'DEAD_LETTER');

-- 3. Physical vs. Retained Quota Accounting on workspace_storage_quotas
ALTER TABLE "workspace_storage_quotas"
  ADD COLUMN "retained_bytes" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "retained_asset_count" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "workspace_storage_quotas"
  DROP CONSTRAINT IF EXISTS "chk_ws_quota_not_exceeded";

ALTER TABLE "workspace_storage_quotas"
  ADD CONSTRAINT "chk_ws_quota_retained_nonneg"
    CHECK ("retained_bytes" >= 0 AND "retained_asset_count" >= 0),
  ADD CONSTRAINT "chk_ws_quota_not_exceeded"
    CHECK ("used_bytes" + "retained_bytes" + "reserved_bytes" <= "quota_limit_bytes");

-- 4. Permanent Delete Tracking on media_assets
ALTER TABLE "media_assets"
  ADD COLUMN "purged_at" TIMESTAMPTZ(6),
  ADD COLUMN "delete_attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "last_delete_error" TEXT;

ALTER TABLE "media_assets"
  ADD CONSTRAINT "chk_media_assets_delete_attempts_nonneg"
    CHECK ("delete_attempts" >= 0);

-- 5. Bounded, Resumable, Concurrency-Protected Reconciliation Jobs (RLS-Enforced)
CREATE TABLE "media_reconciliation_jobs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "workspace_id" UUID NOT NULL,
  "requested_by_user_id" UUID,
  "idempotency_key" VARCHAR(160),
  "status" "MediaReconciliationJobStatus" NOT NULL DEFAULT 'QUEUED',
  "batch_limit" INTEGER NOT NULL DEFAULT 200,
  "continuation_token" TEXT,
  "scanned_objects_count" INTEGER NOT NULL DEFAULT 0,
  "expired_sessions_cleaned" INTEGER NOT NULL DEFAULT 0,
  "missing_objects_count" INTEGER NOT NULL DEFAULT 0,
  "orphan_objects_count" INTEGER NOT NULL DEFAULT 0,
  "quota_drift_bytes" BIGINT NOT NULL DEFAULT 0,
  "report_json" JSONB,
  "last_error" TEXT,
  "started_at" TIMESTAMPTZ(6),
  "completed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "media_reconciliation_jobs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "media_reconciliation_jobs_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "chk_reconcile_batch_limit_pos" CHECK ("batch_limit" > 0 AND "batch_limit" <= 1000)
);

-- Enforce at most ONE active (QUEUED or RUNNING) reconciliation job per workspace
CREATE UNIQUE INDEX "uq_media_reconcile_active_ws"
  ON "media_reconciliation_jobs" ("workspace_id")
  WHERE "status" IN ('QUEUED', 'RUNNING');

CREATE UNIQUE INDEX "uq_media_reconcile_ws_idem"
  ON "media_reconciliation_jobs" ("workspace_id", "idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;

CREATE INDEX "media_reconciliation_jobs_workspace_id_status_idx"
  ON "media_reconciliation_jobs" ("workspace_id", "status");

CREATE INDEX "media_reconciliation_jobs_workspace_id_created_at_idx"
  ON "media_reconciliation_jobs" ("workspace_id", "created_at" DESC);

ALTER TABLE "media_reconciliation_jobs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "media_reconciliation_jobs" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_policy ON "media_reconciliation_jobs"
  USING (workspace_id = current_tenant_workspace_id())
  WITH CHECK (workspace_id = current_tenant_workspace_id());

-- 6. Lease-Protected, Retryable Audio Verification Jobs (RLS-Enforced)
CREATE TABLE "media_verification_jobs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "workspace_id" UUID NOT NULL,
  "media_asset_id" UUID NOT NULL,
  "upload_session_id" UUID NOT NULL,
  "status" "MediaVerificationJobStatus" NOT NULL DEFAULT 'QUEUED',
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "max_attempts" INTEGER NOT NULL DEFAULT 3,
  "next_run_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lease_owner" VARCHAR(120),
  "lease_expires_at" TIMESTAMPTZ(6),
  "heartbeat_at" TIMESTAMPTZ(6),
  "last_error" TEXT,
  "completed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "media_verification_jobs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "media_verification_jobs_media_asset_id_key" UNIQUE ("media_asset_id"),
  CONSTRAINT "media_verification_jobs_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "media_verification_jobs_asset_ws_fkey"
    FOREIGN KEY ("media_asset_id", "workspace_id") REFERENCES "media_assets"("id", "workspace_id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "chk_verify_attempts_valid" CHECK ("attempt_count" >= 0 AND "max_attempts" > 0)
);

CREATE INDEX "media_verification_jobs_status_next_run_at_idx"
  ON "media_verification_jobs" ("status", "next_run_at");

CREATE INDEX "media_verification_jobs_status_lease_expires_at_idx"
  ON "media_verification_jobs" ("status", "lease_expires_at");

CREATE INDEX "media_verification_jobs_workspace_id_status_idx"
  ON "media_verification_jobs" ("workspace_id", "status");

ALTER TABLE "media_verification_jobs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "media_verification_jobs" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_policy ON "media_verification_jobs"
  USING (workspace_id = current_tenant_workspace_id())
  WITH CHECK (workspace_id = current_tenant_workspace_id());

-- Grant runtime role access
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mis_app') THEN
    GRANT SELECT, INSERT, UPDATE ON "media_reconciliation_jobs" TO mis_app;
    GRANT SELECT, INSERT, UPDATE ON "media_verification_jobs" TO mis_app;
  END IF;
END
$$;
