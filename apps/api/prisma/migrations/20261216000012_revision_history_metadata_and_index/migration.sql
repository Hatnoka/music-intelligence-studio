-- =============================================================================
-- Migration 0012: Phase 06.4 Revision History Metadata Projection & Pagination Index
-- (Strictly Additive — Does NOT modify ScoreRevisionSource enum or existing rows)
-- =============================================================================

-- 1. Persist factual document provenance source_type (e.g. MIDI_IMPORT, MANUAL_COMPOSITION,
--    AI_TRANSCRIPTION) on score_revisions so paginated history distinguishes MIDI_IMPORT from
--    USER_EDIT even for large OBJECT_STORAGE snapshots (> 256 KiB) without fetching S3 blobs
--    and without breaking backward compatibility of the ScoreRevisionSource enum.
ALTER TABLE score_revisions
  ADD COLUMN IF NOT EXISTS document_source_type VARCHAR(32);

-- 2. Covering index for fast newest-first keyset-paginated Revision History queries.
CREATE INDEX IF NOT EXISTS idx_score_revisions_ws_score_revnum_desc
  ON score_revisions (workspace_id, score_id, revision_number DESC);

-- 3. Enforce immutability on existing score_metadata projection rows matching score_revisions.
--    (score_metadata already has FORCE ROW LEVEL SECURITY from Migration 0002.)
CREATE OR REPLACE TRIGGER trg_score_metadata_immutable
  BEFORE UPDATE ON score_metadata
  FOR EACH ROW EXECUTE FUNCTION mis_prevent_append_only_mutation();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mis_app') THEN
    REVOKE UPDATE, DELETE ON score_metadata FROM mis_app;
  END IF;
END
$$;
