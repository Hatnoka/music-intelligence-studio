# AI Service Architecture — Music Intelligence Studio (Phase 05.1)

**Status:** Phase 05.1 Architecture & Provider Abstraction Baseline  
**Primary Product Priority:** Piano Audio Transcription (multi-instrument extensible)

---

## 1. Separation of Responsibilities

Music Intelligence Studio strictly separates transactional SaaS orchestration from ML/DSP compute:

| Responsibility | NestJS Modular Monolith (`apps/api`) | Python AI Service (`services/ai-transcription`) |
| :--- | :--- | :--- |
| User Authentication & RBAC | **Owns** (`AuthGuard`, Workspace/Project RBAC) | Never authenticates end users |
| Workspace, Project & Media Ownership | **Owns** (PostgreSQL 17 + `FORCE ROW LEVEL SECURITY` + `mis_app`) | Never queries PostgreSQL or trusts tenant IDs as authz |
| Transcription Job Lifecycle & Credits | **Owns** (`transcription_jobs`, `outbox_events`, future credit hooks) | Stateless/ephemeral execution keyed by `job_id` |
| Audio Processing & Model Loading | Never runs heavy inference | **Owns** (lazy/controlled loading, artifact SHA-256 verification) |
| Model Provider Registry & Capabilities | Queries `/internal/v1/models` | **Owns** (`ModelRegistry`, `TranscriptionProvider` implementations) |
| Canonical Result Normalization | Validates returned result via Zod v4 before committing | **Owns** (validates via Pydantic v2 before marking job `SUCCEEDED`) |

---

## 2. System & Communication Topology

```mermaid
flowchart LR
    Web["Customer Web (Next.js)"]
    API["NestJS API\n(TranscriptionController + TranscriptionService)"]
    PG[("PostgreSQL 17\ntranscription_jobs, outbox_events\n(mis_app + FORCE RLS)")]
    Orch["NestJS Orchestrator\n(Outbox Relay / BullMQ Port)"]
    Client["HttpAiTranscriptionClient\n(HMAC-SHA256 + Zod Contract)"]
    PyAPI["Python FastAPI\n(/internal/v1/* Private Network Only)"]
    Runner["AsyncTranscriptionJobRunner\n(Bounded Semaphore + Idempotency)"]
    Reg["ModelRegistry\n(Lazy Init + SHA-256 Artifact Loader)"]
    Prov["TranscriptionProvider\n(MockPianoProvider / Future ExternalPianoModelAdapter)"]
    S3[("Private S3 Storage\n(Controlled Internal Access)")]

    Web -->|"POST /api/v1/workspaces/:id/transcriptions/jobs"| API
    API -->|"ACID Tx: job + input + outbox"| PG
    Orch -->|"FOR UPDATE SKIP LOCKED"| PG
    Orch --> Client
    Client -->|"Signed POST /internal/v1/transcriptions/jobs -> 202 Accepted"| PyAPI
    PyAPI --> Runner
    Runner --> Reg
    Reg --> Prov
    Prov -.->|"Authorized Audio Reference (Phase 05.2+)"| S3
    Client -->|"Signed GET /internal/v1/transcriptions/jobs/:jobId"| PyAPI
    Orch -->|"FOR UPDATE Terminal Commit"| PG
```

---

## 3. Selected NestJS ↔ Python Communication Model

We evaluated two communication models:
1. **Option A (Rejected) — Python directly consumes NestJS BullMQ/Redis queues:** Creates dual ownership of Redis/BullMQ serialization formats (BullMQ v6 Lua scripts and flow semantics are Node.js-first), forces Redis exposure across compute/GPU VPC boundaries, and creates competing queue state ownership.
2. **Option B (Selected) — PostgreSQL Outbox + NestJS Orchestration → Authenticated Asynchronous Internal Dispatch (`202 Accepted` + Status Sync):**
   - NestJS remains the **single authoritative job & queue control plane** (PostgreSQL `outbox_events` + BullMQ relay + periodic bounded reconciler).
   - NestJS dispatches a versioned, HMAC-SHA256 signed `POST /internal/v1/transcriptions/jobs` (`contract_version: "1.0"`) with a short HTTP timeout (5s).
   - Python **immediately returns `202 Accepted`** without holding HTTP connections open during long inference, and executes inference asynchronously inside `AsyncTranscriptionJobRunner` with bounded concurrency (`asyncio.Semaphore`).
   - NestJS polls `GET /internal/v1/transcriptions/jobs/{job_id}` (or accepts signed callbacks in a future enhancement), validates the canonical result with Zod, and commits under a PostgreSQL `FOR UPDATE` row lock with terminal-state immutability protection.

---

## 4. Architecture Evolution & Resolved Decisions (Phases 05.1 – 05.3)

- **OPEN-AI-01 (Resolved in Phase 05.3 — [ADR-008](file:///d:/music/docs/architecture/ADR-008-PIANO-TRANSCRIPTION-MODEL-SELECTION.md)):** Integrated `BasicPitchPianoProvider` (`spotify_basic_pitch/basic-pitch-piano-v1@1.0.0`, Apache-2.0 `nmp.onnx` via `onnxruntime`, zero pickle, validation-tuned piano decoder + overlapping `SegmentNoteMerger`) behind `ExternalPianoModelAdapter` and `ModelRegistry` with zero model-specific logic in NestJS. Classified honestly as MIS's **Initial v1 Baseline (Beta / Pre-Production)** pending real commercial acoustic grand piano evaluation and future v2 velocity/pedal model integration. See [PIANO_TRANSCRIPTION_RESEARCH_AND_BENCHMARK.md](file:///d:/music/docs/PIANO_TRANSCRIPTION_RESEARCH_AND_BENCHMARK.md).
- **OPEN-AI-02 (Completion Notification Mode):** Phases 05.1–05.3 implement idempotent status polling (`GET /internal/v1/transcriptions/jobs/{job_id}`) plus bounded periodic reconciliation. Signed webhook callbacks from Python → NestJS remain an optional future optimization while keeping polling as the authoritative reconciliation fallback.
- **OPEN-AI-03 (Resolved in Phase 05.1.1 / 05.1.2 — Multi-Replica Ephemeral State, Monotonic Fencing & Metrics Separation):** Python's ephemeral job status, atomic job claim locks, lease heartbeats, and HMAC nonce replay protection are backed by shared Redis (`RedisExecutionStateStore` + `RedisNonceStore`) while PostgreSQL 17 remains the sole authoritative business database. Monotonic `fencing_generation` (anchored to `transcription_jobs.attempt_count`) protects against split-brain stale commits and supports full Redis data-loss recovery strictly from PostgreSQL. Customer metrics (`GET /api/v1/workspaces/:workspaceId/transcriptions/metrics`) are strictly workspace-scoped, while global operational metrics are restricted to `GET /api/v1/admin/transcription-metrics`. See [AI_JOB_RECOVERY.md](file:///d:/music/docs/AI_JOB_RECOVERY.md), [OUTBOX_RELIABILITY.md](file:///d:/music/docs/OUTBOX_RELIABILITY.md), and [AI_OBSERVABILITY.md](file:///d:/music/docs/AI_OBSERVABILITY.md).
- **Phase 05.2 — Model-Independent Audio Ingestion & Preprocessing Pipeline:** Implemented in `services/ai-transcription/app/preprocessing/` and `apps/api/src/modules/audio-preprocessing/` (Migration `0010`: `audio_preprocessing_jobs` with `FORCE ROW LEVEL SECURITY` and composite tenant FK). Reuses the unified `outbox_events` + `TranscriptionOutboxRelayService` BullMQ relay and Redis Lua lease/fencing primitives without introducing a second job system, strictly separated from `TranscriptionProvider`. See [AUDIO_PREPROCESSING_SPEC.md](file:///d:/music/docs/AUDIO_PREPROCESSING_SPEC.md).
- **Phase 05.3 — Preprocessing → Real Piano Transcription Provenance Wiring:** `POST /api/v1/workspaces/:workspaceId/transcriptions/jobs` accepts optional `preprocessingJobId`, verifies workspace/asset ownership and `COMPLETED` state under PostgreSQL RLS, links `transcription_jobs.preprocessing_job_id`, and dispatches verified `derived/` artifact metadata (`processed_storage_bucket`, `processed_storage_key`, `processed_sha256`, `preprocessing_profile_id`, `preprocessing_profile_version`) so `BasicPitchPianoProvider` consumes verified PCM16 22.05 kHz mono audio directly without modifying the immutable original file.
