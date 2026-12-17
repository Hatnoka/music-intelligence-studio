# Canonical Music IR v1.0.0 — Specification, MIDI/MusicXML Compatibility & Security Review

**Project:** Music Intelligence Studio (MIS)  
**Schema Version:** `1.0.0`  
**Shared Package:** [`@mis/music-ir`](file:///d:/music/packages/music-ir/src/index.ts) (standalone, zero framework dependencies)  
**Backend Implementation:** [score.service.ts](file:///d:/music/apps/api/src/modules/music/score.service.ts), [scores.controller.ts](file:///d:/music/apps/api/src/modules/music/scores.controller.ts), [score-revision-storage.service.ts](file:///d:/music/apps/api/src/modules/music/score-revision-storage.service.ts)  
**ADR:** [ADR-009-CANONICAL-MUSIC-IR-AND-STORAGE.md](file:///d:/music/docs/architecture/ADR-009-CANONICAL-MUSIC-IR-AND-STORAGE.md)

---

## 1. Core Architectural Principles

1. **Single Canonical Musical Data Model:** Piano Roll Editor, Playback Engine, Music Notation (Verovio), MIDI/MusicXML Import & Export, Revision History, and future AI-assisted editing all consume and produce `MusicIrScoreDocument` (`1.0.0`).
2. **Total Decoupling:** `@mis/music-ir` has **zero runtime dependencies** and never imports React, Next.js, NestJS, Prisma, Spotify Basic Pitch, or any Python runtime.
3. **Zero Fabricated Musical Data:** Nullable attributes (`velocity`, `release_velocity`, `confidence`, `hand`, `staff`, `voice`) and `control_events` (e.g., sustain pedal CC64) are NEVER invented when an upstream AI model does not output them.
4. **Immutable Provenance & History:** Original `TranscriptionResult` rows in `transcription_outputs` and committed `score_revisions` rows are cryptographically hashed (SHA-256) and immutable at the PostgreSQL trigger and role-privilege layers.

---

## 2. Canonical Schema v1.0.0 Structure

### 2.1 Score Document (`MusicIrScoreDocument`)
| Field | Type | Constraints / Semantics |
| :--- | :--- | :--- |
| `score_id`, `workspace_id`, `project_id` | `string` (UUID) | Server-authoritative tenant & project lineage (client values never trusted on write). |
| `title` | `string` | Non-empty score title (`1..200` chars). |
| `schema_version` | `"1.0.0"` | Strict semver tag; checked prior to semantic validation and supported by `migrateMusicIrDocument`. |
| `revision_id`, `parent_revision_id` | `string \| null` | Immutable revision identity and linear parent pointer (`null` on Revision #1). |
| `ppq` | `integer` | Pulses Per Quarter note (`24..15360`, default **`480`**). |
| `duration_ticks`, `duration_seconds` | `integer`, `number` | Musical timeline upper bound (`>= max note/control end tick`) and piecewise-integrated seconds. |
| `tempo_map` | `MusicIrTempoEvent[]` | Non-empty, starts at `tick: 0`, strictly ascending ticks, `bpm` in `10..999`. |
| `time_signature_map` | `MusicIrTimeSignatureEvent[]` | Non-empty, starts at `tick: 0`, strictly ascending ticks, `numerator: 1..64`, `denominator ∈ {1,2,4,8,16,32,64}`. |
| `key_signature_map` | `MusicIrKeySignatureEvent[]` | Strictly ascending ticks, `fifths: -7..+7`, `mode: "major" \| "minor"`. |
| `tracks` | `MusicIrTrack[]` | Piano-first (`instrument_type: "piano"`, GM program `0`, channel `0`), extensible union. |
| `metadata` | `MusicIrScoreMetadata` | Optional composer, arranger, copyright, notes, tags, extra. |
| `source_provenance` | `MusicIrSourceProvenance \| null` | End-to-end linkage to `transcription_job_id`, `transcription_output_sha256`, `provider_id`, `model_id`, `model_version`, `preprocessing_profile_id/version`, `source_audio_sha256`, `processed_audio_sha256`, `conversion_warnings`. |
| `created_at`, `updated_at` | ISO-8601 `string` | UTC timestamps. |

### 2.2 Track, Note Event & Control Events
- **Track (`MusicIrTrack`):** `track_id` (unique across score), `name`, `instrument_type`, `instrument_program` (`0..127`), `channel` (`0..15`), `volume` (`0..1`), `pan` (`-1..+1`), `mute`, `solo`, `notes[]`, `control_events[]`.
- **Note Event (`MusicIrNoteEvent`):** `note_id` (globally unique across all tracks in the score), `pitch_midi` (`0..127`; piano `21..108`), `onset_ticks` (`>= 0` integer), `duration_ticks` (`>= 1` integer), `onset_seconds` (`number | null`), `duration_seconds` (`number | null`), `velocity` (`1..127 | null`), `release_velocity` (`0..127 | null`), `confidence` (`0..1 | null`), `source_note_id` (`string | null`), `source_segment_id` (`string | null`), optional `hand`, `staff`, `voice`, `articulations`, `metadata`. Sorted deterministically by `(onset_ticks ASC, pitch_midi ASC, duration_ticks ASC, note_id ASC)`.
- **Control Events (`MusicIrControlEvent`):** `event_id` (unique), `type` (`sustain_pedal` CC64, `volume` CC7, `expression` CC11, `pitch_bend` `-8192..8191`, extensible `midi_cc` with `controller_number` `0..127`), `tick` (`>= 0` integer), `value`, cached `time_seconds`, `source`, `metadata`.

---

## 3. Coordinate & Precision Rules ([timeline.ts](file:///d:/music/packages/music-ir/src/timeline.ts))

1. **Canonical Time Source:** Integer musical **ticks** at explicit `ppq` (default **`480` PPQ**). `480` cleanly divides straight subdivisions (quarter, 8th, 16th, 32nd, 64th) AND tuplets (triplets `160`, sextuplets `80`, quintuplets `96`), avoiding cumulative floating-point drift across repeated piano-roll edits.
2. **Multi-Tempo Integration:** `ticksToSeconds` and `secondsToTicks` integrate piecewise across the full `tempo_map` (never assuming a single constant BPM).
3. **Rounding & Minimum Duration Policy:**
   - `secondsToTicks` rounds deterministically using half-away-from-zero (`Math.round` on non-negative values). At `120 BPM` / `480 PPQ`, 1 tick = `1.04167 ms`, bounding quantization error to `<= 0.52 ms`.
   - `secondsRangeToTickRange` enforces `duration_ticks >= 1` for every positive-duration note so ultra-short grace notes never collapse to zero; any clamping is reported in `conversion_warnings`.
   - Integer tick → seconds → tick round-trips are exact identities (`secondsToTicks(ticksToSeconds(t)) === t`).
4. **Measures & Crossing Bars:** `getBarBeatPosition` and `splitNoteAcrossMeasures` integrate piecewise across `time_signature_map` (including mid-piece changes like `4/4 → 3/4 → 6/8`) and emit exact per-bar slices with `tiedToNext` / `tiedFromPrevious` flags.

---

## 4. Three-Layer Validation Framework ([validators.ts](file:///d:/music/packages/music-ir/src/validators.ts))

| Layer | Function | Enforced Checks |
| :--- | :--- | :--- |
| **1. Structural** | `validateMusicIrStructural` | Object shape, byte-size ceiling (`DOCUMENT_TOO_LARGE`), `schema_version` (`UNSUPPORTED_SCHEMA_VERSION`), finite numbers (rejects `NaN`/`Infinity`), integer ticks, valid enums, ISO-8601 timestamps. |
| **2. Semantic** | `validateMusicIrSemantic` | `ppq` (`24..15360`), `pitch_midi` (`0..127`), `duration_ticks > 0`, valid & unique `note_id` / `track_id` / `event_id` across entire score, `tempo_map` & `time_signature_map` starting at tick `0` strictly ascending, valid power-of-two denominators, valid control event ranges, deterministic note/control ordering, and timeline bounds (`onset + duration <= duration_ticks`). |
| **3. Business** | `validateMusicIrBusiness` | Authoritative `workspace_id` / `project_id` / `score_id` match, track/note ceilings (`maxTracksPerScore`, `maxNotesPerScore`), optional `enforcePianoOnly`, and mandatory AI provenance fields when `source_type === 'AI_TRANSCRIPTION'`. |

- **Pre-Serialization Guard:** `serializeMusicIr` ALWAYS runs full 3-layer validation before producing deterministic lexicographically sorted canonical JSON (`canonicalizeJson`).
- **Pre-Parse Guard:** `deserializeMusicIr` checks UTF-8 byte length BEFORE `JSON.parse`, optionally runs forward migrations (`migrateMusicIrDocument`), and enforces full 3-layer validation.

---

## 5. Transcription Conversion & Immutable Revision History

### 5.1 `TranscriptionResult → MusicIR` ([converter.ts](file:///d:/music/packages/music-ir/src/converter.ts))
- Pure, non-mutating conversion preserving `source_note_id`, `source_segment_id`, `pitch_midi`, onset/offset/duration, `confidence`, and full provenance (`transcription_job_id`, `transcription_output_sha256`, `provider_id`, `model_id`, `model_version`, `preprocessing_profile_id/version`, `source_audio_sha256`, `processed_audio_sha256`).
- Explicitly leaves `velocity: null` and `control_events: []` when the transcription model does not provide them, recording explicit warnings (`VELOCITY_NOT_PROVIDED_BY_TRANSCRIPTION`, `PEDAL_EVENTS_NOT_PROVIDED_BY_TRANSCRIPTION`, `DEFAULT_TEMPO_ASSUMED`, `DEFAULT_TIME_SIGNATURE_ASSUMED`).
- When a future model outputs real `pedal_events`, maps sustain pedal directly into CC64 on/off control events.

### 5.2 Immutable Revisions, Optimistic Concurrency & Structured Diff ([revision-diff.ts](file:///d:/music/packages/music-ir/src/revision-diff.ts), [`@mis/music-diff`](file:///d:/music/packages/music-diff/src/index.ts))
- **Immutability & Projection (Migration `0011` + `0012`):** `transcription_outputs`, `score_revisions`, and `score_metadata` are all protected by PostgreSQL `BEFORE UPDATE` triggers (`mis_prevent_append_only_mutation()`) AND `REVOKE UPDATE, DELETE ... FROM mis_app`. Migration `0012` adds `score_revisions.document_source_type VARCHAR(32)` (preserving the `ScoreRevisionSource` enum untouched) and `idx_score_revisions_ws_score_revnum_desc`, while `ScoreRevisionStorageService` writes `score_metadata` rows atomically alongside each revision so `GET /revisions` returns scalar-only paginated metadata (author display name, initial tempo/meter, parent & restored-from numbers, `MIDI_IMPORT` provenance) without reading inline JSON blobs or S3 objects.
- **Optimistic Concurrency:** Every revision edit (`POST /api/v1/workspaces/:wsId/scores/:scoreId/revisions`) requires `expectedParentRevisionId` (plus optional `expectedVersion`) verified under `SELECT ... FROM scores WHERE id = $1 AND workspace_id = $2 FOR UPDATE`. Stale concurrent writers fail atomically with `409 OPTIMISTIC_CONCURRENCY_CONFLICT` and zero partial writes.
- **Non-Destructive Restore:** `POST .../revisions/:revisionId/restore` NEVER overwrites history — it checks `409 PROJECT_NOT_ACTIVE`, then `409 REVISION_ALREADY_CURRENT`, then `expectedParentRevisionId` / `expectedVersion` concurrency, and appends a new head revision (`source = RESTORE`, `parent_revision_id = currentHead`, `restored_from_revision_id = targetRevisionId`) plus a `SCORE_REVISION_RESTORED` audit log entry.
- **Structured Diff:**
  - **Legacy default (`GET .../revisions/diff`, `diffMusicIrRevisions`):** Reports all 9 required change classes by `note_id` (`note_added`, `note_removed`, `pitch_changed`, `onset_changed`, `duration_changed`, `velocity_changed`, `track_changed`, `tempo_changed`, `time_signature_changed`).
  - **Multi-stage diff (`GET .../revisions/diff?format=structured` & client `@mis/music-diff`, [ADR-017](file:///d:/music/docs/architecture/ADR-017-REVISION-HISTORY-DIFF-AND-RESTORE.md)):** Pure, zero-dependency diff engine with lineage-aware 5-stage note matching (`note_id`, `exact_musical`, `same_onset_musical`, conservative `tolerant_musical` `<= 16` ticks, `cross_track_exact`), release velocity, key signature & control event diffs (`CC64`/`CC7`/`CC11`/`midi_cc`/`pitch_bend`), `BigInt` PPQ normalization, pagination, and `O(log M + K)` viewport-culled overlay indexing.

---

## 6. MIDI & MusicXML Compatibility Status Matrix

> **Scope Note (Updated Phase 06.3):** Standard MIDI File (SMF Format 0 & 1) binary import and export are **implemented and automated-verified** in [`@mis/midi-io`](file:///d:/music/packages/midi-io/src/index.ts) ([ADR-016](file:///d:/music/docs/architecture/ADR-016-MIDI-IMPORT-EXPORT-INTEROPERABILITY.md)) with zero schema changes to Music IR v1.0.0. Import/export is **not lossless** (every operation emits a 5-category `MidiFidelityReport`); SMF Format 2 and SMPTE time division are explicitly rejected. MusicXML 4.0 and Verovio notation export remain **planned** and are not implemented in Phase 06.3.

| Musical Feature | Standard MIDI File (SMF 0/1) — `@mis/midi-io` | MusicXML 4.0 Mapping *(Planned)* | Music IR v1.0.0 Status | Notes / Limitations |
| :--- | :--- | :--- | :--- | :--- |
| **Resolution / Timing** | **Implemented** — Metrical PPQ (`1..32767` in, `24..15360` out, default `480`) via `BigInt` half-up scaling; SMPTE rejected | `<divisions>` per measure (`480`) | **Supported** (`ppq: 480`, integer ticks) | Non-divisible PPQ ratios incur `±0.5` target-tick rounding (reported `converted`). |
| **Tempo Events** | **Implemented** — Meta `0x51` (24-bit µs/quarter); tick `0` defaults to `120 BPM` if absent | `<sound tempo="..."/>` + `<direction>` | **Supported** (`tempo_map[]`, `10..999` BPM) | Out-of-range BPM clamped; `0x51` 24-bit integer rounding `<= ±0.5 µs/quarter`; no gradual ramps yet. |
| **Time Signatures** | **Implemented** — Meta `0x58` (`num`, `log2(den)`); tick `0` defaults to `4/4` if absent | `<attributes><time><beats>/<beat-type>` | **Supported** (`time_signature_map[]`) | `cc`/`bb` metronome & 32nd-note bytes dropped on import & defaulted (`24, 8`) on export; `num > 64` or `den > 64` dropped. |
| **Key Signatures** | **Implemented** — Meta `0x59` (`fifths -7..+7`, `major\|minor`) | `<attributes><key><fifths>/<mode>` | **Supported** (`key_signature_map[]`) | Invalid values rejected (`MALFORMED_META_EVENT`). |
| **Tracks, Channels, Programs** | **Implemented** — SMF Format 1 (Track 0 conductor + 1 `MTrk`/track) & Format 0; `0xC0` Program Change; `0x03` Track Name; `0x02` Copyright | `<part-list>` / `<score-part>` + `<midi-instrument>` | **Supported** (`track_id`, scalar `channel`, `instrument_program`, `volume`, `pan`) | Multi-channel tracks split into `(track, channel)` (`converted`); mid-track `0xC0` dropped; missing `0xC0` defaults to `instrument_type: 'other'` (never guessed). |
| **Note-On / Note-Off** | **Implemented** — `0x90` / `0x80` / `0x90 vel=0`; FIFO pairing per `(track, channel, pitch)`; running status | `<note><pitch>` + quantized `<duration>` + `<type>` | **Supported** (integer ticks, `duration_ticks >= 1`) | Unclosed notes close at EOT (or drop per policy); zero-duration clamped to `1` tick (or drop). Same-tick Note Off emitted before Note On. |
| **Velocity & Release Velocity** | **Implemented** — `velocity: 1..127` preserved; `null → 80` at export boundary only (`defaulted`); `release_velocity: null` via `0x9n vel=0`, `0..127` via `0x8n` | `<dynamics>` / `<sound dynamics="..."/>` | **Supported (nullable)** — never fabricated in IR | Source Music IR is never mutated on export. |
| **Sustain Pedal & CCs** | **Implemented** — CC64 (`sustain_pedal`, OFF before ON at same tick), CC7 (`volume`), CC11 (`expression`), generic `midi_cc`, Pitch Bend (`0xE0`) | `<direction><pedal type="start/stop"/>` | **Supported** (`control_events[]`) | Poly Aftertouch (`0xAn`), Channel Pressure (`0xDn`), and SysEx (`0xF0`/`0xF7`) are unsupported and reported. |
| **Measures & Bar-Crossing Ties** | Not required by SMF | `<measure>` containers + `<tie type="start/stop"/>` | **Timeline-Ready** (`splitNoteAcrossMeasures`) | Quantized notation rest insertion & explicit spelling deferred to MusicXML phase. |
| **Piano Clefs, Grand Staff, Voices & IDs** | Not stored in SMF (`note_id`, `confidence`, `source_provenance`, `hand`, `staff`, `voice`, `articulations`, `metadata` reported `dropped` on export) | `<staves>2</staves>`, treble/bass `<clef>`, `<staff>1/2`, `<voice>` | **Optional v1 hints** on `MusicIrNoteEvent` | Never inferred automatically on MIDI import; re-import assigns deterministic IDs (`t{t}_n{i}`). |

---

## 7. Security Review (Phase 05.4)

| Control | Implementation & Verification |
| :--- | :--- |
| **Multi-Tenant RLS Isolation** | `scores`, `score_revisions`, and `transcription_outputs` enforce `FORCE ROW LEVEL SECURITY` (`workspace_id = current_tenant_workspace_id()`) and composite tenant FKs `(score_id, workspace_id)`, `(restored_from_revision_id, workspace_id)`, `(source_transcription_job_id, workspace_id)`. |
| **Project-Level RBAC** | Every `/api/v1/workspaces/:workspaceId/scores*` endpoint enforces `AuthGuard`, server-verified workspace membership, AND `assertProjectPermission` (`project.read` for reads/diffs; `project.update` for score creation, transcription conversion, revision writes, and restores — Workspace `VIEWER` cannot mutate scores). |
| **Immutable Original Transcription Results** | Migration `0011` adds `trg_transcription_outputs_immutable` (`BEFORE UPDATE`) + `REVOKE UPDATE, DELETE ON transcription_outputs FROM mis_app` + cryptographic SHA-256 verification before converting to Music IR. |
| **Immutable Revision History** | `trg_score_revisions_immutable` (`BEFORE UPDATE`) + `REVOKE UPDATE, DELETE ON score_revisions FROM mis_app`; restore appends a new revision rather than mutating prior rows. |
| **Zero Trust of Client Music IR** | Server ignores/overwrites client-provided `workspace_id`, `project_id`, `score_id`, `revision_id`, `parent_revision_id` with authoritative context, validates all 3 layers before serialization, and rejects payloads exceeding `MUSIC_IR_MAX_DOCUMENT_BYTES` (`413`). |
| **Object Storage Integrity & Isolation** | Large revisions (`> MUSIC_IR_INLINE_MAX_BYTES`) use deterministic keys `workspaces/<wsId>/scores/<scoreId>/revisions/<revId>.music-ir.v1.json`, write-verify-commit streaming SHA-256 verification before DB commit, prefix-containment check on read, and constant-time SHA-256 re-verification (`timingSafeEqual`) on every load. |
| **Optimistic Concurrency** | `SELECT ... FOR UPDATE` on `scores` combined with `expectedParentRevisionId` + `scores.version` + PostgreSQL `UNIQUE(score_id, revision_number)` guarantees atomic conflict rejection (`409 OPTIMISTIC_CONCURRENCY_CONFLICT`) under concurrent writers. |
