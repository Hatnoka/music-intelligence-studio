# Media Management & Audio Storage Architecture (Phase 04.3)

## 1. Overview

The Media Management & Audio Storage subsystem provides secure, commercial-grade audio upload, private S3-compatible object storage, streaming SHA-256 integrity verification, real `ffprobe` metadata extraction, row-locked PostgreSQL storage quotas, presigned download/preview authorization, and automated reconciliation for **Music Intelligence Studio**.

All media metadata, upload sessions, project source links, and workspace quotas are stored in PostgreSQL 17 with `FORCE ROW LEVEL SECURITY` and composite tenant foreign keys (`(workspace_id, id)`). Binary audio files are stored exclusively in private S3-compatible buckets (RustFS locally, AWS S3 / Cloudflare R2 in production).

---

## 2. Media Architecture Diagram

```mermaid
flowchart LR
    Web["Customer Web (Next.js)"]
    API["NestJS Modular Monolith\n(MediaController + MediaService)"]
    PG["PostgreSQL 17\n(RLS + Quota FOR UPDATE + Outbox)"]
    Worker["AudioVerifierService\n(Streaming SHA-256 + FFprobe)"]
    S3["Private S3-Compatible Storage\n(RustFS Local / AWS S3 / R2)"]

    Web -->|"1. POST /upload-sessions (Auth + CSRF + RBAC)"| API
    API -->|"2. Lock quota FOR UPDATE + insert asset/session"| PG
    API -->|"3. Generate short-lived presigned PUT / multipart"| S3
    API -->|"4. Return session + presigned URLs"| Web
    Web -->|"5. Direct PUT binary audio (no API memory buffering)"| S3
    Web -->|"6. POST /upload-sessions/:id/complete"| API
    API -->|"7. headObject durability check"| S3
    API -->|"8. Mark UPLOADED + Outbox event"| PG
    API -->|"9. Trigger verification"| Worker
    Worker -->|"10. Stream object (bounded memory)"| S3
    Worker -->|"11. Magic bytes + SHA-256 + FFprobe"| Worker
    Worker -->|"12. Update READY/REJECTED + commit/release quota + Audit"| PG
    Web -->|"13. GET /assets/:id/download-url?mode=preview|download"| API
    API -->|"14. Authz + RLS + short-lived presigned GET"| S3
```

---

## 3. Upload & Media Lifecycle Diagram

```mermaid
stateDiagram-v2
    [*] --> UPLOADING: POST /upload-sessions\n(reserve quota FOR UPDATE)
    UPLOADING --> UPLOADED: POST /complete\n(headObject verified)
    UPLOADING --> REJECTED: POST /abort or Expired\n(release reserved quota)
    UPLOADED --> PROCESSING: AudioVerifier starts\n(stream SHA-256 + FFprobe)
    PROCESSING --> READY: Valid audio & checksum match\n(reserved -> used quota)
    PROCESSING --> REJECTED: Spoofed/corrupt/checksum mismatch\n(release reserved quota)
    PROCESSING --> FAILED: Transient storage/worker error\n(release reserved quota)
    READY --> DELETED: DELETE /assets/:id\n(soft delete + 30d retention + release used quota)
    REJECTED --> DELETED: DELETE /assets/:id
    FAILED --> DELETED: DELETE /assets/:id
```

---

## 4. Object Storage Architecture

- **Abstraction**: `ObjectStoragePort` (`apps/api/src/infrastructure/storage/object-storage.port.ts`) decouples `MediaService` and `AudioVerifierService` from any single vendor.
- **Concrete Implementation**: `S3ObjectStorageAdapter` (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`) supports AWS S3, Cloudflare R2, and local RustFS (`mis-s3-storage` on port `9000`).
- **Private Bucket Policy**: Buckets are strictly private. No public read/write ACLs. No storage credentials are ever returned to the frontend.
- **Canonical Server-Generated Object Keys**: Clients never supply or influence object keys. Keys are generated strictly by `buildCanonicalObjectKey(workspaceId, assetId, category, extension)`:
  - `workspaces/<workspaceId>/original/<assetId>.<ext>` — Original uploaded audio
  - `workspaces/<workspaceId>/derived/<assetId>.<ext>` — Future normalized/transcoded audio
  - `workspaces/<workspaceId>/preview/<assetId>.<ext>` — Future low-bitrate streaming preview
  - `workspaces/<workspaceId>/waveform/<assetId>.<ext>` — Future waveform peaks JSON/binary
  - `workspaces/<workspaceId>/tmp/<assetId>.<ext>` — Temporary upload staging
  - `workspaces/<workspaceId>/quarantine/<assetId>.<ext>` — Quarantined/rejected suspicious payloads
- **Filename Sanitization**: User-supplied filenames are stripped of path separators (`/` and `\`), traversal tokens (`..`), and control characters before storing in `original_filename` or emitting RFC 5987 `Content-Disposition`.

---

## 5. Audio Validation & Streaming SHA-256 Integrity

1. **Zero Trust in Client Metadata**: Frontend MIME types and file extensions are treated as untrusted hints only.
2. **Durability Gate**: `POST /upload-sessions/:id/complete` executes `headObject` against S3 before acknowledging the upload. Missing objects return `422 Unprocessable Entity` and cannot transition to `UPLOADED` or `READY`.
3. **Bounded-Memory Streaming SHA-256**: `AudioVerifierService` streams the object from S3 to a temporary file while simultaneously computing `crypto.createHash('sha256')` and enforcing `MEDIA_MAX_FILE_SIZE_BYTES` (aborting immediately if the actual stream exceeds the limit). ETag is never trusted as SHA-256 (especially for multipart uploads).
4. **Checksum Verification**: If the client supplied an expected SHA-256, it is compared via `crypto.timingSafeEqual` against the server-computed hash; mismatches immediately transition the asset to `REJECTED` with `rejection_reason = 'CHECKSUM_MISMATCH'`.
5. **Magic-Byte Signature Inspection**: First 64 bytes are inspected to verify real container headers (`RIFF/WAVE`, `ID3` / MPEG frame sync, `fLaC`, `OggS`, ISO BMFF `ftyp` for `M4A`, ADTS `AAC`). Spoofed text/executable/HTML files renamed to `.wav` or `.mp3` are rejected before or during probing.
6. **Isolated FFprobe Execution**: `ffprobe` is invoked with `execFile` (`shell: false`, never a shell string), strict timeout (`MEDIA_FFPROBE_TIMEOUT_MS`), and bounded output buffer. Extracts container format, codec, duration, sample rate, channels, bit rate, bit depth, and audio stream count. Rejects files with no audio streams, zero/excessive duration, or excessive channels.

---

## 6. Authoritative Storage Quota Design (Phase 04.3.1 Physical/Retained Model)

- **Source of Truth**: `workspace_storage_quotas` table in PostgreSQL (never Redis).
- **Concurrency Safety**: All quota mutations (`reserve`, `commit`, `soft-delete`, `restore`, `purge`, `release`) run inside a PostgreSQL transaction using deterministic lock ordering (`workspace_storage_quotas FOR UPDATE` -> `media_assets FOR UPDATE`).
- **Four-Bucket Accounting Model**:
  - `used_bytes` (`activeUsedBytes`): Verified `READY`/`VERIFIED` assets actively usable.
  - `retained_bytes`: Soft-deleted (`DELETED` / `DELETING`) assets whose physical objects still occupy S3 during the 30-day retention window.
  - `physical_used_bytes = used_bytes + retained_bytes`: Total physical S3 bytes occupied by the workspace.
  - `reserved_bytes`: Bytes reserved for in-flight uploads (`UPLOADING` / `PROCESSING`).
  - `available_bytes = quota_limit_bytes - (used_bytes + retained_bytes + reserved_bytes)`.
- **Database Constraints**:
  - `used_bytes >= 0`, `retained_bytes >= 0`, `reserved_bytes >= 0`, `quota_limit_bytes > 0`
  - `used_bytes + retained_bytes + reserved_bytes <= quota_limit_bytes`
  - `asset_count >= 0`, `retained_asset_count >= 0`, `active_upload_count >= 0`
- **Accounting Transitions**:
  - `createUploadSession`: `reserved_bytes += size`, `active_upload_count += 1`. Fails with `403` if `used_bytes + retained_bytes + reserved_bytes + size > quota_limit_bytes`.
  - `AudioVerifier` -> `READY`: `reserved_bytes -= expectedSize`, `used_bytes += actualSize`, `asset_count += 1`, `active_upload_count -= 1`.
  - `AudioVerifier` -> `REJECTED` / `FAILED` (`DEAD_LETTER`): Physical object STILL exists in S3 (for forensics or dead-letter retry), so bytes move atomically `reserved_bytes -= size`, `active_upload_count -= 1`, `retained_bytes += size`, `retained_asset_count += 1`.
  - `retryDeadLetterAsset` (`FAILED` -> `PROCESSING`): Locks `quota` -> `asset` `FOR UPDATE`, moves `retained_bytes -= size`, `retained_asset_count -= 1`, `reserved_bytes += size`, `active_upload_count += 1`, and resets `media_verification_jobs` to `QUEUED`.
  - `abortUploadSession`: `reserved_bytes -= expectedSize`, `active_upload_count -= 1` (after aborting multipart/deleting object).
  - `softDeleteAsset` (`READY` -> `DELETED`): `used_bytes -= size`, `asset_count -= 1`, `retained_bytes += size`, `retained_asset_count += 1`. **Physical storage quota is NOT released while the object still exists in S3.**
  - `restoreAsset` (`DELETED` -> `READY`): Verifies retention window and S3 object presence (removing an exact-key Delete Marker if valid non-current versions exist), then moves `retained_bytes -= size`, `retained_asset_count -= 1`, `used_bytes += size`, `asset_count += 1` (zero double-counting).
  - `permanentlyDeleteAsset` (`DELETED`/`FAILED`/`REJECTED`/`DELETING` -> `DELETING` -> Version-Aware S3 Purge -> `PURGED`): Lists all object versions & delete markers strictly filtered by `v.key === exactKey`, deletes each by `VersionId`, re-verifies **0 remaining versions via `ListObjectVersions`** AND `!headObject.exists` (never trusting `HeadObject 404` alone!), and only then transitions to `PURGED` and decrements `retained_bytes` & `retained_asset_count` strictly once. If any delete fails or residual versions remain, `status` stays `DELETING` with `last_delete_error` and `retained_bytes` is preserved for safe retry.

---

## 6.1 Presigned URL Security Policy & Honesty Boundary

- **Authorization**: Validates active Workspace membership (blocks `SUSPENDED` workspace and revoked memberships immediately) and Project-level permission when attached to projects.
- **Lifecycle Guard**: Strictly blocks `DELETED`, `DELETING`, `PURGED`, `REJECTED`, `FAILED`, `UPLOADING`, and `PROCESSING` assets.
- **Preview vs. Download Differentiation**:
  - `preview`: Shorter TTL (`previewUrlTtlSeconds`, default 120s), verified audio MIME allowlist, `inline` disposition.
  - `download`: `downloadUrlTtlSeconds` (default 300s), RFC 5987 `attachment; filename="..."; filename*=UTF-8''...`.
- **No Public Caching & Zero Secret Logging**: Both the API response and signed S3 response headers enforce `Cache-Control: private, no-store, max-age=0`. Audit logs record `mode`, `assetId`, and `expiresInSeconds` — never the presigned URL or `X-Amz-Signature`.
- **Important Security Boundary (Honest Trade-off)**: Once a presigned URL is issued, S3 honors that signed URL until its short `expiresInSeconds` window elapses. Revoking a user's workspace membership or suspending a workspace **immediately prevents any new presigned URLs from being issued**, but does **not** retroactively revoke an already-signed URL before expiry. Keeping TTLs short (120s preview / 300s download) bounds this exposure window.

---

## 7. Security Threat Model

| Threat | Mitigation |
| --- | --- |
| Extension / MIME spoofing | Magic-byte inspection + real `ffprobe` container/codec probing |
| Path traversal / malicious filename | Server-generated UUID object keys; filename sanitization + RFC 5987 `Content-Disposition` |
| Cross-workspace asset access | `FORCE ROW LEVEL SECURITY` on `media_assets`, `media_upload_sessions`, `project_sources`, `workspace_storage_quotas`; composite FKs; server-side membership validation |
| Quota bypass via concurrent uploads | Row-level `SELECT ... FOR UPDATE` lock on `workspace_storage_quotas` + PostgreSQL `CHECK` constraint |
| Duplicate upload completion | Idempotent state check on `media_upload_sessions` (`COMPLETED` returns existing result without double-counting) |
| Forged client checksum | Server streams object and computes authoritative SHA-256; rejects mismatch |
| Multipart / incomplete upload abuse | Per-workspace `active_uploads_count` cap, session expiration (`expires_at`), explicit `abortMultipartUpload` |
| Unauthorized download / public bucket leak | Private bucket only; short-lived presigned GET URLs issued only after Auth + Workspace RBAC + `READY` status check |
| Command injection via filename in FFprobe | `execFile` with `shell: false` operating on random temp file path, never user input |
| Deleting in-use audio | `transcription_inputs` reference check blocks deletion (`409 Conflict`); soft-delete with 30-day retention |

---

## 8. Reconciliation Protection & Worker Architecture (Phase 04.3.1)

### Protected Reconciliation (`media_reconciliation_jobs` + Outbox)
- `POST /api/v1/workspaces/:workspaceId/media/reconcile` returns **`202 Accepted`** and **never runs a full bucket scan inside the HTTP request**.
- Enforces dedicated per-workspace rate limiting (`MEDIA_RECONCILE_RATE_LIMIT_MAX`), idempotency keys (`uq_media_reconcile_ws_idem`), and a partial unique index (`uq_media_reconcile_active_ws`) guaranteeing at most **one** active (`QUEUED`/`RUNNING`) reconciliation job per workspace (`409 Conflict` on concurrent trigger).
- Atomically enqueues `media.reconciliation.requested` in `outbox_events`.
- Background execution (`processReconciliationJob`) scans bounded batches (`listObjectPage` capped by `batchLimit`), enforces `reconcileTimeoutMs`, saves `continuationToken` for resumption after partial/failed runs, calculates `quotaDriftBytes` against physical S3 bytes, cleans expired upload sessions, and flags missing & orphan objects (**never auto-deletes orphan objects**).

### Lease-Protected Audio Worker (`media_verification_jobs` + Standalone Container)
- `MediaService` depends on the decoupled `AudioVerificationPort` interface (`audio-verification.port.ts`).
- `AudioVerifierService` claims jobs via PostgreSQL `FOR UPDATE SKIP LOCKED` with `lease_owner`, `lease_expires_at`, and `heartbeat_at` — preventing concurrent verification of the same asset and automatically recovering jobs if a worker crashes.
- Transient errors schedule exponential backoff retries (`RETRY_SCHEDULED`) up to `max_attempts`, then transition to `DEAD_LETTER` and release `reserved_bytes`. Deterministic audio/checksum rejections immediately mark the asset `REJECTED`.
- Standalone worker entrypoint: `apps/api/src/workers/media-worker.main.ts` packaged in a hardened non-root container (`infra/docker/media-worker/Dockerfile`, `USER misworker`, `ffprobe` installed, read-only rootfs + bounded `/tmp` tmpfs recommended).

---

## 9. API Specification (`/api/v1/workspaces/:workspaceId/media`)

All endpoints require authenticated Web session cookie + `AuthGuard` + server-side workspace membership validation. Mutations additionally require CSRF protection (`X-CSRF-Token` + `Origin`).

| Method | Path | Permission | Purpose |
| --- | --- | --- | --- |
| `GET` | `/quota` | `project.read` | Return workspace storage quota (`quotaBytes`, `usedBytes`, `reservedBytes`, `availableBytes`, `assetCount`, `activeUploadsCount`) |
| `POST` | `/upload-sessions` | `project.update` | Create upload session (single PUT or multipart), reserve quota atomically, return presigned URL(s) |
| `POST` | `/upload-sessions/:sessionId/complete` | `project.update` | Verify S3 object durability, complete multipart if applicable, emit Outbox event, run streaming SHA-256 + FFprobe verification |
| `POST` | `/upload-sessions/:sessionId/abort` | `project.update` | Abort upload session, cancel multipart upload in S3, release reserved quota |
| `GET` | `/assets` | `project.read` | List workspace/project assets with pagination, search, format, and status filters |
| `GET` | `/assets/:assetId` | `project.read` | Get detailed asset metadata and integrity status |
| `GET` | `/assets/:assetId/download-url` | `project.read` | Issue short-lived presigned GET URL (`?mode=preview` or `?mode=download`) with safe `Content-Disposition` |
| `DELETE` | `/assets/:assetId` | `media.delete` | Soft-delete asset (blocks if referenced by `transcription_inputs`), moves `used_bytes -> retained_bytes` (30-day retention) |
| `POST` | `/assets/:assetId/restore` | `media.delete` | Restore soft-deleted asset within retention window (verifies S3 `headObject`, moves `retained_bytes -> used_bytes`) |
| `DELETE` | `/assets/:assetId/permanent` | `OWNER`/`ADMIN` | Version-aware permanent purge of `DELETED`/`FAILED`/`REJECTED`/`DELETING` asset (verifies 0 remaining versions via `ListObjectVersions` before releasing `retained_bytes`) |
| `POST` | `/assets/:assetId/retry-verification` | `OWNER`/`ADMIN` | Manual retry of a dead-lettered (`FAILED`) asset (moves `retained_bytes -> reserved_bytes` atomically) |
| `POST` | `/reconcile` | `OWNER`/`ADMIN` | Rate-limited, idempotent, concurrency-locked `202 Accepted` enqueue of workspace reconciliation via Outbox |
| `GET` | `/reconcile/:jobId` | `OWNER`/`ADMIN` | Poll reconciliation job status, batch progress, quota drift, and missing/orphan report |
