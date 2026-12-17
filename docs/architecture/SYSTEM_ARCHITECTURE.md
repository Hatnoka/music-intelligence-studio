# System Architecture — Music Intelligence Studio

**Status:** Foundation Baseline  
**Architectural Style:** Domain-Driven Modular Monolith (NestJS) + Independent AI Compute Service (Python FastAPI)

---

## 1. High-Level System Topology

```mermaid
flowchart TB
    subgraph Clients["Client Applications"]
        Web["apps/web\nNext.js Studio UI\n(Canvas Piano Roll + Web Audio + Verovio planned)"]
        Admin["apps/admin\nNext.js Admin Dashboard\n(MFA + Governance)"]
        CMS["apps/studio\nSanity Studio CMS"]
    end

    subgraph Edge["Edge & Ingress"]
        CDN["CDN / WAF / TLS Termination"]
    end

    subgraph Core["Core Platform (Private Network)"]
        API["apps/api\nNestJS Modular Monolith\n(11 Domain Modules)"]
        Outbox["Transactional Outbox Relay\n(Poller / CDC)"]
        Worker["BullMQ Job Workers\n(Orchestration & Exports)"]
        AI["services/ai-transcription\nPython 3.11 FastAPI\n(FFmpeg + Librosa + Model Providers)"]
    end

    subgraph Data["Data & Storage Layer"]
        PG[("PostgreSQL\nPrimary DB + RLS\n+ Outbox + Billing Ledger")]
        Redis[("Redis\nBullMQ Broker & Ephemeral Cache")]
        S3[("Private S3 Object Storage\nVersioned Media & Exports")]
        Backup[("Independent Backup Storage\nWAL Archive + Base Backups\nImmutable Object Lock")]
    end

    subgraph External["External Services"]
        SanityAPI["Sanity Content Lake"]
        Pay["Payment Provider\n(TBD: Stripe / Paddle)"]
        Obs["Sentry + OpenTelemetry"]
    end

    Web --> CDN
    Admin --> CDN
    CDN --> API
    Web -.->|Read-only editorial| SanityAPI
    CMS --> SanityAPI

    Web -.->|Presigned PUT/GET| S3
    API --> PG
    API --> Redis
    API --> S3
    API --> Pay
    Pay -.->|Signed Webhooks| API

    PG --> Outbox
    Outbox --> Redis
    Redis --> Worker
    Worker --> PG
    Worker -->|Authenticated Internal Call| AI
    AI -->|Read Verified Audio| S3
    AI -->|Write Raw/IR Artifacts| S3

    PG -->|Continuous WAL + Base Backups| Backup
    API -.-> Obs
    AI -.-> Obs
    Web -.-> Obs
```

---

## 2. Core Architectural Principles

### 2.1 Modular Monolith First, Extraction-Ready
The NestJS backend (`apps/api`) is structured as a **single deployable modular monolith** with strict domain boundaries. We deliberately avoid premature microservices to eliminate distributed-transaction complexity, operational overhead, and latency during commercial launch.

Each domain module (`apps/api/src/modules/<domain>`) follows strict encapsulation rules:
- Modules communicate via **exported NestJS service interfaces** or **internal domain events**—never by directly querying another module's Prisma tables or internal repositories.
- Shared primitives (`@mis/music-ir`, `@mis/shared-types`) live in workspace packages.
- If a domain (e.g., `billing-credits` or `media`) later requires independent scaling or compliance isolation, its module interface can be replaced with an RPC/event adapter without rewriting callers.

### 2.2 Independent Python AI Service
Audio DSP (FFmpeg, Librosa) and neural network inference (Spotify Basic Pitch, future PyTorch/ONNX piano models) have fundamentally different runtime, memory, CPU/GPU, and dependency lifecycles from the Node.js transactional API. Isolating `services/ai-transcription` as an independent Python FastAPI service enables:
- Pinning **Python 3.11** and native C/ML libraries in dedicated containers.
- Independent horizontal/GPU autoscaling without scaling the transactional API.
- Clean **Model Provider Abstraction** (`TranscriptionProvider` protocol) so Spotify Basic Pitch can be swapped or run alongside newer piano-specialized models (e.g., ByteDance Piano Transcription, MT3, or proprietary fine-tuned models) via configuration.

### 2.3 Canonical Music Intermediate Representation (Music IR)
All music views and exports derive from a single versioned JSON schema (`@mis/music-ir`, `v1.0.0`, `10 MiB` ceiling per [ADR-013](file:///d:/music/docs/architecture/ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md)):
- **AI Service** produces raw note/pedal/tempo events -> normalized into **Music IR** (never fabricating `velocity` or CC64 pedal events when absent).
- **Verovio** *(planned)* renders sheet music by transforming Music IR -> MusicXML/MEI client-side (or server-side for PDF export).
- **Canvas Piano Roll (`@mis/piano-roll`)** renders and edits Music IR v1.0.0 directly via an immutable reversible command pattern (`CommandHistory`), a 7-canvas selective dirty-flag renderer (5 main layers + docked Velocity & CC64 lanes with CSS `translate3d` playheads), and a thin React shell (`apps/web`), syncing immutable revisions back to `apps/api` via optimistic concurrency (`expectedParentRevisionId` + `expectedVersion`, [ADR-012](file:///d:/music/docs/architecture/ADR-012-PIANO-ROLL-RENDERING-AND-EDITING.md), [ADR-014](file:///d:/music/docs/architecture/ADR-014-PIANO-ROLL-EXPRESSION-AND-AUDITION.md)).
- **Piano Playback Engine (`@mis/piano-playback`)** schedules directly from Music IR using a single native Web Audio `LookAheadScheduler` and single `AudioContext` (`Tone.js` deferred per [ADR-010](file:///d:/music/docs/architecture/ADR-010-PIANO-PLAYBACK-AUDIO-RENDERER.md)), backed by pluggable `PianoAudioRenderer` implementations (`WebAudioPianoSynthesizer` fallback and `SamplePianoRenderer` per [ADR-011](file:///d:/music/docs/architecture/ADR-011-ACOUSTIC-PIANO-SAMPLE-RENDERER.md)). Live keyboard audition shares the same `AudioContext` and renderer under strictly partitioned voice ownership (`playback` vs `audition`), separate bounded polyphony pools, isolated playback CC64 sustain, and explicit idempotent `resetControllers()` ([ADR-015](file:///d:/music/docs/architecture/ADR-015-PLAYBACK-AUDITION-VOICE-ISOLATION-AND-CC-RESET.md)).
- **MIDI Interoperability (`@mis/midi-io`, Phase 06.3):** Standalone, UI-independent, zero-external-dependency SMF Format 0 & 1 parser/encoder and Music IR v1.0.0 converter with `BigInt` rational PPQ scaling, strict bounds-checked binary parsing (`DEFAULT_MIDI_LIMITS`), and 5-category fidelity reporting ([ADR-016](file:///d:/music/docs/architecture/ADR-016-MIDI-IMPORT-EXPORT-INTEROPERABILITY.md)). In `apps/web`, imports parse off the main thread in a Web Worker (`midi-import.worker.ts`) and require explicit preview → confirmation to persist a new immutable revision via the existing optimistic-concurrency `ScoresController` API; exports run locally in-browser as `.mid` downloads without creating revisions or calling third-party services.
- **Revision History, Score Diff & Restore (`@mis/music-diff`, Phase 06.4):** Standalone, UI-independent, zero-external-dependency Music IR v1.0.0 diff engine with deterministic 5-stage note matching (lineage-aware to avoid false mismatches on shifted positional MIDI-import IDs), structural & control-event diffs, pagination, and an `O(log M + K)` viewport-culled overlay index ([ADR-017](file:///d:/music/docs/architecture/ADR-017-REVISION-HISTORY-DIFF-AND-RESTORE.md)). Backed by scalar-only, keyset-paginated `GET /revisions` (never returning inline JSON snapshots, S3 storage keys, or emails), immutable `score_metadata` projections + `document_source_type` (Migration `0012`, `ScoreRevisionSource` enum unchanged), optional `?format=structured` on `GET /revisions/diff`, and non-destructive `POST /revisions/:id/restore` with `expectedVersion` optimistic concurrency, `409 REVISION_ALREADY_CURRENT`, and `SCORE_REVISION_RESTORED` audit logs. In `apps/web`, diffs compute in a Web Worker (`music-diff.worker.ts`) with a bounded 8-entry LRU cache and render via a read-only Canvas overlay (`2,000` rects/frame cap) + bottom-docked `ScoreDiffPanel` + right slide-over `RevisionHistoryDrawer`.
- **Notation & Document Exporters** *(planned)* convert Music IR to `.musicxml` and `.pdf` (Verovio).

---

## 3. NestJS Modular Monolith Domain Map

| Domain Module | Responsibility | Owns Data |
| :--- | :--- | :--- |
| `identity-access` | Registration, login, Argon2id hashing, JWT + rotating refresh tokens, MFA, RBAC | `users`, `sessions`, `refresh_tokens`, `mfa_factors` |
| `workspace` | Personal & team workspaces, invitations, memberships, tenant context | `workspaces`, `workspace_members`, `workspace_invitations` |
| `project` | Musical projects, tags, metadata, soft-delete lifecycle | `projects` |
| `media` | Presigned S3 upload issuance, storage verification gate, audio metadata | `media_assets` |
| `music` | Canonical Music IR storage, revision history, MIDI/MusicXML/PDF export jobs | `scores`, `score_revisions`, `export_artifacts` |
| `transcription` | Transcription job state machine, credit reservation coordination, outbox publishing | `transcription_jobs`, `outbox_events` |
| `ai-integration` | Typed internal client to Python AI service, provider registry, circuit breaking | Stateless adapter (config & telemetry) |
| `billing-credits` | Double-entry credit ledger, usage metering, idempotent reserve/commit/refund | `credit_accounts`, `credit_ledger_entries`, `idempotency_keys` |
| `subscription` | Plans, entitlements, payment provider sync, signed webhook processing | `plans`, `subscriptions`, `webhook_events` |
| `notification` | Transactional emails (verification, job complete, billing alerts), in-app notices | `notifications` |
| `audit-governance` | Immutable append-only audit trail for security, admin, and financial events | `audit_logs` |

---

## 4. Critical End-to-End Flows

### 4.1 Durable Audio Upload & Verification Flow
```mermaid
sequenceDiagram
    participant U as User (apps/web)
    participant API as NestJS API (media)
    participant PG as PostgreSQL
    participant S3 as Private S3 Bucket

    U->>API: POST /v1/workspaces/:id/media/upload-intent (filename, size, mime, sha256)
    API->>PG: INSERT media_assets (status = PENDING_UPLOAD)
    API-->>U: Presigned S3 PUT URL (short TTL, exact content-length & checksum constraints)
    U->>S3: PUT audio binary directly to private bucket
    S3-->>U: 200 OK (ETag)
    U->>API: POST /v1/workspaces/:id/media/:mediaId/complete
    API->>S3: HEAD object (verify existence, byte size, checksum/ETag)
    alt Verification Succeeds
        API->>PG: UPDATE media_assets SET status = VERIFIED, verified_at = NOW()
        API-->>U: 200 OK (Media durably stored & ready)
    else Verification Fails
        API->>PG: UPDATE media_assets SET status = VERIFICATION_FAILED
        API-->>U: 422 Unprocessable Entity (Upload not acknowledged)
    end
```

### 4.2 Reliable Transcription Dispatch (Transactional Outbox + BullMQ)
Redis is **never** the sole source of truth. Job creation uses the **Transactional Outbox Pattern**:

1. Within a single PostgreSQL ACID transaction:
   - Validate workspace membership, media `VERIFIED` status, and sufficient credit balance.
   - Insert a `RESERVE` entry into `credit_ledger_entries` (idempotency-keyed).
   - Insert `transcription_jobs` row with status `PENDING`.
   - Insert `outbox_events` row (`event_type = 'transcription.requested'`, `status = 'UNPUBLISHED'`).
2. Commit PostgreSQL transaction.
3. The **Outbox Relay** polls unpublished rows (`SELECT ... FOR UPDATE SKIP LOCKED`), enqueues the job into BullMQ (using `jobId = transcription_job.id` for deduplication), and marks the outbox row `PUBLISHED`.
4. A **BullMQ Worker** picks up the job, transitions `transcription_jobs` to `PREPROCESSING` / `TRANSCRIBING`, calls `services/ai-transcription` over mTLS/internal-token authenticated HTTP with a trace ID.
5. `services/ai-transcription` downloads the verified audio from private S3 via short-lived scoped credentials, normalizes with FFmpeg/Librosa, runs the configured model provider (e.g., Basic Pitch) in a worker thread/process pool, converts output to Music IR, and returns/stores the artifact.
6. Upon completion, the worker atomically stores the initial `score_revisions` record, finalizes (`COMMIT`) the credit reservation, updates `transcription_jobs.status = 'COMPLETED'`, and enqueues a user notification.
7. Upon terminal failure (after retries), the worker marks `transcription_jobs.status = 'FAILED'` and writes an idempotent `REFUND` entry to `credit_ledger_entries`.

---

## 5. Observability & Operations

- **Structured Logging:** JSON logs (Pino in NestJS, structlog/JSON in FastAPI) with mandatory `requestId`, `traceId`, `workspaceId` (redacted PII), and `module` fields.
- **Distributed Tracing:** OpenTelemetry SDK propagating W3C `traceparent` headers from `apps/web` -> `apps/api` -> BullMQ -> `services/ai-transcription`.
- **Error Tracking:** Sentry SDKs across Next.js, NestJS, and FastAPI with PII scrubbing enabled.
- **Health Endpoints:** Separate `/health/live` (process alive) and `/health/ready` (PostgreSQL, Redis, S3 connectivity) probes for container orchestration.
