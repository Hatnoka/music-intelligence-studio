-- =============================================================================
-- Migration 0009: AI Job Execution Leases, Heartbeats, Abandonment Recovery &
-- Crash-Safe Outbox Relay Leases
-- Additive-only migration; preserves Migrations 0001-0008 and all RLS policies.
-- =============================================================================

-- 1. Execution Lease, Heartbeat & Dead-Letter Metadata on transcription_jobs
ALTER TABLE "transcription_jobs"
  ADD COLUMN "max_attempts" INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN "correlation_id" VARCHAR(128),
  ADD COLUMN "lease_owner" VARCHAR(120),
  ADD COLUMN "lease_expires_at" TIMESTAMPTZ(6),
  ADD COLUMN "heartbeat_at" TIMESTAMPTZ(6),
  ADD COLUMN "dead_lettered_at" TIMESTAMPTZ(6);

ALTER TABLE "transcription_jobs"
  ADD CONSTRAINT "chk_transcription_jobs_max_attempts_pos" CHECK ("max_attempts" > 0);

CREATE INDEX "transcription_jobs_status_lease_expires_at_idx"
  ON "transcription_jobs" ("status", "lease_expires_at");

-- 2. Crash-Safe Claiming Lease on outbox_events
ALTER TABLE "outbox_events"
  ADD COLUMN "lease_owner" VARCHAR(120),
  ADD COLUMN "lease_expires_at" TIMESTAMPTZ(6),
  ADD COLUMN "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX "outbox_events_status_lease_expires_at_idx"
  ON "outbox_events" ("status", "lease_expires_at");

CREATE INDEX "idx_outbox_events_processing_lease_expired"
  ON "outbox_events" ("lease_expires_at" ASC)
  WHERE "status" = 'PROCESSING';
