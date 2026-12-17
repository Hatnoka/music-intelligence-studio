-- =============================================================================
-- Migration 0010: Audio Ingestion & Preprocessing Foundation (Phase 05.2)
-- Additive-only migration; preserves Migrations 0001-0009 and all RLS policies.
-- =============================================================================

-- 1. Preprocessing Job Lifecycle Enum
CREATE TYPE "AudioPreprocessingJobStatus" AS ENUM (
  'PENDING',
  'QUEUED',
  'PREPROCESSING',
  'COMPLETED',
  'FAILED',
  'CANCELLED'
);

-- 2. Durable, Versioned, RLS-Enforced Audio Preprocessing Jobs Table
CREATE TABLE "audio_preprocessing_jobs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "workspace_id" UUID NOT NULL,
  "media_asset_id" UUID NOT NULL,
  "requested_by_user_id" UUID NOT NULL,
  "profile_id" VARCHAR(64) NOT NULL,
  "profile_version" VARCHAR(32) NOT NULL,
  "status" "AudioPreprocessingJobStatus" NOT NULL DEFAULT 'PENDING',
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "max_attempts" INTEGER NOT NULL DEFAULT 3,
  "correlation_id" VARCHAR(128),
  "idempotency_key" VARCHAR(160),
  "lease_owner" VARCHAR(120),
  "lease_expires_at" TIMESTAMPTZ(6),
  "heartbeat_at" TIMESTAMPTZ(6),
  "dead_lettered_at" TIMESTAMPTZ(6),
  "original_sha256_hex" CHAR(64) NOT NULL,
  "processed_storage_bucket" VARCHAR(128),
  "processed_storage_key" VARCHAR(512),
  "processed_sha256_hex" CHAR(64),
  "processed_byte_size" BIGINT,
  "duration_ms" INTEGER,
  "sample_rate_hz" INTEGER,
  "channels" SMALLINT,
  "codec_name" VARCHAR(64),
  "bit_depth" SMALLINT,
  "ffmpeg_version" VARCHAR(128),
  "peak_dbfs" DECIMAL(8,3),
  "rms_dbfs" DECIMAL(8,3),
  "clipping_detected" BOOLEAN,
  "clipped_sample_count" INTEGER,
  "silence_ratio" DECIMAL(6,5),
  "is_mostly_silent" BOOLEAN,
  "segment_count" INTEGER NOT NULL DEFAULT 0,
  "segments_json" JSONB,
  "parameters_json" JSONB,
  "validation_result_json" JSONB,
  "warnings_json" JSONB,
  "error_code" VARCHAR(64),
  "error_message" TEXT,
  "started_at" TIMESTAMPTZ(6),
  "completed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "audio_preprocessing_jobs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "audio_preprocessing_jobs_id_workspace_id_key" UNIQUE ("id", "workspace_id"),
  CONSTRAINT "audio_preprocessing_jobs_processed_storage_key_key" UNIQUE ("processed_storage_key"),
  CONSTRAINT "audio_preprocessing_jobs_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "audio_preprocessing_jobs_asset_ws_fkey"
    FOREIGN KEY ("media_asset_id", "workspace_id") REFERENCES "media_assets"("id", "workspace_id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "audio_preprocessing_jobs_requested_by_user_id_fkey"
    FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "chk_audio_prep_attempts_valid"
    CHECK ("attempt_count" >= 0 AND "max_attempts" > 0),
  CONSTRAINT "chk_audio_prep_segment_count_nonneg"
    CHECK ("segment_count" >= 0),
  CONSTRAINT "chk_audio_prep_byte_size_nonneg"
    CHECK ("processed_byte_size" IS NULL OR "processed_byte_size" > 0),
  CONSTRAINT "chk_audio_prep_duration_pos"
    CHECK ("duration_ms" IS NULL OR "duration_ms" > 0),
  CONSTRAINT "chk_audio_prep_silence_ratio_range"
    CHECK ("silence_ratio" IS NULL OR ("silence_ratio" >= 0 AND "silence_ratio" <= 1))
);

CREATE UNIQUE INDEX "uq_audio_prep_ws_idem"
  ON "audio_preprocessing_jobs" ("workspace_id", "idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;

CREATE INDEX "audio_preprocessing_jobs_ws_asset_profile_idx"
  ON "audio_preprocessing_jobs" ("workspace_id", "media_asset_id", "profile_id", "profile_version");

CREATE INDEX "audio_preprocessing_jobs_ws_status_created_idx"
  ON "audio_preprocessing_jobs" ("workspace_id", "status", "created_at" DESC);

CREATE INDEX "audio_preprocessing_jobs_status_lease_expires_idx"
  ON "audio_preprocessing_jobs" ("status", "lease_expires_at");

-- Strict Multi-Tenant Row-Level Security (FORCE RLS)
ALTER TABLE "audio_preprocessing_jobs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audio_preprocessing_jobs" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_policy ON "audio_preprocessing_jobs"
  USING (workspace_id = current_tenant_workspace_id())
  WITH CHECK (workspace_id = current_tenant_workspace_id());

-- 3. Optional Additive Link from transcription_jobs to verified preprocessed audio
ALTER TABLE "transcription_jobs"
  ADD COLUMN "preprocessing_job_id" UUID;

ALTER TABLE "transcription_jobs"
  ADD CONSTRAINT "transcription_jobs_prep_job_ws_fkey"
    FOREIGN KEY ("preprocessing_job_id", "workspace_id")
    REFERENCES "audio_preprocessing_jobs"("id", "workspace_id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "transcription_jobs_preprocessing_job_id_idx"
  ON "transcription_jobs" ("preprocessing_job_id");

-- 4. Least-Privilege Runtime Role Grants (no DELETE grant — immutable audit/artifact lineage)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mis_app') THEN
    GRANT SELECT, INSERT, UPDATE ON "audio_preprocessing_jobs" TO mis_app;
  END IF;
END
$$;
