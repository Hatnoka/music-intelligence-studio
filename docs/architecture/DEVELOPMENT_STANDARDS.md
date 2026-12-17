# Development Standards — Music Intelligence Studio

These engineering standards govern all code, configuration, testing, and review workflows across the monorepo.

---

## 1. Language & Typing Standards

### TypeScript (`apps/*`, `packages/*`)
- **Strict Mode Mandatory:** All packages extend `@mis/config-typescript/base.json` (`strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, `noFallthroughCasesInSwitch: true`).
- **No `any`:** Use `unknown` with runtime schema validation (Zod / class-validator) at all system boundaries (HTTP inputs, webhooks, S3 metadata, Music IR payloads).
- **Explicit Return Types:** Public service methods, controller handlers, and exported package functions must declare explicit return types.

### Python (`services/ai-transcription`)
- **Runtime:** Pinned to **Python 3.11** (see ADR-005).
- **Static Typing:** `mypy --strict` enforced in CI; Pydantic v2 models required for all request/response contracts and internal Music IR payloads.
- **Linting & Formatting:** `ruff` for both linting (including Bandit security rules `S`) and formatting.
- **Event Loop Safety:** CPU-bound DSP (Librosa) and ML inference (Basic Pitch) must NEVER block FastAPI's `asyncio` event loop; offload via `run_in_threadpool` or dedicated process pool workers.

---

## 2. Formatting, Linting & Configuration
- **Prettier:** Enforced at root (`.prettierrc.json`: 2-space indent, single quotes, trailing commas, 100-char line width, LF line endings).
- **ESLint:** Shared flat config from `@mis/config-eslint`.
- **Centralized Environment Config:**
  - Never read `process.env` arbitrarily inside domain services.
  - Validate all environment variables at startup using a typed schema (`ConfigModule` + Zod in NestJS; `pydantic-settings` in FastAPI). Fail fast on missing/invalid required configuration.
  - Never hardcode production URLs, credentials, or feature flags in source code.

---

## 3. API Design & Error Handling
- **Versioning:** All public HTTP routes are versioned under `/v1/...`.
- **OpenAPI 3.1:** Auto-generated from NestJS Swagger decorators and validated in CI; admin routes documented separately from customer routes.
- **Standardized Error Envelope:** Every error response conforms to `ApiErrorResponse` in `@mis/shared-types`:
  ```json
  {
    "statusCode": 422,
    "errorCode": "MEDIA_VERIFICATION_FAILED",
    "message": "Uploaded audio object failed checksum verification.",
    "requestId": "req_01J...",
    "timestamp": "2026-12-14T12:00:00.000Z",
    "details": [{ "field": "sha256", "reason": "Mismatch against object storage ETag/checksum" }]
  }
  ```
- **No Stack Trace Leaks:** Production responses must never expose stack traces, SQL errors, or internal hostnames.

---

## 4. Database & Migration Discipline
- All schema changes are managed exclusively through versioned **Prisma migrations** (plus raw SQL migrations for PostgreSQL RLS policies, triggers, and partial indexes).
- Never edit an already-applied migration in shared branches.
- Prefer **expand-and-contract** migrations for zero-downtime production deployments (add nullable column -> backfill -> switch reads/writes -> drop old column).
- Every multi-tenant table must include `workspace_id` and corresponding RLS policy verification tests.

---

## 5. Testing Strategy

| Layer | Tooling | Mandatory Coverage Expectations |
| :--- | :--- | :--- |
| **Unit Tests** | Vitest / Jest (TS), Pytest (Python) | Domain logic, credit ledger math, Music IR transformations, state machines. |
| **Integration Tests** | Supertest + Testcontainers / Ephemeral PostgreSQL & Redis | Auth flows, RBAC + RLS tenant isolation, idempotent webhooks, transactional outbox relay. |
| **Contract Tests** | Schema validation (`@mis/music-ir`, OpenAPI) | NestJS `ai-integration` <-> Python `ai-transcription` request/response contracts. |
| **End-to-End Tests** | Playwright (Phase 1+) | Critical user journeys: signup -> verified upload -> transcribe -> playback -> export. |

---

## 6. Observability & Logging
- Use structured JSON logging only (`console.log` forbidden in production code).
- Include `requestId`, `traceId`, `workspaceId`, and `actorId` where available.
- **Strict PII/Secret Redaction:** Passwords, JWTs, refresh tokens, presigned URLs, API keys, and payment tokens must be redacted at the logger serializer layer. Client-side audio/sample loader errors and diagnostic/health messages must also redact query strings, fragments, and embedded URL credentials (via `redactSensitiveUrlText()` in `@mis/piano-playback`).

---

## 7. Git, Code Review & Security Scanning
- **Branching:** Trunk-based or short-lived feature branches (`feat/`, `fix/`, `chore/`, `docs/`) merged via Pull Request into `main`.
- **Commit Messages:** Conventional Commits (`feat(transcription): add outbox relay retry`).
- **PR Gates (CI):**
  1. Typecheck (`pnpm typecheck`, `mypy`)
  2. Lint & Format (`pnpm lint`, `pnpm format:check`, `ruff`)
  3. Unit & Integration Tests
  4. Secret Scanning (Gitleaks)
  5. Dependency Vulnerability Scanning (`pnpm audit`, `pip-audit`, Dependabot/Renovate)
- **No Secrets in Git:** Committing any real API key, private key, or production credential triggers immediate secret rotation and git history purge.

---

## 8. Audio & Playback Safety Invariants (Phase 06.2.1+)
- **Single AudioContext & Single Scheduler:** UI preview/audition features (e.g., piano keyboard audition) must reuse the active `PianoPlaybackEngine`'s `AudioClockPort` and `PianoAudioRenderer` rather than spawning additional `AudioContext` instances or `setInterval`/`setTimeout` schedulers.
- **Partitioned Voice Ownership:** Tag live preview commands with `owner: 'audition'` and score playback with `owner: 'playback'`. Renderer implementations must namespace internal voice maps by `${owner}:${noteId}`, keep voice stealing strictly intra-owner within bounded pools, and isolate playback CC64 sustain from audition voices.
- **Explicit Controller Reset:** Never assume `allNotesOff` resets MIDI controllers (CC64/CC7/CC11). Schedulers must invoke `resetControllers()` (or explicit CC64=`0`) across load, start, pause, stop, seek, loop wrap, and natural end-of-score.
- **Nullable Velocity Integrity:** `velocity: null` in Music IR represents unknown velocity. Resolve playback fallback strictly at the scheduler→renderer boundary via `resolveRendererVelocity()` (`DEFAULT_VELOCITY_POLICY`), never mutate Music IR or provenance, and align sample preloading with `engine.getVelocityPolicy()`.

---

## 9. Untrusted Binary MIDI & Interoperability Standards (Phase 06.3+)
- **Zero-Trust Binary Parsing:** Treat every `.mid`/`.midi` file as untrusted input. Never trust file extension or MIME type alone; verify `MThd` signature, bounds-check every chunk/VLQ/meta/SysEx length using subtraction (no uint32 overflow) **before** slicing or reading, never pre-allocate based on untrusted header counts, enforce `DEFAULT_MIDI_LIMITS`, and strip C0/DEL/C1 control characters (`sanitizeMidiString`) from all decoded MIDI strings and filenames before display or logging.
- **UI & Schema Separation:** Keep MIDI parsing/encoding strictly inside `@mis/midi-io` (never inside React components) and parse large files off the main thread via Web Worker. Never introduce a second canonical music model or mutate `MusicIrScoreDocument` during export (including keeping `velocity: null` intact while applying export-boundary fallback only in the emitted `.mid` bytes).
- **Preview-Before-Persist & Honest Fidelity:** File selection must never write a database revision. Always display a parsed preview plus the 5-category `MidiFidelityReport` (`preserved`, `converted`, `unsupported`, `dropped`, `defaulted`) and require explicit confirmation creating a new immutable revision via optimistic concurrency (`expectedParentRevisionId` + `expectedVersion`, handling HTTP `409`). Never advertise MIDI import/export as lossless when any attribute or event is converted, defaulted, dropped, or unsupported.

---

## 10. Revision History, Diff & Restore Invariants (Phase 06.4+)
- **Scalar-Only History Queries:** Revision listing endpoints must never load or serialize `snapshot_inline_json`, `snapshot_storage_bucket`, `snapshot_storage_key`, or user `email` addresses. Use keyset pagination (`beforeRevisionNumber`, `limit <= 100`) and immutable `score_metadata` / `document_source_type` projections instead.
- **Append-Only & Honest Provenance:** Never `UPDATE` or `DELETE` `score_revisions` or `score_metadata` rows (enforced by triggers and `REVOKE` for `mis_app`). Restoring a revision must append a new revision (`source = RESTORE`, `parent_revision_id = currentHead`, `restored_from_revision_id = targetId`) with `expectedVersion` optimistic concurrency and an `audit_logs` entry (`SCORE_REVISION_RESTORED`). Distinguish `MIDI_IMPORT` from manual edits using factual `document_source_type` without mutating the `ScoreRevisionSource` enum or fabricating save descriptions.
- **Read-Only, Off-Thread Diffing:** Keep diff logic inside `@mis/music-diff` (never inside React components) and execute large-score diffs in a Web Worker (`music-diff.worker.ts`). Viewing diffs must never mutate `MusicIrScoreDocument`, `CommandHistory`, or dirty state, must bound client snapshot caches (LRU `<= 8`), and must viewport-cull overlay rendering (`<= 2,000` rects/frame).
- **Restore Guard Ordering:** Always validate UUID path parameters (`400 VALIDATION_ERROR`), workspace membership, `project.update`, and CSRF, then check `PROJECT_NOT_ACTIVE` (`409`) **before** `REVISION_ALREADY_CURRENT` (`409`) and `OPTIMISTIC_CONCURRENCY_CONFLICT` (`409`).
