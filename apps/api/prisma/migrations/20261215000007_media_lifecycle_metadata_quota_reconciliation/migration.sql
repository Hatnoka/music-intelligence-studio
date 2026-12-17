-- =============================================================================
-- Migration 0007: Media Lifecycle States, Audio Metadata, Multipart Upload
-- Sessions, Authoritative Workspace Storage Quota (RLS), and Media Permissions
-- Additive-only migration; preserves Migrations 0001-0006 intact.
-- =============================================================================

-- 1. Additive Lifecycle Enum Values
ALTER TYPE "MediaAssetStatus" ADD VALUE IF NOT EXISTS 'UPLOADING';
ALTER TYPE "MediaAssetStatus" ADD VALUE IF NOT EXISTS 'UPLOADED';
ALTER TYPE "MediaAssetStatus" ADD VALUE IF NOT EXISTS 'PROCESSING';
ALTER TYPE "MediaAssetStatus" ADD VALUE IF NOT EXISTS 'READY';
ALTER TYPE "MediaAssetStatus" ADD VALUE IF NOT EXISTS 'REJECTED';
ALTER TYPE "MediaAssetStatus" ADD VALUE IF NOT EXISTS 'FAILED';
ALTER TYPE "MediaAssetStatus" ADD VALUE IF NOT EXISTS 'DELETING';

ALTER TYPE "UploadSessionStatus" ADD VALUE IF NOT EXISTS 'PROCESSING';
ALTER TYPE "UploadSessionStatus" ADD VALUE IF NOT EXISTS 'READY';
ALTER TYPE "UploadSessionStatus" ADD VALUE IF NOT EXISTS 'REJECTED';
ALTER TYPE "UploadSessionStatus" ADD VALUE IF NOT EXISTS 'ABORTED';

-- 2. Audio Metadata & Integrity Columns on media_assets
ALTER TABLE "media_assets"
  ADD COLUMN "detected_mime_type" VARCHAR(128),
  ADD COLUMN "container_format" VARCHAR(64),
  ADD COLUMN "codec_name" VARCHAR(64),
  ADD COLUMN "bit_rate_bps" INTEGER,
  ADD COLUMN "bit_depth" SMALLINT,
  ADD COLUMN "verified_sha256_hex" CHAR(64),
  ADD COLUMN "rejection_reason" TEXT,
  ADD COLUMN "audio_metadata_json" JSONB,
  ADD COLUMN "retention_expires_at" TIMESTAMPTZ(6);

ALTER TABLE "media_assets"
  ADD CONSTRAINT "chk_media_assets_bitrate_nonneg" CHECK ("bit_rate_bps" IS NULL OR "bit_rate_bps" >= 0),
  ADD CONSTRAINT "chk_media_assets_bitdepth_pos" CHECK ("bit_depth" IS NULL OR "bit_depth" > 0);

-- 3. Multipart & Ownership Columns on media_upload_sessions
ALTER TABLE "media_upload_sessions"
  ADD COLUMN "initiated_by_user_id" UUID,
  ADD COLUMN "target_project_id" UUID,
  ADD COLUMN "idempotency_key" VARCHAR(160),
  ADD COLUMN "is_multipart" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "s3_upload_id" VARCHAR(255),
  ADD COLUMN "part_size_bytes" INTEGER,
  ADD COLUMN "total_parts" INTEGER;

CREATE UNIQUE INDEX "media_upload_sessions_idempotency_key_key"
  ON "media_upload_sessions" ("idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;

-- 4. Authoritative PostgreSQL Workspace Storage Quotas (RLS-Enforced)
CREATE TABLE "workspace_storage_quotas" (
  "workspace_id" UUID NOT NULL,
  "quota_limit_bytes" BIGINT NOT NULL DEFAULT 5368709120,
  "used_bytes" BIGINT NOT NULL DEFAULT 0,
  "reserved_bytes" BIGINT NOT NULL DEFAULT 0,
  "asset_count" INTEGER NOT NULL DEFAULT 0,
  "active_upload_count" INTEGER NOT NULL DEFAULT 0,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "workspace_storage_quotas_pkey" PRIMARY KEY ("workspace_id"),
  CONSTRAINT "workspace_storage_quotas_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "chk_ws_quota_limit_pos" CHECK ("quota_limit_bytes" > 0),
  CONSTRAINT "chk_ws_quota_used_nonneg" CHECK ("used_bytes" >= 0),
  CONSTRAINT "chk_ws_quota_reserved_nonneg" CHECK ("reserved_bytes" >= 0),
  CONSTRAINT "chk_ws_quota_not_exceeded" CHECK ("used_bytes" + "reserved_bytes" <= "quota_limit_bytes"),
  CONSTRAINT "chk_ws_quota_counts_nonneg" CHECK ("asset_count" >= 0 AND "active_upload_count" >= 0)
);

ALTER TABLE "workspace_storage_quotas" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "workspace_storage_quotas" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_policy ON "workspace_storage_quotas"
  USING (workspace_id = current_tenant_workspace_id())
  WITH CHECK (workspace_id = current_tenant_workspace_id());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mis_app') THEN
    GRANT SELECT, INSERT, UPDATE ON "workspace_storage_quotas" TO mis_app;
  END IF;
END
$$;

-- 5. Seed Media Permissions in existing RBAC permissions table
INSERT INTO "permissions" ("code", "resource", "action", "description") VALUES
  ('media.read', 'media', 'read', 'List and inspect workspace media assets'),
  ('media.upload', 'media', 'upload', 'Create upload sessions and upload audio assets'),
  ('media.download', 'media', 'download', 'Request short-lived presigned download/preview URLs'),
  ('media.delete', 'media', 'delete', 'Soft-delete or restore media assets'),
  ('media.reconcile', 'media', 'reconcile', 'Run storage reconciliation checks')
ON CONFLICT ("code") DO NOTHING;
