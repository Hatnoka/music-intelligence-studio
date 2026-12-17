# Software Requirements Specification (SRS) — Music Intelligence Studio

**Version:** 0.1.0 (Foundation Baseline)  
**Standard Alignment:** IEEE 29148 / OWASP ASVS

---

## 1. Introduction

### 1.1 Purpose
This document specifies the functional, non-functional, interface, and compliance requirements for **Music Intelligence Studio**, a commercial SaaS platform for AI-powered music transcription, structured score editing, and workspace collaboration.

### 1.2 System Context
The platform consists of:
- **Customer Web Application (`apps/web`)**: Next.js studio UI for musicians and teams.
- **Independent Admin Dashboard (`apps/admin`)**: Isolated operations and governance UI.
- **Editorial CMS (`apps/studio`)**: Sanity Studio for marketing and documentation content.
- **Core Backend API (`apps/api`)**: NestJS modular monolith managing transactional domains, orchestration, and billing.
- **AI Transcription Service (`services/ai-transcription`)**: Independent Python FastAPI service executing audio preprocessing and ML inference.

---

## 2. Functional Requirements

### 2.1 Identity & Access Management (FR-IAM)
- **FR-IAM-01:** Users must be able to register with email and password, verify email ownership, sign in, sign out, and reset passwords securely.
- **FR-IAM-02:** Passwords must be hashed with **Argon2id**; access tokens must be short-lived; refresh tokens must rotate on use with reuse detection.
- **FR-IAM-03:** Privileged administrators (and optionally workspace owners) must authenticate with **MFA (TOTP / WebAuthn)**.
- **FR-IAM-04:** Authorization must enforce both **RBAC** (workspace roles: `OWNER`, `ADMIN`, `EDITOR`, `VIEWER`; platform roles: `SUPER_ADMIN`, `SUPPORT_ADMIN`, `SECURITY_AUDITOR`) and **resource-level ownership/tenant checks**.

### 2.2 Workspace & Project Management (FR-WSP / FR-PRJ)
- **FR-WSP-01:** Every user automatically receives a Personal Workspace on registration and may create or join Team Workspaces (subject to subscription entitlements).
- **FR-WSP-02:** All business resources (projects, media assets, scores, transcription jobs, credit accounts) must be strictly scoped to a `workspace_id`.
- **FR-PRJ-01:** Users may create, rename, tag, archive, and soft-delete musical projects within a workspace.
- **FR-PRJ-02:** Projects link one or more source audio media files to versioned Music IR scores and export artifacts.

### 2.3 Media Management & Verified Upload (FR-MED)
- **FR-MED-01:** Audio uploads must use direct-to-private-S3 presigned URLs (never proxying large binary payloads through the NestJS API server).
- **FR-MED-02:** Supported initial formats: WAV, FLAC, MP3, M4A/AAC (validated via magic bytes and `ffprobe` metadata inspection, not solely file extensions).
- **FR-MED-03:** **Durability Gate:** An audio file must NOT be marked `VERIFIED` or acknowledged as durably stored until the backend verifies object existence, byte size, and SHA-256 checksum/ETag against private object storage.
- **FR-MED-04:** Uploads must enforce per-plan file size and audio duration limits.

### 2.4 AI Piano Transcription & Job Orchestration (FR-TRN)
- **FR-TRN-01:** Users may initiate a piano transcription job for a verified audio asset, selecting transcription options (e.g., model profile, tempo hint, key signature hint).
- **FR-TRN-02:** Before queuing a job, the backend must atomically reserve or deduct credits in PostgreSQL and emit a **Transactional Outbox** event so job dispatch is guaranteed even if Redis is temporarily unavailable.
- **FR-TRN-03:** Job states must follow a deterministic state machine: `PENDING -> QUEUED -> PREPROCESSING -> TRANSCRIBING -> POSTPROCESSING -> COMPLETED | FAILED | CANCELLED`.
- **FR-TRN-04:** Transient AI service failures must retry with exponential backoff; terminal failures must automatically refund reserved credits via an idempotent compensating ledger entry.
- **FR-TRN-05:** The AI service must support swappable model providers behind a versioned internal contract, starting with **Spotify Basic Pitch** and allowing future piano-specialized models without changing upstream APIs.

### 2.5 Music Domain, Editing & Playback (FR-MUS)
- **FR-MUS-01:** Transcription outputs must be normalized into the **Canonical Music IR** (measures, beats/ticks, pitch, onset, duration, velocity, hand/staff assignment, tempo map, time/key signatures, sustain pedal events).
- **FR-MUS-02:** **Sheet Music Rendering:** The frontend must render Music IR to grand-staff notation via **Verovio** (converting Music IR -> MusicXML/MEI).
- **FR-MUS-03:** **Interactive Piano Roll:** The frontend must provide a custom HTML5 Canvas piano roll supporting zoom, pan, note selection, pitch/onset/duration edits, velocity adjustment, and left/right hand reassignment.
- **FR-MUS-04:** **Synchronized Playback:** **Tone.js** must play back the edited Music IR and/or original audio with a synchronized playhead cursor across both sheet music and piano roll, supporting tempo scaling, loop regions, and solo/mute tracks.
- **FR-MUS-05:** **Revision History:** Every saved edit creates an immutable revision snapshot (or delta + snapshot) enabling users to inspect history and restore prior versions.
- **FR-MUS-06:** **Exports:** Users must be able to export any revision to **MIDI (.mid)**, **MusicXML (.musicxml / .mxl)**, and **PDF (.pdf)**.

### 2.6 Billing, Credits & Subscriptions (FR-BIL)
- **FR-BIL-01:** Subscriptions manage recurring plans, seat limits, monthly credit grants, and feature entitlements.
- **FR-BIL-02:** Credits must be tracked via an **append-only double-entry ledger** (`credit_ledger_entries`), never by mutating a single mutable integer balance without an audit trail.
- **FR-BIL-03:** All billing mutations and payment provider webhooks must enforce **cryptographic signature verification** and **idempotency keys** to prevent double-charging or double-granting.

### 2.7 CMS, Admin Dashboard & Audit (FR-CMS / FR-ADM)
- **FR-CMS-01:** Sanity Studio manages editorial content (landing pages, pricing tables copy, help docs, blog/changelog) consumed read-only by `apps/web`.
- **FR-ADM-01:** Independent Admin Dashboard provides user/workspace lookup, transcription job inspection/retry, manual credit adjustments (with mandatory reason), subscription diagnostics, and security audit log search.
- **FR-ADM-02:** All security-sensitive and administrative actions must produce structured, tamper-evident audit log entries.

---

## 3. Non-Functional Requirements (NFR)

| Category | ID | Requirement |
| :--- | :--- | :--- |
| **Performance** | NFR-PERF-01 | API p95 latency <= 250 ms for standard CRUD endpoints (excluding file transfer/AI inference). |
| **Performance** | NFR-PERF-02 | Canvas piano roll maintains >= 60 FPS during scroll/zoom/drag for scores up to 5,000 notes. |
| **Availability** | NFR-AVAIL-01 | Core API and Web App target 99.9% monthly uptime (excluding scheduled maintenance windows). |
| **Scalability** | NFR-SCALE-01 | NestJS API instances and Python AI workers must scale horizontally and independently. |
| **Durability & RPO** | NFR-DATA-01 | PostgreSQL business data RPO <= 5 minutes; critical billing data RPO <= 1 minute; RTO <= 2 hours. |
| **Durability** | NFR-DATA-02 | Redis must NEVER be the sole source of truth for jobs, credits, or user state. |
| **Security** | NFR-SEC-01 | TLS 1.2+ in transit, AES-256 at rest, private S3 buckets only, Argon2id hashing, PostgreSQL RLS for tenant tables. |
| **Observability** | NFR-OBS-01 | Structured JSON logs with correlation/trace IDs, OpenTelemetry distributed tracing across NestJS <-> Python AI, Sentry error reporting. |
| **Maintainability** | NFR-MNT-01 | Strict TypeScript, strict Python typing (`mypy --strict`), OpenAPI 3.1 spec generation, automated CI lint/test/security checks. |

---

## 4. Constraints & Assumptions
- Initial AI model candidate (**Spotify Basic Pitch**) requires **Python 3.11** runtime compatibility; the Python AI service is containerized on Python 3.11 independently of developer host Python versions.
- Payment processor (e.g., Stripe vs. Paddle/LemonSqueezy) and cloud hosting provider (e.g., AWS vs. GCP) are documented as explicit open decisions in `ARCHITECTURE_DECISIONS.md`.
