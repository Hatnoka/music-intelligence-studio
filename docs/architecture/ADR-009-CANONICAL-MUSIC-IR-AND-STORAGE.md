# ADR-009: Canonical Music IR v1.0.0 Architecture, Hybrid Storage Strategy & Optimistic Revision Concurrency

- **Status:** Accepted (Phase 05.4 Implementation)
- **Date:** December 2026
- **Deciders:** Principal Software Architect, Database Architect, Backend Engineering
- **Related Documents:**
  - [MUSIC_IR_SPECIFICATION.md](file:///d:/music/docs/MUSIC_IR_SPECIFICATION.md)
  - [MUSIC_REVISION_STORAGE.md](file:///d:/music/docs/database/MUSIC_REVISION_STORAGE.md)
  - [ADR-008-PIANO-TRANSCRIPTION-MODEL-SELECTION.md](file:///d:/music/docs/architecture/ADR-008-PIANO-TRANSCRIPTION-MODEL-SELECTION.md)

---

## 1. Context

Phase 05.3 delivered a real piano transcription engine producing immutable `CanonicalTranscriptionResult` payloads. Before implementing Piano Roll editing, Playback, Verovio notation rendering, or MIDI/MusicXML export, MIS requires a single canonical, versioned, model-independent Music IR and an immutable revision storage architecture.

Key engineering decisions required:
1. **Storage Representation:** Pure JSONB vs. Per-Note Relational Explosion vs. Hybrid Relational Metadata + Hybrid Snapshot Storage (`INLINE_POSTGRES` JSONB + private S3 `OBJECT_STORAGE`).
2. **Coordinate System:** Floating-point seconds vs. Integer musical ticks (`PPQ`).
3. **Package Isolation:** Shared standalone package vs. backend-only models.
4. **Immutable Transcription Linkage & Concurrency:** How to durably store and protect original `TranscriptionResult` payloads and handle concurrent score edits safely.

---

## 2. Decision

### 2.1 Storage Strategy: Hybrid Relational Metadata + Hybrid Snapshot Storage (Selected)

We evaluated three storage options for `MusicIrScoreDocument` revisions:

| Option | Pros | Cons | Decision |
| :--- | :--- | :--- | :--- |
| **A. Pure PostgreSQL `JSONB` (no size tiering)** | Simple single-row ACID reads/writes. | Multi-MB orchestral or long piano scores bloat WAL, TOAST tables, and vacuum overhead; no indexed metadata without JSON extraction. | **Rejected** |
| **B. Full Relational Per-Note Explosion (`notes`/`measures`/`tracks` rows on every revision)** | SQL queries over individual notes. | Massive write amplification (a 10,000-note piano piece edited 50 times writes 500,000 relational rows!), slow revision commits, complex diffs/restores — unproven benefit when Piano Roll / Playback / Notation always load a full score revision. | **Deferred** (Phase 02 tables remain untouched for future opt-in analytics indexing, NOT populated on v1 revision writes) |
| **C. Hybrid Relational Metadata + Hybrid Snapshot Storage (`INLINE_POSTGRES` JSONB + Private S3 `OBJECT_STORAGE`)** | Fast indexed queries on `scores` & `score_revisions` (`ppq`, `duration_ticks`, `track_count`, `note_count`, `source_transcription_job_id`, `restored_from_revision_id`); atomic single-row JSONB for typical piano scores (`<= MUSIC_IR_INLINE_MAX_BYTES`, default 256 KiB); write-verify-commit private S3 with SHA-256 verification for large scores up to `10 MiB`; zero note-row write amplification. | Requires canonical JSON key sorting (`canonicalizeJson`) so SHA-256 matches identically across PostgreSQL JSONB and S3 blobs. | **ACCEPTED** |

### 2.2 Canonical Timeline Coordinates: Integer Musical Ticks (`480` PPQ) + Piecewise Tempo Map
- Integer ticks at `480` PPQ are the sole canonical musical time coordinate, eliminating cumulative floating-point drift during continuous Piano Roll edits and matching Standard MIDI File resolution and triplet/quintuplet subdivisions cleanly.
- Real-time `onset_seconds` and `duration_seconds` are deterministically derived/cached from `(ticks, ppq, tempo_map)` via piecewise integration so multi-tempo pieces synchronize accurately with original audio playback without hardcoding a single BPM.

### 2.3 Zero-Dependency Standalone Package (`@mis/music-ir`)
- `packages/music-ir/` compiles to ESM (`dist/*.js` + `dist/*.d.ts`) with **zero runtime dependencies** (no React, Next.js, NestJS, Prisma, Zod, or Python), guaranteeing identical validation, timeline math, conversion, serialization, and revision diff logic across backend, frontend, and CLI tools.

### 2.4 Additive Migration `0011` (`20261216000011_music_ir_revisions_and_immutable_outputs`)
Strictly additive migration (zero edits to applied migrations `0001–0010`):
1. `transcription_outputs.result_json JSONB` + `trg_transcription_outputs_immutable` (`BEFORE UPDATE`) + `REVOKE UPDATE, DELETE ON transcription_outputs FROM mis_app` — ensures original AI transcription outputs remain durably stored, tamper-proof, and convertible even after Python/Redis TTL expires (`TranscriptionService` uses `createMany(..., skipDuplicates: true)` so idempotent replay never fires `UPDATE`).
2. `scores.version INTEGER NOT NULL DEFAULT 0` — optimistic concurrency version counter paired with `expectedParentRevisionId` and PostgreSQL `SELECT ... FOR UPDATE` row locking.
3. `score_revisions.restored_from_revision_id` (with composite tenant FK `(restored_from_revision_id, workspace_id)`) + lightweight projections (`ppq`, `duration_ticks`, `track_count`, `note_count`).

---

## 3. Consequences & Trade-Offs

- **Positive:**
  - Single-row atomic immutable revision commits with sub-millisecond metadata listing and zero note-row write amplification.
  - Cryptographically verified SHA-256 integrity across BOTH PostgreSQL `JSONB` (via canonical key sorting) and private S3 `OBJECT_STORAGE`.
  - Strict optimistic concurrency (`409 OPTIMISTIC_CONCURRENCY_CONFLICT`) prevents lost updates during concurrent edits.
  - Original AI transcription results are guaranteed immutable at the PostgreSQL trigger and privilege layers.
- **Trade-Offs / Known Limitations:**
  - Ad-hoc SQL queries filtering individual notes across thousands of scores would require an asynchronous projection/index into `notes` in a future phase.
  - Full MIDI/MusicXML export/import, rhythmic engraving quantization, and hand/voice separation remain explicit future phases built atop Music IR v1.0.0.
