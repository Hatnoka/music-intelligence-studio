# ADR-017: Revision History, Deterministic Score Diff Engine & Safe Restore Workflow (Phase 06.4)

- **Status:** Accepted (Phase 06.4 — **`AUTOMATED VERIFIED`**; **NOT** Production Ready Pending Physical Cross-Browser/Device QA, External DAW MIDI QA, 40k-Note Live Browser E2E, Human Salamander Listening Sign-Off, Production CDN Deployment & Ingress Gateway Body-Limit Config)
- **Date:** December 2026
- **Deciders:** Senior Music Software Architect, Backend Database Architect, Senior Frontend Engineer, Application Security Engineer
- **Related Documents:** [ADR-009](file:///d:/music/docs/architecture/ADR-009-CANONICAL-MUSIC-IR-AND-STORAGE.md), [ADR-012](file:///d:/music/docs/architecture/ADR-012-PIANO-ROLL-RENDERING-AND-EDITING.md), [ADR-013](file:///d:/music/docs/architecture/ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md), [ADR-014](file:///d:/music/docs/architecture/ADR-014-PIANO-ROLL-EXPRESSION-AND-AUDITION.md), [ADR-015](file:///d:/music/docs/architecture/ADR-015-PLAYBACK-AUDITION-VOICE-ISOLATION-AND-CC-RESET.md), [ADR-016](file:///d:/music/docs/architecture/ADR-016-MIDI-IMPORT-EXPORT-INTEROPERABILITY.md), [MUSIC_IR_SPECIFICATION.md](file:///d:/music/docs/MUSIC_IR_SPECIFICATION.md), [PIANO_ROLL_TEST_REPORT.md](file:///d:/music/docs/PIANO_ROLL_TEST_REPORT.md)

---

## 1. Context

Music Intelligence Studio (MIS) persists every musical change as an immutable `score_revisions` snapshot of Canonical Music IR v1.0.0 (`@mis/music-ir`, `10 MiB` ceiling, hybrid `INLINE_POSTGRES` `<= 256 KiB` / private `OBJECT_STORAGE` `> 256 KiB` with SHA-256 verification). Prior to Phase 06.4:

1. `ScoreService.listRevisions()` queried `score_revisions` without a `select` projection, pulling up to `256 KiB` × `N` inline JSON snapshots over PostgreSQL only to discard them, lacked keyset pagination, returned oldest-first only, and omitted author display name, tempo, time signature, parent/restored-from revision numbers, and `MIDI_IMPORT` provenance distinction.
2. `score_metadata` existed in the schema (with `FORCE ROW LEVEL SECURITY` from Migration `0002`) but was unpopulated on revision creation and lacked an immutability trigger / `REVOKE UPDATE, DELETE` matching `score_revisions`.
3. `diffMusicIrRevisions()` in `@mis/music-ir` matched notes strictly by `note_id`, which fails across separate MIDI imports because `@mis/midi-io` assigns deterministic positional IDs (`t0_n0`, `t0_n1`, ...) — inserting one earlier note shifts every downstream ID and causes false 100% mismatches.
4. `restoreRevision()` accepted `expectedParentRevisionId` but did not accept `expectedVersion` or reject restoring the already-current head revision with a dedicated `409` code.
5. `PianoRollWorkspace` had no UI to inspect revision history, visually compare two revisions, or safely restore a prior revision.

Key constraints enforced throughout Phase 06.4:
- **Zero schema changes** to `@mis/music-ir` v1.0.0, `@mis/midi-io`, or `@mis/piano-playback`.
- **No second revision system** and **no new microservice**.
- **No modification** to the existing `ScoreRevisionSource` PostgreSQL/Prisma enum (`AI_TRANSCRIPTION`, `USER_EDIT`, `AI_ASSISTANT`, `RESTORE`).
- **No destructive history mutation:** restoring an old revision always appends a new immutable head revision.
- **Honest provenance & descriptions:** never infer `MIDI_IMPORT` or fabricate change summaries.

---

## 2. Architectural Decisions

### Decision 1 — Strictly Additive Migration `0012` (Preserving `ScoreRevisionSource` Enum)
Implemented in [migration.sql](file:///d:/music/apps/api/prisma/migrations/20261216000012_revision_history_metadata_and_index/migration.sql):
- **Kept `ScoreRevisionSource` enum unchanged** for full backward compatibility with existing Prisma clients, API consumers, and audit contracts.
- **Added `score_revisions.document_source_type VARCHAR(32)`** (nullable) storing the factual `document.source_provenance.source_type` (e.g., `MIDI_IMPORT`, `MANUAL_COMPOSITION`, `AI_TRANSCRIPTION`) at write time so paginated history can distinguish `USER_EDIT` (from MIDI import) from direct manual edits **even when the snapshot is stored in S3 `OBJECT_STORAGE` (`> 256 KiB`)** without fetching blobs.
- **Added covering index** `idx_score_revisions_ws_score_revnum_desc` on `(workspace_id, score_id, revision_number DESC)` for fast newest-first keyset pagination.
- **Populated & locked `score_metadata`:** `ScoreRevisionStorageService.createImmutableRevision` writes `initialTempoBpm`, `initialKeyFifths`, `initialTimeNum`, `initialTimeDen`, `metadataTitle`, `metadataComposer`, and `metadataArranger` atomically alongside each revision. Migration `0012` adds `trg_score_metadata_immutable` (`BEFORE UPDATE` executing `mis_prevent_append_only_mutation()`) and `REVOKE UPDATE, DELETE ON score_metadata FROM mis_app`.

### Decision 2 — Scalar-Only, Keyset-Paginated Revision Listing (`GET /revisions`)
- Rewrote `ScoreService.listRevisions()` ([score.service.ts](file:///d:/music/apps/api/src/modules/music/score.service.ts)) to execute a parameterized `$queryRaw` selecting **strictly scalar columns** (`LEFT JOIN` against `score_metadata`, parent & restored-from `score_revisions`, and `user_profiles`), with safe `COALESCE` fallback for pre-Migration-`0012` inline rows.
- Never transfers `snapshot_inline_json`, `snapshot_storage_bucket`, `snapshot_storage_key`, or user `email` in list responses.
- Supports `limit` (default `25`, max `100`), `beforeRevisionNumber` keyset cursor, and `order` (`'desc'` default, `'asc'` optional), returning `{ revisions, totalCount, hasMore, nextCursor }`.
- Added strict `assertUuidParam` (`400 VALIDATION_ERROR`) across path parameters in [scores.controller.ts](file:///d:/music/apps/api/src/modules/music/scores.controller.ts).
- **UI Honesty:** In [RevisionHistoryDrawer.tsx](file:///d:/music/apps/web/src/features/piano-roll/RevisionHistoryDrawer.tsx), rows with `source === 'USER_EDIT'` and `documentSourceType === 'MIDI_IMPORT'` render a `MIDI_IMPORT` badge whose tooltip explicitly states `DB source: USER_EDIT • provenance: MIDI_IMPORT`.

### Decision 3 — Standalone `@mis/music-diff` Package (`packages/music-diff`)
- Created a zero-external-dependency TypeScript package depending **strictly** on `@mis/music-ir` (`workspace:*`) — zero React, Next.js, NestJS, or Prisma dependencies.
- Pure and non-mutating: never alters either input `MusicIrScoreDocument`.
- Normalizes mismatched PPQs via exact `BigInt` half-up rational arithmetic (`scaleTickToBase`) matching `@mis/midi-io` ([ADR-016](file:///d:/music/docs/architecture/ADR-016-MIDI-IMPORT-EXPORT-INTEROPERABILITY.md)).
- Covers:
  - **Structural diffs:** tracks added/removed/renamed/instrument changed, tempo map, time signature map, key signature map, and metadata.
  - **Note diffs:** added, removed, pitch, onset, duration, velocity (including explicit `null` ↔ value transitions without fabricating velocity), release velocity, and track assignment.
  - **Control event diffs:** `sustain_pedal` (CC64), `volume` (CC7), `expression` (CC11), generic `midi_cc`, and `pitch_bend`.
  - **Pagination & summary helpers:** `changes` paged by `offset`/`limit`, plus factual `computeDiffSummaryText()` used in `PianoRollWorkspace` when the user saves with an empty `changeSummary` (guarded to `totalNotes <= 20_000` to keep save latency minimal).
- **Backward-Compatible API Diff:** `GET .../revisions/diff` preserves the legacy `@mis/music-ir` `diffMusicIrRevisions` response by default (`format=legacy`), and exposes `@mis/music-diff` via `?format=structured&offset&limit&matchingMode` (`limit` capped at `2,000`).

### Decision 4 — Deterministic 5-Stage Note Matching & Lineage Detection ([matcher.ts](file:///d:/music/packages/music-diff/src/matcher.ts))
Supports `matchingMode`: `'auto'` (default), `'id_first'`, and `'musical_only'`.

1. **Lineage Detection (`detectSameLineage`):** Returns `false` when comparing across `MIDI_IMPORT`/`MUSICXML_IMPORT` and manual/AI revisions, or across two distinct imports with differing `source_provenance.converted_at` timestamps. This prevents recycled positional IDs (`t0_n0`, `t0_n1`, ...) from pairing unrelated notes after an earlier insertion.
2. **Stage 1 — `note_id`:** Runs **only** when `sameLineage === true` or `mode === 'id_first'`.
3. **Stage 2 — `exact_musical`:** `O(N)` bucketed FIFO pairing on `(canonicalTrack, pitch, onset, duration, velocity, releaseVelocity)`.
4. **Stage 3 — `same_onset_musical`:** `O(N)` bucketed pairing on `(canonicalTrack, pitch, onset)` using exact min-cost assignment when `k <= 6` overlapping same-pitch notes share an onset, falling back to deterministic sorted greedy for `k > 6`.
5. **Stage 4 — `tolerant_musical`:** Strictly conservative bounded match requiring same track, same pitch, `|Δonset| <= onsetToleranceTicks` (default **`16` ticks**), and `durationEqual || overlapRatio >= 0.5`. Same-pitch notes at distant onsets (e.g., tick `0` vs tick `480`) are **never** falsely paired.
6. **Stage 5 — `cross_track_exact`:** Exact `(pitch, onset, duration, velocity)` match across tracks when IDs differ.

Track matching aligns by `track_id` first, then `(channel, instrument_program, ascending index)`.

### Decision 5 — Non-Blocking UI, Web Worker Execution & Viewport-Culled Overlay
- **Off-Main-Thread Diff:** [music-diff.worker.ts](file:///d:/music/apps/web/src/features/piano-roll/music-diff.worker.ts) runs `diffMusicScores` in a dedicated Web Worker (bundled by Next.js Turbopack), with automatic synchronous fallback if `Worker` is unavailable.
- **Bounded Client Revision Cache:** `PianoRollWorkspace` fetches revision snapshots lazily on compare into an in-memory LRU cache (`REVISION_CACHE_MAX_ENTRIES = 8`), cleared on unmount/score change, and reuses `controller.getLastSavedDocument()` for the current revision (zero redundant GETs and strictly comparing saved revisions rather than unsaved dirty edits).
- **Read-Only Canvas Overlay ([ScoreDiffOverlay.tsx](file:///d:/music/apps/web/src/features/piano-roll/ScoreDiffOverlay.tsx)):** Mounted between `notesCanvas` (dimmed to `opacity-30` during diff) and `overlayCanvas`. Queries `queryDiffOverlayNotes` (`O(log M + K)`) with a hard **`MAX_DIFF_OVERLAY_RECTS_PER_FRAME = 2_000`** cap and surfaces a truncation indicator if exceeded. Never mutates Music IR, selection, undo history, or dirty state.
  - Added: emerald fill `rgba(16, 185, 129, 0.52)`, solid `#34d399` stroke.
  - Removed: rose fill `rgba(244, 63, 94, 0.34)`, dashed `[4, 3]` `#fb7185` stroke.
  - Modified: amber fill `rgba(245, 158, 11, 0.52)` plus a dashed `[3, 3]` base-position ghost and center-to-center connector line when pitch, onset, or duration changed.
- **Layout Isolation:** [ScoreDiffPanel.tsx](file:///d:/music/apps/web/src/features/piano-roll/ScoreDiffPanel.tsx) docks **below** the bottom status bar (zero vertical shift to the Piano Roll grid, Velocity lane, or CC64 lane) and accepts `reserveRightDrawer` (`lg:pr-[420px]`) so the fixed `420px` [RevisionHistoryDrawer.tsx](file:///d:/music/apps/web/src/features/piano-roll/RevisionHistoryDrawer.tsx) never obstructs right-aligned diff navigation or close controls. Change lists paginate in increments of `DIFF_PAGE_STEP = 200` (up to `10,000`).

### Decision 6 — Safe, Non-Destructive Restore Semantics & Concurrency
- `POST /api/v1/workspaces/:workspaceId/scores/:scoreId/revisions/:revisionId/restore` executes inside `TenantContextService.runInWorkspaceContext` under `SELECT ... FROM scores ... FOR UPDATE`:
  1. Verifies workspace membership, `project.update` permission, and CSRF + session auth.
  2. Checks **`PROJECT_NOT_ACTIVE` (`409`) first** (before checking whether the target is already current, preserving Phase 06.1.1 archived-project contract even when targeting head).
  3. Checks **`REVISION_ALREADY_CURRENT` (`409`)** when `targetRevision.id === score.currentRevisionId`.
  4. Validates `expectedParentRevisionId` and optional `expectedVersion` against the locked `scores` row, rejecting stale writers with **`OPTIMISTIC_CONCURRENCY_CONFLICT` (`409`)**.
  5. Verifies the target revision belongs to the exact `(workspaceId, scoreId)` (cross-score/cross-workspace returns `404`/`403`) and loads/SHA-256-verifies its canonical document.
  6. Appends a **new** immutable revision with `source = 'RESTORE'`, `parent_revision_id = previousHeadId`, `restored_from_revision_id = targetRevisionId`, incremented `revision_number` and `scores.version`, and matching `score_metadata` + `document_source_type`.
  7. Emits an append-only `audit_logs` entry with action **`SCORE_REVISION_RESTORED`**.
- [RestoreRevisionModal.tsx](file:///d:/music/apps/web/src/features/piano-roll/RestoreRevisionModal.tsx) requires explicit confirmation, warns when local unsaved edits exist, and displays HTTP `409` conflict banners with a reload-latest action.

---

## 3. Consequences

### Positive
- Revision listing stays constant-width and fast (`6.85 ms` median for 25 rows across 30 revisions including S3-backed snapshots) without shipping `256 KiB` blobs or leaking S3 keys/emails.
- Diffing `40,000` notes completes in `21.20 ms` (same lineage) and `67.23 ms` (shifted positional MIDI IDs, `100%` exact accuracy) off the main thread, with `0.43 µs` average viewport culling.
- Zero regressions across Phases 03.1, 05.4, 06.1.1, 06.2, 06.2.1, and 06.3; existing `ScoreRevisionSource` enum and legacy diff callers remain untouched.

### Trade-Offs & Limitations
- Cross-import diff relies on `source_provenance.converted_at` to detect lineage; if two distinct imports somehow had identical millisecond timestamps, users can explicitly switch the UI selector to `musical_only` mode.
- Large-score `40,000`-note browser rendering and Web Worker transfer were benchmarked in Node.js (plus Chrome `159` culling/frame-time on small E2E scores and Phase 06.1 `50k` baseline); a dedicated `40,000`-note live browser E2E run remains pending.
- `document_source_type` is populated for all new revisions post-Migration `0012`; pre-existing S3-backed revisions without a backfill report `documentSourceType: null` (legacy inline rows fall back via `COALESCE`).
- Client `ScoreDiffOverlay` draws changed notes only up to `2,000` rects/frame (with an explicit truncation badge).
