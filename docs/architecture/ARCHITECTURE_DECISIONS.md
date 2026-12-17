# Architecture Decision Records (ADRs) — Music Intelligence Studio

This document captures key architectural and technology decisions, their rationale, verified compatibility notes, and open decisions with options and trade-offs.

---

## ADR-001: Modular Monolith for Core Backend (`apps/api`)
- **Status:** Accepted
- **Context:** The platform spans 11 business domains (IAM, Workspaces, Projects, Media, Music, Transcription, AI Integration, Billing/Credits, Subscriptions, Notifications, Audit).
- **Decision:** Build the main backend as a single **NestJS Modular Monolith** with strict domain module boundaries and zero cross-module database table access.
- **Rationale:** Enables ACID transactions across tightly coupled operations (e.g., credit reservation + job creation + outbox insertion), minimizes network hops and operational overhead, and retains extraction readiness via clean service interfaces.
- **Trade-offs:** Requires disciplined code review and lint boundary enforcement so modules do not become a "big ball of mud."

---

## ADR-002: Independent Python FastAPI Service for AI Transcription (`services/ai-transcription`)
- **Status:** Accepted
- **Context:** Audio DSP (FFmpeg, Librosa) and ML inference (Spotify Basic Pitch, future PyTorch/ONNX piano models) are CPU/GPU-intensive and rely on the Python scientific ecosystem.
- **Decision:** Run AI inference as an independent **Python FastAPI** service communicating with `apps/api` workers over an authenticated internal contract, using an extensible **Model Provider Interface**.
- **Rationale:** Isolates heavy ML runtimes, allows independent horizontal/GPU scaling, prevents blocking the Node.js event loop, and decouples product logic from any single ML model.
- **Trade-offs:** Adds one inter-service boundary, requiring versioned schemas, distributed tracing (OpenTelemetry), and strict timeouts/retries.

---

## ADR-003: Transactional Outbox Pattern + BullMQ (Redis Never Sole Source of Truth)
- **Status:** Accepted
- **Context:** Transcription jobs involve financial credit reservations and long-running AI processing. Redis is volatile or eventually persistent and cannot participate in PostgreSQL ACID transactions.
- **Decision:** Persist all job state and outbox events (`outbox_events`) in PostgreSQL within the same transaction as credit reservations. A dedicated Outbox Relay publishes events to **BullMQ (Redis)** for low-latency worker dispatch and retry scheduling.
- **Rationale:** Guarantees at-least-once delivery without dual-write race conditions; if Redis is lost or flushed, pending jobs can be reconstructed and re-dispatched from PostgreSQL.
- **Trade-offs:** Slightly higher implementation complexity and minor relay polling latency (typically 100–500 ms, negligible compared to multi-second AI transcription).

---

## ADR-004: Canonical Music Intermediate Representation (Music IR)
- **Status:** Accepted
- **Context:** The platform must keep sheet music (Verovio), interactive piano roll (Canvas), audio playback (Tone.js), revision history, and exports (MIDI, MusicXML, PDF) perfectly synchronized.
- **Decision:** Define a versioned, canonical **Music IR** package (`@mis/music-ir`) as the single source of truth for musical content, storing revisions as immutable JSON documents (or S3-backed JSON blobs for large scores) linked from PostgreSQL.
- **Rationale:** Eliminates drift between MusicXML engraving quirks and MIDI timing precision; makes undo/redo, piano roll editing, and future AI Music Assistant operations deterministic.
- **Trade-offs:** Requires maintaining converters (`AI Raw -> Music IR`, `Music IR -> MusicXML`, `Music IR -> MIDI`).

---

## ADR-005: Verified Dependency & Runtime Compatibility Strategy (December 2026)
- **Status:** Accepted (Baseline Constraints)
- **Context:** Official package registries and upstream compatibility matrices were verified before pinning foundation constraints.
- **Key Findings & Decisions:**
  1. **Python 3.11 Pinned for AI Service:** Spotify `basic-pitch` officially supports Python 3.7–3.11 and exhibits build/runtime instability on Python 3.12+. Therefore, `services/ai-transcription/Dockerfile` and `pyproject.toml` explicitly pin **Python 3.11**, even when developer workstations run Python 3.12+.
  2. **TypeScript 5.9.x vs 7.x:** While TypeScript 7.x is available, NestJS relies on `experimentalDecorators` and `emitDecoratorMetadata` across Prisma and ecosystem decorators. We default to **TypeScript 5.9.x** for the foundation baseline and will evaluate TypeScript 7.x once NestJS 12 + Prisma 7 decorator emit parity is verified in CI.
  3. **PostgreSQL 17 / 18 Target:** Although PostgreSQL 19 was recently released (Nov 2026), managed cloud offerings (AWS RDS, GCP Cloud SQL, Neon) and WAL archiving tooling (pgBackRest / WAL-G) have highest production maturity on **PostgreSQL 17 LTS / 18**. Local Docker defaults to `postgres:17-alpine`.
  4. **Target Stable Versions for Phase 1 Installation:**
     - Frontend: `next` (`16.x`), `react` (`19.x`), `tailwindcss` (`4.x`), `zustand` (`5.x`), `@tanstack/react-query` (`5.x`), `verovio` (`6.x`), `tone` (`15.x`)
     - Backend: `@nestjs/core` (`12.x`), `prisma` (`7.x`), `bullmq` (`6.x`), `@nestjs/bullmq` (`12.x`), `redis` (`8.x` server)
     - CMS & Tooling: `sanity` (`7.x`), `turbo` (`2.x`), `eslint` (`9.x`/`10.x`), `prettier` (`3.x`), `pnpm` (`12.x`)
     - Python AI: `fastapi` (`0.115+`), `pydantic` (`2.x`), `ruff`, `mypy` (heavy `librosa` + `basic-pitch` isolated in optional `[ml-basic-pitch]` extra).

---

## ADR-006: Independent Admin Dashboard (`apps/admin`)
- **Status:** Accepted
- **Context:** Commercial SaaS admin operations (credit refunds, user suspension, audit inspection, queue ops) carry elevated security risk.
- **Decision:** Deploy `apps/admin` as a separate Next.js application on an isolated subdomain/origin with mandatory MFA, stricter session TTLs, and dedicated admin API routes/guards.
- **Rationale:** Minimizes blast radius, enables IP allowlisting/Zero-Trust access policies independently of the public customer app, and cleanly separates customer UX from internal operations.

---

## ADR-007: Phase 02 Normalized 38-Table Schema, Composite Tenant FKs, and Trigger-Enforced Double-Entry Ledger
- **Status:** Accepted (Phase 02 Implementation)
- **Context:** Phase 01 drafted an initial high-level table list. Phase 02 expanded the schema to 38 normalized relational tables across 8 domains with strict commercial financial and multi-tenant isolation guarantees.
- **Decisions:**
  1. **Composite Tenant Foreign Keys:** All child tenant tables reference parent tenant tables via `(parent_id, workspace_id)` against parent `UNIQUE(id, workspace_id)`, guaranteeing PostgreSQL itself rejects cross-tenant links (`23503`) independently of RLS.
  2. **Trigger-Enforced Double-Entry Credit Ledger:** `credit_transactions` requires balanced paired legs (`WORKSPACE` + `SYSTEM_CONTRA`) verified at `COMMIT` by a `DEFERRABLE INITIALLY DEFERRED` constraint trigger; `credit_accounts` balance columns are trigger-maintained projections that reject direct updates.
  3. **Configurable Hybrid Music IR Threshold:** `MUSIC_IR_INLINE_MAX_BYTES` defaults to `262144` bytes (256 KiB) via environment configuration rather than hardcoding 1 MB, pending production payload benchmarking.
  4. **Pinned Prisma `7.10.1` + `@prisma/adapter-pg`:** Avoided `prisma@8.0.0-rc.43` prerelease on npm `latest` tag; pinned exact versions in `package.json` and committed `pnpm-lock.yaml`.

---

## ADR-008: Phase 05.3 Real Piano Transcription Engine (`basic-pitch-piano-v1`) & Additive Output Contract
- **Status:** Accepted (Initial v1 Baseline — Beta / Pre-Production; Full GA Pending Real Acoustic Piano Evaluation)
- **Full ADR:** [ADR-008-PIANO-TRANSCRIPTION-MODEL-SELECTION.md](file:///d:/music/docs/architecture/ADR-008-PIANO-TRANSCRIPTION-MODEL-SELECTION.md)
- **Research & Benchmark:** [PIANO_TRANSCRIPTION_RESEARCH_AND_BENCHMARK.md](file:///d:/music/docs/PIANO_TRANSCRIPTION_RESEARCH_AND_BENCHMARK.md)
- **Summary:** Selected Apache-2.0 Spotify Basic Pitch ONNX (`nmp.onnx`, 225 KB, zero pickle, CPU-first RTF `0.0077`) with a validation-tuned piano decoder (`melodia_trick=False`, `onset=0.55`, `frame=0.50`, `min_note_ms=65`) and overlapping `SegmentNoteMerger` as MIS's initial real piano baseline (`spotify_basic_pitch/basic-pitch-piano-v1@1.0.0`). Explicitly rejected `CC BY-NC-SA 4.0` weights (Sony hFT-Transformer, MAESTRO-trained checkpoints) and PyTorch pickle artifacts. Enriched `CanonicalTranscriptionResult` v1.0.0 with backwards-compatible additive provenance and note timing fields (`velocity: null`, `is_mock_output: false`) and wired NestJS `preprocessingJobId` with zero model-specific logic in NestJS and zero new DB migrations.

---

## ADR-009: Phase 05.4 Canonical Music IR v1.0.0, Hybrid Storage & Optimistic Revision Concurrency
- **Status:** Accepted (Phase 05.4 Implementation)
- **Full ADR:** [ADR-009-CANONICAL-MUSIC-IR-AND-STORAGE.md](file:///d:/music/docs/architecture/ADR-009-CANONICAL-MUSIC-IR-AND-STORAGE.md)
- **Specification:** [MUSIC_IR_SPECIFICATION.md](file:///d:/music/docs/MUSIC_IR_SPECIFICATION.md)
- **Summary:** Established `@mis/music-ir` (`v1.0.0`) as a zero-dependency standalone TypeScript package using integer musical ticks (`480` PPQ) + piecewise multi-tempo/time-signature timeline integration, 3-layer validation (structural/semantic/business), non-mutating `TranscriptionResult → MusicIR` conversion (never fabricating velocity or pedal events), deterministic canonical JSON serialization, and 9-class note/timeline revision diffs. Selected Hybrid Relational Metadata + Hybrid Snapshot Storage (`INLINE_POSTGRES` JSONB `<= 256 KiB` + write-verify-commit private S3 `OBJECT_STORAGE` `> 256 KiB`), intentionally deferring per-note relational row fan-out. Applied additive Migration `0011` adding durable immutable `transcription_outputs.result_json` (`BEFORE UPDATE` trigger + `REVOKE UPDATE, DELETE FROM mis_app`), `scores.version` optimistic concurrency, and `score_revisions.restored_from_revision_id` + lightweight projections.

---

## ADR-010: Phase 05.5 Piano Playback Engine & Pluggable Web Audio Renderer Architecture
- **Status:** Accepted (Phase 05.5 Foundation — Zero-Asset Web Audio Synth v1; Commercial Sample Renderer Planned for Phase 05.6+)
- **Full ADR:** [ADR-010-PIANO-PLAYBACK-AUDIO-RENDERER.md](file:///d:/music/docs/architecture/ADR-010-PIANO-PLAYBACK-AUDIO-RENDERER.md)
- **Architecture & Scheduler Spec:** [PLAYBACK_ENGINE_ARCHITECTURE.md](file:///d:/music/docs/PLAYBACK_ENGINE_ARCHITECTURE.md), [PLAYBACK_SCHEDULER_SPECIFICATION.md](file:///d:/music/docs/PLAYBACK_SCHEDULER_SPECIFICATION.md)
- **Summary:** Built `@mis/piano-playback` as a UI-independent ESM package consuming Canonical Music IR v1.0.0 directly via a drift-free two-tier Web Audio `LookAheadScheduler` (`AudioContext.currentTime` anchor + bounded `120 ms` look-ahead window + `512` events/window cap + `noteId`-keyed overlapping polyphony + MIDI CC64 sustain pedal + loop wrap + live tempo updates). Selected a pluggable `PianoAudioRenderer` port shipping with zero-asset native `WebAudioPianoSynthesizer` (`64`-voice cap, zero external licensing risk, zero audio asset bloat) and `assertSafeAudioAssetUrl` allowlist enforcement for future CDN-hosted commercial piano sample renderers, intentionally deferring SoundFonts/Tone.Transport/AudioWorklet.

---

## ADR-011: Phase 05.6–05.7 Acoustic Piano Sample Renderer, Dual-Codec Salamander V3 Pipeline, Caching & Fallback
- **Status:** Accepted (`Foundation Complete` — Real Yamaha C5 Opus/AAC Packs & Manifests Verified; Holding `Beta Ready` Pending Human Listening QA, Live Public CDN & Physical Safari/Mobile Device QA)
- **Full ADR:** [ADR-011-ACOUSTIC-PIANO-SAMPLE-RENDERER.md](file:///d:/music/docs/architecture/ADR-011-ACOUSTIC-PIANO-SAMPLE-RENDERER.md)
- **Phase 05.6–05.7 Docs:** [ACOUSTIC_PIANO_RENDERER_ARCHITECTURE.md](file:///d:/music/docs/ACOUSTIC_PIANO_RENDERER_ARCHITECTURE.md), [PIANO_SAMPLE_ASSET_POLICY.md](file:///d:/music/docs/PIANO_SAMPLE_ASSET_POLICY.md), [PIANO_SAMPLE_MANIFEST_SPECIFICATION.md](file:///d:/music/docs/PIANO_SAMPLE_MANIFEST_SPECIFICATION.md), [PIANO_SAMPLE_LICENSE_AUDIT.md](file:///d:/music/docs/PIANO_SAMPLE_LICENSE_AUDIT.md), [PIANO_SAMPLE_TRANSCODING_PIPELINE.md](file:///d:/music/docs/PIANO_SAMPLE_TRANSCODING_PIPELINE.md), [PIANO_SAMPLE_CDN_DEPLOYMENT.md](file:///d:/music/docs/PIANO_SAMPLE_CDN_DEPLOYMENT.md), [PIANO_ACOUSTIC_LISTENING_EVALUATION.md](file:///d:/music/docs/PIANO_ACOUSTIC_LISTENING_EVALUATION.md), [PIANO_SAMPLE_PERFORMANCE_REPORT.md](file:///d:/music/docs/PIANO_SAMPLE_PERFORMANCE_REPORT.md)
- **Summary:** Implemented `SamplePianoRenderer`, `PianoSampleManifest` (with `expiresAt`), `PianoSampleLoader`, `PianoSampleCache`, `PianoVoiceManager`, `PianoSampleSchedulerAdapter`, `BrowserCacheApiSampleStorage`, and dual-codec `selectCompatibleSampleManifest` inside `@mis/piano-playback/samples` with zero changes to Canonical Music IR v1.0.0 or `LookAheadScheduler`. Audited verbatim CC-BY-3.0 `Salamander Grand Piano V3` (`3382bf9496bba2486f5ab0de55a264d1dfc38404`), transcoded 90 real 48 kHz/24-bit Yamaha C5 FLACs (`132.06 MiB`) into dual Opus (`15.05 MiB`) and M4A/AAC (`19.31 MiB`) packs without destructive per-file normalization (`<= 0.01 dB` drift), committed SHA-256 manifests, added user-facing CC-BY-3.0 attribution UI (`apps/web` footer + `/credits`), verified Chromium dual-codec decoding, `457 MiB` real PCM memory behavior (`23.79 MiB <= 24 MiB` mobile LRU cap), and exported 12 stereo 48 kHz WAV renders for human listening QA.

---

## ADR-012: Phase 06.1 Piano Roll Rendering, Spatial Indexing & Immutable Command Architecture
- **Status:** Accepted (Phase 06.1 Foundation — NOT Production-Ready Pending Full-Stack E2E & Physical Device QA)
- **Full ADR:** [ADR-012-PIANO-ROLL-RENDERING-AND-EDITING.md](file:///d:/music/docs/architecture/ADR-012-PIANO-ROLL-RENDERING-AND-EDITING.md)
- **Phase 06.1 Docs:** [PIANO_ROLL_ARCHITECTURE.md](file:///d:/music/docs/PIANO_ROLL_ARCHITECTURE.md), [PIANO_ROLL_INTERACTION_DESIGN.md](file:///d:/music/docs/PIANO_ROLL_INTERACTION_DESIGN.md), [PIANO_ROLL_PERFORMANCE_REPORT.md](file:///d:/music/docs/PIANO_ROLL_PERFORMANCE_REPORT.md), [PIANO_ROLL_TEST_REPORT.md](file:///d:/music/docs/PIANO_ROLL_TEST_REPORT.md), [PIANO_ROLL_IMPLEMENTATION_REPORT.md](file:///d:/music/docs/PIANO_ROLL_IMPLEMENTATION_REPORT.md)
- **Summary:** Built standalone UI-independent `@mis/piano-roll` package directly over Canonical Music IR v1.0.0 and `@mis/piano-playback` (`0` changes to Music IR, Playback Scheduler, or backend API). Selected a 5-Canvas layered HTML5 Canvas 2D renderer (`grid`, `notes`, `overlay`, `keyboard`, `ruler`) with dirty flags (`0` note-layer redraws across 60 playhead frames on 50,000 notes), `prefixMaxEnd` `O(log N + K)` `NoteSpatialIndex`, immutable reversible `PianoRollCommand` pattern with bounded `CommandHistory`, SPN `C4 = MIDI 60` octave convention, and thin React shell wired into `apps/web` reusing existing Phase 05.4 `ScoresController` optimistic-concurrency revision APIs.

---

## ADR-013: Phase 06.1.1 Music IR Payload Size Limits, Route-Scoped Body Parsing & Future Compression
- **Status:** Accepted (Phase 06.1.1 Hardening — Keeps `10 MiB` Canonical Ceiling; Defers Compression Extension to Phase 06.3+)
- **Full ADR:** [ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md](file:///d:/music/docs/architecture/ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md)
- **Hardening & Benchmark Reports:** [PIANO_ROLL_PERSISTENCE_HARDENING_REPORT.md](file:///d:/music/docs/PIANO_ROLL_PERSISTENCE_HARDENING_REPORT.md), [PIANO_ROLL_PERFORMANCE_REPORT.md](file:///d:/music/docs/PIANO_ROLL_PERFORMANCE_REPORT.md)
- **Summary:** Audited all 5 layers of the Music IR persistence path (Music IR validator `10 MiB`, Express 5 HTTP parser default `100 KiB`, unconfigured ingress gateway, PostgreSQL `256 KiB` inline threshold, and S3/RustFS `5 GiB` `PutObject`). Discovered and fixed the accidental `100 KiB` (~430 notes) Express cap via a route-scoped JSON parser (`10 MiB + 64 KiB` envelope headroom) strictly on score write `POST` routes executed **after** signed double-submit CSRF validation, while retaining `100 KiB` everywhere else. Kept `MAX_MUSIC_IR_DOCUMENT_BYTES = 10 MiB` (~40,000–44,000 notes) as the published ceiling instead of silently raising it or inventing a custom compact schema, and proved standard `gzip` compresses 50k-note canonical JSON `16–17.24×` (`11.31 MiB` → `0.66–0.71 MiB`) as the recommended future lossless path if 50k–250k scores are needed.

---

## ADR-014: Phase 06.2 Piano Roll Musical Expression Lanes, `velocity: null` Policy & Shared-Engine Keyboard Audition
- **Status:** Accepted (Phase 06.2 Implementation — Automated-Verified; **NOT** Production-Ready Pending Physical Device QA & Live CDN Sample Qualification)
- **Full ADR:** [ADR-014-PIANO-ROLL-EXPRESSION-AND-AUDITION.md](file:///d:/music/docs/architecture/ADR-014-PIANO-ROLL-EXPRESSION-AND-AUDITION.md)
- **Phase 06.2 Reports:** [PIANO_ROLL_EXPRESSION_ARCHITECTURE.md](file:///d:/music/docs/PIANO_ROLL_EXPRESSION_ARCHITECTURE.md), [PIANO_ROLL_VELOCITY_LANE_REPORT.md](file:///d:/music/docs/PIANO_ROLL_VELOCITY_LANE_REPORT.md), [PIANO_ROLL_CC64_REPORT.md](file:///d:/music/docs/PIANO_ROLL_CC64_REPORT.md), [PIANO_ROLL_AUDITION_REPORT.md](file:///d:/music/docs/PIANO_ROLL_AUDITION_REPORT.md), [PHASE_06_2_ACCEPTANCE_REPORT.md](file:///d:/music/docs/PHASE_06_2_ACCEPTANCE_REPORT.md)
- **Summary:** Added Velocity Lane, Sustain Pedal (CC64) Lane, and 88-key Piano Keyboard Audition directly over Canonical Music IR v1.0.0 (`0` lines changed in `@mis/music-ir` or `apps/api`; `10 MiB` ceiling retained). Enforced strict `velocity: null` preservation (dashed stem + hollow diamond; `defaultNewNoteVelocity = null` opt-in creation selector; mixed relative drag leaves `null` AI notes untouched), selective dirty-flag 7-canvas rendering with GPU-composited CSS `translate3d` lane playheads (`0` velocity/CC64 redraws during playback), `O(K log N)` in-place `NoteSpatialIndex` velocity updates, `ControlEventIndex`, canonical same-tick CC64 OFF-before-ON re-pedaling + stuck-pedal lifecycle fixes in `@mis/piano-playback`, and `PianoAuditionController` sharing the single `AudioClockPort` and `PianoAudioRenderer` (`window.__audioCtxCount === 1`, zero second scheduler, token-guarded async `resume()`).

---

## ADR-015: Phase 06.2.1 Partitioned Playback/Audition Voice Ownership, Idempotent `resetControllers()` & Sample Fallback Safety
- **Status:** Accepted (Phase 06.2.1 Hardening — **`AUTOMATED VERIFIED`**; **NOT** Beta/Production Ready Pending Physical Device QA, Human Listening Sign-Off & Production Sample CDN)
- **Full ADR:** [ADR-015-PLAYBACK-AUDITION-VOICE-ISOLATION-AND-CC-RESET.md](file:///d:/music/docs/architecture/ADR-015-PLAYBACK-AUDITION-VOICE-ISOLATION-AND-CC-RESET.md)
- **Summary:** Hardened the shared single-`AudioContext` renderer contract without changing `@mis/music-ir` or `apps/api`. Partitioned voice ownership via `VoiceOwner` (`'playback' | 'audition'`), collision-proof `${owner}:${noteId}` keys, separate bounded polyphony pools (`maxPolyphony = 64` for playback, `maxAuditionPolyphony = 16` for audition — strictly intra-owner stealing, plus `SustainPedalController.remove()` on steal), isolated playback CC64 sustain, and scoped `allNotesOff(t, { owner })`. Added idempotent `resetControllers()` (MIDI CC 121: CC64 OFF, CC7/CC11 `1.0`) invoked explicitly by `LookAheadScheduler` (with CC64=`0` fallback for custom renderers) so `allNotesOff` is never assumed to clear CC64. Aligned `PianoSampleSchedulerAdapter` preload velocity with `engine.getVelocityPolicy()`, fixed `NaN` velocity policy guarding and audition `velocitySource: 'renderer_default'`, eliminated cross-backend double notes/stuck voices in `SamplePianoRenderer`, added mid-pedal lazy fallback sync, explicit `CODEC_UNSUPPORTED` / `failureCategory` / `rendererKind` diagnostics, `SAMPLE_SIZE_LIMIT_EXCEEDED` on cache overflow, and URL/token redaction in error strings.

---

## ADR-016: Phase 06.3 Standard MIDI File (SMF 0/1) Interoperability, Zero-Dependency Engine & Fidelity Reporting
- **Status:** Accepted (Phase 06.3 — **`AUTOMATED VERIFIED`**; **NOT** Lossless & **NOT** Production Ready Pending External DAW Interop QA & Physical Cross-Browser QA)
- **Full ADR:** [ADR-016-MIDI-IMPORT-EXPORT-INTEROPERABILITY.md](file:///d:/music/docs/architecture/ADR-016-MIDI-IMPORT-EXPORT-INTEROPERABILITY.md)
- **Summary:** Built standalone, UI-independent, zero-external-dependency `@mis/midi-io` (`packages/midi-io`) implementing strict bounds-checked SMF Format 0 & 1 parsing/encoding and Canonical Music IR v1.0.0 import/export (`0` changes to `@mis/music-ir`, `@mis/piano-playback`, `apps/api`, or Prisma schema). Chose a custom `Uint8Array`/`DataView`/`BigInt` engine over `@tonejs/midi` / `midi-file` for strict pre-allocation DoS bounds (`DEFAULT_MIDI_LIMITS`), SMF 1.0 running-status clearing after Meta/SysEx, exact `BigInt` rational PPQ scaling (zero float drift), deterministic same-tick ordering (`CC64 OFF` before `ON`, `Note Off` before `Note On`), unset `release_velocity: null` encoding via `0x9n vel=0`, export-boundary `velocity: null → 80` fallback without mutating Music IR, honest instrument mapping (no guessing when Program Change is absent; multi-channel tracks split into scalar-channel `MusicIrTrack`s), and 5-category `MidiFidelityReport` (`preserved`/`converted`/`unsupported`/`dropped`/`defaulted`). Integrated off-main-thread Web Worker import preview + confirm modal (persisting a new immutable revision with HTTP `409` optimistic concurrency; hidden for `VIEWER`) and local-only Blob export modal into `PianoRollWorkspace`, and fixed `expression-inspector-bar` to a fixed single-line `h-9` height to eliminate mid-drag lane layout shift.

## ADR-017: Phase 06.4 Revision History, Deterministic Score Diff Engine & Safe Restore Workflow
- **Status:** Accepted (Phase 06.4 — **`AUTOMATED VERIFIED`**; **NOT** Production Ready Pending Physical Cross-Browser/Device QA, External DAW MIDI QA, 40k-Note Live Browser E2E, Human Listening Sign-Off, Production CDN & Ingress Config)
- **Full ADR:** [ADR-017-REVISION-HISTORY-DIFF-AND-RESTORE.md](file:///d:/music/docs/architecture/ADR-017-REVISION-HISTORY-DIFF-AND-RESTORE.md)
- **Summary:** Applied strictly additive Migration `0012` without modifying the `ScoreRevisionSource` enum: added `score_revisions.document_source_type` (`VARCHAR(32)`), covering index `idx_score_revisions_ws_score_revnum_desc`, and `trg_score_metadata_immutable` + `REVOKE UPDATE, DELETE ON score_metadata FROM mis_app`. Rewrote `ScoreService.listRevisions()` to parameterized scalar-only keyset pagination (`desc` default, `limit` 25/100, `beforeRevisionNumber`, zero `snapshot_inline_json`/S3 bucket/key/email transfer) backed by `score_metadata` projections. Added standalone, zero-dependency `@mis/music-diff` (`packages/music-diff`) with 5-stage deterministic note matching (`note_id` gated by `detectSameLineage`, `exact_musical`, `same_onset_musical` min-cost for `k <= 6`, conservative `tolerant_musical` `<= 16` ticks, `cross_track_exact`), structural/control-event diffs, `O(log M + K)` viewport-culled overlay index, optional `?format=structured` on `GET /revisions/diff` (preserving legacy default), and factual diff-based auto-summary (`<= 20,000` notes). Built `RevisionHistoryDrawer`, bottom-docked `ScoreDiffPanel` (`reserveRightDrawer` `lg:pr-[420px]`), read-only `ScoreDiffOverlay` (`2,000` rects/frame cap), `music-diff.worker.ts`, bounded LRU revision cache (`8` entries), and `RestoreRevisionModal` with `expectedVersion`, `409 PROJECT_NOT_ACTIVE` → `409 REVISION_ALREADY_CURRENT` → `409 OPTIMISTIC_CONCURRENCY_CONFLICT` ordering, UUID param validation (`400`), and `SCORE_REVISION_RESTORED` audit logging.

---

## Open Decisions (Pending Architectural Sign-Off)

The following decisions are intentionally left open with options and trade-offs rather than being assumed prematurely:

### OPEN-01: Payment Processor (Stripe vs. Paddle / LemonSqueezy)
| Option | Pros | Cons |
| :--- | :--- | :--- |
| **Stripe** (Recommended for custom SaaS billing) | Best-in-class API, metered/credit billing flexibility, mature webhook signing, global scale. | You act as Merchant of Record (must handle VAT/sales tax via Stripe Tax or third party). |
| **Paddle** | Acts as Merchant of Record (handles global VAT/sales tax compliance automatically). | Slightly higher fees and less flexible custom ledger/metered workflows than Stripe. |

### OPEN-02: Primary Cloud & Managed Database Provider (AWS vs. GCP vs. Hybrid)
| Option | Pros | Cons |
| :--- | :--- | :--- |
| **AWS (ECS/EKS + RDS PostgreSQL + S3 Object Lock + ElastiCache)** | Industry-standard S3 Object Lock (WORM), RDS PITR, mature KMS/Secrets Manager, broad compliance. | Higher IAM/networking setup complexity. |
| **GCP (Cloud Run + Cloud SQL + GCS Bucket Lock)** | Simpler container autoscaling (including GPU Cloud Run for AI service), clean IAM. | Slightly different S3-compatibility semantics if using GCS interoperability. |
| **Hybrid (Vercel Web + Managed Cloud API/DB/S3)** | Fast Next.js edge deployment for `apps/web` and `apps/studio`. | Cross-cloud latency and split billing/networking between frontend edge and backend VPC. |

### OPEN-03: PDF Export Generation Location (Client-Side vs. Server-Side Worker)
| Option | Pros | Cons |
| :--- | :--- | :--- |
| **Server-Side Worker (Verovio WASM/CLI -> SVG -> PDF)** | Consistent typography across browsers, durable S3 export caching, auditable export jobs. | Additional worker CPU/memory overhead. |
| **Client-Side Browser Export** | Zero server compute cost. | Inconsistent print margins/fonts across OS/browsers; no server-side archive. |

### OPEN-04: AI Service Invocation Pattern (Synchronous Worker HTTP vs. Async Webhook/Queue)
| Option | Pros | Cons |
| :--- | :--- | :--- |
| **BullMQ Worker -> Python HTTP (with long timeout + heartbeat)** | Simpler initial implementation; BullMQ handles retries, concurrency limits, and backoff cleanly. | Ties up a Node worker slot while waiting on long audio files (mitigated by worker concurrency tuning). |
| **Fully Async Callback / Shared Broker** | Zero idle worker connections during multi-minute GPU jobs. | Requires callback authentication, duplicate delivery handling, and timeout reconciliation. |

### OPEN-05: Music IR Storage Placement (PostgreSQL `JSONB` vs. Private S3 Object)
| Option | Pros | Cons |
| :--- | :--- | :--- |
| **PostgreSQL `JSONB` for initial launch (with S3 offload threshold > 1 MB)** | Atomic ACID revision commits alongside metadata; simple backup/PITR consistency. | Large multi-movement scores with hundreds of revisions could inflate DB size if not tiered to S3. |
| **Always S3 + Metadata Pointer in PostgreSQL** | Keeps PostgreSQL lean and fast regardless of score size. | Requires two-phase write + verification consistency between S3 and PostgreSQL. |
