# Immutable Music Revision Storage — Music Intelligence Studio

**Status:** Implemented & Verified via Live PostgreSQL + RustFS S3 Integration Tests (Updated Phase 05.4)  
**Implementation:** [score-revision-storage.service.ts](file:///d:/music/apps/api/src/modules/music/score-revision-storage.service.ts), [score.service.ts](file:///d:/music/apps/api/src/modules/music/score.service.ts), [scores.controller.ts](file:///d:/music/apps/api/src/modules/music/scores.controller.ts)

---

## 1. Immutability Model & Optimistic Concurrency

Every save, AI transcription conversion, AI assistant transformation, or version restore creates a **new immutable `score_revisions` row** linked to its predecessor via `parent_revision_id` and monotonically increasing `(score_id, revision_number)`:

- **PostgreSQL Immutability Guards:**
  - `trg_score_revisions_immutable` blocks `UPDATE` on `score_revisions`, reinforced by `REVOKE UPDATE, DELETE ON score_revisions FROM mis_app`.
  - `trg_transcription_outputs_immutable` (Migration `0011`) blocks `UPDATE` on `transcription_outputs`, reinforced by `REVOKE UPDATE, DELETE ON transcription_outputs FROM mis_app`, protecting the original `CanonicalTranscriptionResult` (`result_json`) from any mutation.
- **Metadata & Lightweight Projections Captured:** `parent_revision_id`, `restored_from_revision_id` (composite tenant FK for non-destructive restores), `revision_number`, `author_user_id`, `created_at` (`TIMESTAMPTZ`), `ir_schema_version`, `content_checksum_sha256` (`CHAR(64)`), `snapshot_byte_size`, `storage_mode`, `snapshot_storage_bucket`, `snapshot_storage_key`, `source_transcription_job_id`, `ppq`, `duration_ticks`, `track_count`, `note_count`, and `change_summary`.
- **Optimistic Concurrency:** `scores.version` (Migration `0011`) + `expectedParentRevisionId` verified under `SELECT ... FROM scores WHERE id = $1 AND workspace_id = $2 FOR UPDATE` guarantee concurrent writers receive `409 OPTIMISTIC_CONCURRENCY_CONFLICT` rather than silently overwriting edits.
- **No Per-Note Row Explosion in v1:** Per [ADR-009](file:///d:/music/docs/architecture/ADR-009-CANONICAL-MUSIC-IR-AND-STORAGE.md), Phase 05.4 intentionally stores canonical Music IR v1 snapshots as hybrid documents (`INLINE_POSTGRES` JSONB or private S3 `OBJECT_STORAGE`) paired with lightweight relational metadata projections on `score_revisions`, deferring per-note fan-out into `notes`/`measures`/`tracks` until cross-score note analytics justify the write amplification.

---

## 2. Hybrid Storage Strategy (PostgreSQL vs. Object Storage)

Music IR snapshots vary dramatically in size (from a few KB for a 16-bar piano etude to multi-MB for dense multi-movement works).

- **`INLINE_POSTGRES`:** Snapshot stored in `score_revisions.snapshot_inline_json` (`JSONB`) when `snapshot_byte_size <= MUSIC_IR_INLINE_MAX_BYTES`.
- **`OBJECT_STORAGE`:** Snapshot stored in a private, versioned S3-compatible bucket (`snapshot_storage_bucket`, `snapshot_storage_key`), while PostgreSQL stores the immutable metadata and `content_checksum_sha256`.
- **Database CHECK Constraint (`chk_score_revisions_hybrid_storage`):** Guarantees `INLINE_POSTGRES` rows always have non-null `snapshot_inline_json` and null `snapshot_storage_key`, and `OBJECT_STORAGE` rows always have non-null bucket and key.

### Configurable Threshold & Benchmarking Policy
`MUSIC_IR_INLINE_MAX_BYTES` defaults to `262144` bytes (256 KiB) as an initial conservative value and is **intentionally configurable via environment variable—not hardcoded as a permanent threshold**. Before production GA, benchmark real piano transcription Music IR payloads against:
1. PostgreSQL TOAST compression & vacuum overhead under sustained revision writes.
2. p95 revision read latency (PostgreSQL `JSONB` vs. private S3 `GET`).
3. Backup size growth rate on `score_revisions`.

---

## 3. PostgreSQL <-> Object Storage Consistency Strategy

For `OBJECT_STORAGE` revisions, the platform enforces **write-verify-commit** ordering:
1. **Upload First (Content-Addressed / Revision-Scoped Key):** Write the serialized Music IR JSON to private object storage under an immutable key (`ws-<workspace_id>/scores/<score_id>/rev-<uuid>.json`) with `Content-SHA256` header.
2. **Verify Durability:** Confirm object existence, byte size, and SHA-256 checksum match before committing PostgreSQL.
3. **Atomic Metadata Commit:** Insert the immutable `score_revisions` row and update `scores.current_revision_id` inside a single PostgreSQL transaction.
4. **Orphan Cleanup:** If the PostgreSQL transaction fails after S3 upload, the revision is never referenced by `scores.current_revision_id` and unreferenced S3 objects older than 24 hours are swept by an asynchronous reconciliation job (after verifying no DB row references the key).
5. **Read Verification:** Consumers may verify the fetched S3 blob's SHA-256 against `score_revisions.content_checksum_sha256` to detect corruption.
