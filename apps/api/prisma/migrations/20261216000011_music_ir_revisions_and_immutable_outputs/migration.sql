-- =============================================================================
-- Migration 0011: Phase 05.4 Canonical Music IR v1 Revisions, Optimistic
-- Concurrency & Immutable Durable Transcription Outputs (Strictly Additive)
-- =============================================================================

-- 1. Durable, tamper-proof JSON storage for original TranscriptionResult outputs
ALTER TABLE transcription_outputs
  ADD COLUMN IF NOT EXISTS result_json JSONB;

CREATE OR REPLACE TRIGGER trg_transcription_outputs_immutable
  BEFORE UPDATE ON transcription_outputs
  FOR EACH ROW EXECUTE FUNCTION mis_prevent_append_only_mutation();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mis_app') THEN
    REVOKE UPDATE, DELETE ON transcription_outputs FROM mis_app;
  END IF;
END
$$;

-- 2. Optimistic concurrency counter & fast active-score listing index on scores
ALTER TABLE scores
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 0;

ALTER TABLE scores
  ADD CONSTRAINT chk_scores_version_nonneg CHECK (version >= 0);

CREATE INDEX IF NOT EXISTS idx_scores_ws_project_updated
  ON scores (workspace_id, project_id, updated_at DESC)
  WHERE deleted_at IS NULL;

-- 3. Restore provenance & lightweight query projections on score_revisions
--    (avoids exploding every Music IR note into a relational row in v1)
ALTER TABLE score_revisions
  ADD COLUMN IF NOT EXISTS restored_from_revision_id UUID,
  ADD COLUMN IF NOT EXISTS ppq INTEGER NOT NULL DEFAULT 480,
  ADD COLUMN IF NOT EXISTS duration_ticks INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS track_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS note_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE score_revisions
  ADD CONSTRAINT fk_score_revisions_restored_from
    FOREIGN KEY (restored_from_revision_id, workspace_id)
    REFERENCES score_revisions (id, workspace_id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT chk_score_revisions_ppq_pos CHECK (ppq > 0),
  ADD CONSTRAINT chk_score_revisions_duration_nonneg CHECK (duration_ticks >= 0),
  ADD CONSTRAINT chk_score_revisions_track_count_nonneg CHECK (track_count >= 0),
  ADD CONSTRAINT chk_score_revisions_note_count_nonneg CHECK (note_count >= 0);

CREATE INDEX IF NOT EXISTS idx_score_revisions_source_job
  ON score_revisions (workspace_id, source_transcription_job_id)
  WHERE source_transcription_job_id IS NOT NULL;
