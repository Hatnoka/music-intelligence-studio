# AI Service Security Architecture (Phase 05.1)

## 1. Zero Public Exposure & Internal Service Authentication

- `services/ai-transcription` is an **internal-only** service deployed strictly inside a private VPC/network (never exposed through public CDN/API ingress). Swagger/OpenAPI docs are automatically disabled when `AI_APP_ENV=production`.
- **HMAC-SHA256 Signed Requests** (implemented symmetrically in [internal_auth.py](file:///d:/music/services/ai-transcription/app/security/internal_auth.py) and [ai-contract.schemas.ts](file:///d:/music/apps/api/src/modules/ai-integration/ai-contract.schemas.ts)):
  - Required headers: `X-MIS-Service-Id`, `X-MIS-Timestamp`, `X-MIS-Nonce`, `X-MIS-Signature`.
  - Canonical signed string: `{HTTP_METHOD}\n{URL_PATH}\n{TIMESTAMP}\n{NONCE}\n{SHA256_HEX(RAW_BODY)}`.
  - Enforces:
    1. Caller allowlist (`AI_ALLOWED_CALLER_SERVICES`, default `mis-api`).
    2. Timestamp replay window (`±300s` configurable).
    3. **Shared Redis Nonce Replay Protection (`RedisNonceStore`)**: Uses atomic `SET mis:ai:nonce:{service}:{nonce} 1 NX EX {skew}` across all Python replicas so replaying a captured request against a different instance is immediately rejected with `401 INTERNAL_AUTH_NONCE_REPLAY`.
    4. **Fail-Closed Behavior on Redis Outage**: When `AI_FAIL_CLOSED_ON_REDIS_ERROR=true` (mandatory in `staging`/`production`), any Redis connectivity failure rejects authenticated requests with `503 NONCE_STORE_UNAVAILABLE` rather than failing open.
    5. **Zero-Downtime Secret Rotation**: Supports optional `AI_INTERNAL_AUTH_SECONDARY_SECRET` verified alongside `AI_INTERNAL_AUTH_SECRET` via constant-time `hmac.compare_digest` during overlapping key rotation windows (procedure: deploy secondary key → switch caller to new key → remove old key).
  - **No Hardcoded Production Secrets:** Both NestJS (`loadAiIntegrationConfig`, `loadQueueConfig`) and Python (`AIServiceSettings`) fail fast at startup if `AI_INTERNAL_AUTH_SECRET` (< 32 chars), `AI_REDIS_URL`, or `REDIS_PASSWORD` is missing in `staging`/`production`. Use dedicated least-privilege Redis ACL users (separate key prefixes for BullMQ vs. AI service). In production, deploy alongside service-mesh mTLS for defense-in-depth.

---

## 2. Input, Storage & Execution Hardening

- **Strict Payload Size Limit:** `MaxBodySizeMiddleware` rejects request bodies exceeding `AI_MAX_REQUEST_BODY_BYTES` (default 1 MiB) with `413 Payload Too Large` before JSON parsing.
- **No Arbitrary URLs or Filesystem Paths:** `AudioSourceReference.storage_key` and `PreprocessingRequest` reject `..`, absolute paths (`/`, `\`), null bytes, symlinks, and URL schemes (`http://`, `https://`, `file://`), permitting only canonical `workspaces/<workspaceId>/original/...` (read-only) and `workspaces/<workspaceId>/derived/...` (write-only) S3 object keys verified by NestJS and re-verified by Python's `S3SigV4StorageClient`.
- **FFmpeg & FFprobe Lockdown (Phase 05.2):** All `ffmpeg`/`ffprobe` invocations run via `asyncio.create_subprocess_exec` (`shell=False`), strictly enforce `-protocol_whitelist file` (blocking `http`, `https`, `tcp`, `udp`, `rtp`, `concat`, `subfile`, `pipe`), bound CPU threads (`AI_FFMPEG_THREADS`), enforce hard timeouts with process kill, apply POSIX `RLIMIT_CPU` / `RLIMIT_FSIZE` / `RLIMIT_NOFILE` / `RLIMIT_AS` in Linux containers, and unconditionally delete isolated per-job `0o700` temp directories in `finally:`.
- **Private Object Storage Credentials:** `AI_S3_ACCESS_KEY_ID` and `AI_S3_SECRET_ACCESS_KEY` are mandatory in `staging`/`production` (fail-closed startup validation) and are never logged; uploaded derived audio is verified via streaming SHA-256 + read-back verification (never ETag).
- **Safe Model Artifact Loading & Anti-Pickle Enforcement (Phase 05.3):** Artifact paths are strictly confined inside `AI_MODEL_ARTIFACTS_DIR` (blocking symlinks, `..`, and all network URL schemes — zero dynamic runtime model downloads), verified via streaming SHA-256 (`verify_artifact_sha256` + constant-time `hmac.compare_digest`), and restricted exclusively to `.onnx` graphs in `BasicPitchPianoProvider` (pickle/PyTorch `.pkl`/`.pt`/`.pth`/`.ckpt`/`.joblib` weights are rejected with `MODEL_INIT_FAILED`).
- **Pre-Flight Memory Headroom & Bounded Compute (Phase 05.3):** Before initializing weights or executing inference, `BasicPitchPianoProvider` verifies available host RAM via `psutil.virtual_memory().available >= AI_MIN_AVAILABLE_RAM_MB` (failing cleanly with retryable `503 INSUFFICIENT_RESOURCES`), enforces bounded ONNX CPU thread pools (`AI_ONNX_INTRA_OP_THREADS`, `AI_ONNX_INTER_OP_THREADS`), and processes long recordings in bounded overlapping segments inside a `0o700` per-job directory unconditionally wiped in `finally:`.
- **Cross-Workspace Derived Audio Verification (Phase 05.3):** `BasicPitchPianoProvider` extracts the workspace prefix from the NestJS-authorized `storage_key` and rejects any `processed_storage_key` outside `workspaces/<workspaceId>/derived/`, verifying streaming SHA-256 against PostgreSQL-committed digests before decoding.
- **Tenant Authorization Boundary:** Python never makes RBAC, workspace ownership, or billing decisions, and NestJS never treats any ID echoed by the AI worker as authorization evidence.
- **Non-Root Container Execution:** [Dockerfile](file:///d:/music/services/ai-transcription/Dockerfile) runs as dedicated `misai` (UID/GID 1001, `/usr/sbin/nologin`) with recommended `read_only: true`, bounded `tmpfs /tmp`, `no-new-privileges:true`, and explicit CPU/memory limits.
- **Zero Secrets in Logs:** `redact_sensitive_fields` strips any key matching `token`, `secret`, `password`, `signature`, `authorization`, `cookie`, `presigned`, `audio_bytes`, or `api_key`.
