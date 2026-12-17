# Audio Ingestion & Preprocessing Specification (Phase 05.2)

**Status:** Phase 05.2 Foundation Implemented & Verified  
**Primary Priority:** Piano Audio Transcription Preprocessing (Model-Independent)

---

## 1. Architectural Separation & Design Goals

Audio preprocessing is strictly decoupled from ML transcription providers (`services/ai-transcription/app/preprocessing/` vs. `app/providers/`):

- **NestJS Modular Monolith (`apps/api`):** Owns user authentication, workspace RBAC (`OWNER`/`ADMIN`/`EDITOR` to create/cancel; all active workspace members to read/download), PostgreSQL `audio_preprocessing_jobs` (`FORCE ROW LEVEL SECURITY` + composite FK to `media_assets(id, workspace_id)`), Transactional Outbox (`audio.preprocessing.requested`), unified BullMQ relay (`TranscriptionOutboxRelayService`), periodic bounded reconciliation, audit logging, and short-lived presigned artifact URLs.
- **Python AI Service (`services/ai-transcription`):** Owns defense-in-depth audio validation, hardened non-shell FFmpeg decoding & PCM16 normalization, deterministic signal analysis (Peak/RMS dBFS, clipping, silence), deterministic segmentation, private S3 SigV4 streaming I/O with SHA-256 verification, and ephemeral Redis execution leases (`mis:ai:prep:*`).
- **No Second Job System:** Preprocessing reuses the **existing** PostgreSQL `outbox_events` table, `TranscriptionOutboxRelayService` BullMQ relay, exponential backoff + ±25% jitter, dead-letter handling, periodic bounded reconciler, and Redis Lua atomic claim / monotonic fencing scripts.

---

## 2. End-to-End Pipeline Flow

```mermaid
sequenceDiagram
    participant U as User (Web)
    participant API as NestJS AudioPreprocessingService
    participant PG as PostgreSQL 17 (FORCE RLS + Outbox)
    participant Relay as Unified Outbox Relay + BullMQ
    participant Py as Python HardenedAudioPreprocessor
    participant S3 as Private Object Storage (S3/RustFS)

    U->>API: POST /api/v1/workspaces/:wsId/audio-preprocessing/jobs
    API->>PG: ACID Tx: verify media_asset + INSERT job(PENDING) + outbox + audit
    API-->>U: 202 Accepted (never holds HTTP open for FFmpeg)

    Relay->>PG: FOR UPDATE SKIP LOCKED (audio.preprocessing.requested)
    Relay->>API: dispatchPreprocessingJob (attemptCount++ -> fencing_generation)
    API->>Py: Signed POST /internal/v1/preprocessing/jobs (HMAC + Nonce)
    Py-->>API: 202 Accepted (Redis Lua claim + heartbeat lease)
    API->>PG: status=PREPROCESSING + mark outbox PUBLISHED

    Py->>S3: Read-only SigV4 GET workspaces/:wsId/original/:assetId/object.bin (streaming SHA-256)
    Py->>Py: Validate (size, SHA-256, ext, magic bytes, MIME, ffprobe -protocol_whitelist file)
    Py->>Py: FFmpeg decode -> PCM16 WAV (no shell, no silence trim, no denoise)
    Py->>Py: Analyze Peak/RMS dBFS, clipping, silence + segment if > threshold
    Py->>S3: SigV4 PUT workspaces/:wsId/derived/:assetId/preprocessed/... + HEAD + readback SHA-256
    Py->>Py: Delete isolated per-job temp dir in finally:

    API->>Py: Signed GET /internal/v1/preprocessing/jobs/:jobId
    API->>PG: FOR UPDATE (fencing_generation + terminal guard) -> COMPLETED + metadata + audit
```

---

## 3. Versioned Preprocessing Profiles

Defined in [profiles.py](file:///d:/music/services/ai-transcription/app/preprocessing/profiles.py):

| Profile ID | Version | Sample Rate | Channels | Format / Codec | Bit Depth | Max Segment | Trim Silence | Denoise | Default |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `piano_transcription_v1` | `1.0.0` | `22050 Hz` | `1` (Mono) | WAV `pcm_s16le` | 16-bit | `300s` | **No (`False`)** | **No (`False`)** | Yes |
| `piano_high_res_v1` | `1.0.0` | `44100 Hz` | `1` (Mono) | WAV `pcm_s16le` | 16-bit | `300s` | **No (`False`)** | **No (`False`)** | No |
| `piano_stereo_v1` | `1.0.0` | `44100 Hz` | `2` (Stereo) | WAV `pcm_s16le` | 16-bit | `300s` | **No (`False`)** | **No (`False`)** | No |

**Musical Fidelity Invariant:** Automatic silence removal (`silenceremove`) and destructive spectral denoise (`afftdn`, `anlmdn`) are strictly disabled at the schema type level (`Literal[False]`) so musical rests, sustain pedal decay, overtones, and piano timing are preserved verbatim.

---

## 4. Defense-in-Depth Validation Matrix

Implemented in [validator.py](file:///d:/music/services/ai-transcription/app/preprocessing/validator.py):

1. **Path & Symlink Containment:** Rejects symlinks, non-regular files, or paths escaping the per-job isolated temp directory (`PATH_SECURITY_VIOLATION`).
2. **File Size:** Rejects `0` bytes (`EMPTY_AUDIO_FILE`) and bytes exceeding `max_file_size_bytes` mid-stream before filling disk (`FILE_TOO_LARGE`).
3. **Original Integrity:** Streaming SHA-256 of downloaded bytes must match `expected_original_sha256` from PostgreSQL (`ORIGINAL_SHA256_MISMATCH`). Never uses S3 ETag.
4. **File Extension:** Checked against allowlist (`wav, mp3, flac, m4a, aac, ogg`) without trusting extension alone (`UNSUPPORTED_EXTENSION`).
5. **Magic Bytes / Signature:** Inspects binary header (`RIFF....WAVE`, `fLaC`, `OggS`, `ID3`, MPEG/ADTS sync, `ftyp`). Non-audio bytes claiming `audio/*` MIME are rejected as `MIME_SPOOFING_DETECTED`.
6. **FFprobe Container & Stream Inspection:** Executes `ffprobe -protocol_whitelist file` (no shell, strict timeout). Rejects missing audio streams (`INVALID_CONTAINER_METADATA`), unsupported container/codec pairs (`UNSUPPORTED_AUDIO_FORMAT`), invalid/non-positive duration (`INVALID_DURATION`), excess duration (`DURATION_EXCEEDS_LIMIT`), unsupported sample rates outside `[8000, 192000]` Hz (`UNSUPPORTED_SAMPLE_RATE`), invalid channel counts (`UNSUPPORTED_CHANNELS`), and truncated WAV payloads (`CORRUPTED_AUDIO`).
7. **MIME Cross-Verification:** Cross-checks frontend-declared MIME type against actual FFprobe-detected format; mismatches fail deterministically (`MIME_SPOOFING_DETECTED`).
8. **Full Decode Pass:** FFmpeg decodes the audio stream to PCM16 WAV (`-map 0:a:0 -vn -sn -dn`); corrupted frames fail deterministically (`CORRUPTED_AUDIO`).

---

## 5. Signal Analysis & Segmentation

Implemented in [processor.py](file:///d:/music/services/ai-transcription/app/preprocessing/processor.py) using pure Python stdlib streaming (`wave` + `array`, O(1) memory, zero heavy ML packages):

- **Peak dBFS & RMS dBFS:** Deterministic finite dBFS calculations (`null` strictly for digital zero silence).
- **Clipping Analysis:** Counts full-scale samples (`|sample| >= 32767`), computes `clipped_sample_ratio`, flags `clipping_detected` (`>= 3` samples or `>= 0.05%`), and emits warning `AUDIO_CLIPPING_DETECTED`.
- **Silence Analysis:** Evaluates 50ms RMS windows against `-50.0 dBFS`, recording `silence_ratio`, `leading_silence_ms`, `trailing_silence_ms`, and `is_mostly_silent` (`>= 0.95`, warning `AUDIO_MOSTLY_SILENT`) without trimming any audio.
- **Deterministic Segmentation:** Audio exceeding `max_segment_duration_sec` is losslessly split (`-acodec copy`) into indexed WAV segments (`segments/seg_0000.wav`, ...), each independently analyzed, SHA-256 hashed, uploaded, and read-back verified.

---

## 6. Storage Layout, Immutability & Cleanup

| Artifact Category | Canonical Private S3 Key | Mutability | Integrity Verification |
| :--- | :--- | :--- | :--- |
| **Original Upload** | `workspaces/{wsId}/original/{assetId}/object.bin` | **Strictly Read-Only** for preprocessing worker | Streaming SHA-256 vs PostgreSQL `verified_sha256_hex` |
| **Normalized PCM WAV** | `workspaces/{wsId}/derived/{assetId}/preprocessed/{profileId}/{profileVersion}/{jobId}/normalized.wav` | Immutable per job | Streaming SHA-256 + `x-amz-content-sha256` + `HEAD` size + read-back SHA-256 |
| **Audio Segments** | `workspaces/{wsId}/derived/{assetId}/preprocessed/{profileId}/{profileVersion}/{jobId}/segments/seg_{idx:04d}.wav` | Immutable per job | Streaming SHA-256 + `HEAD` size + read-back SHA-256 |
| **Temporary Processing Files** | `{AI_PREPROCESSING_TMP_DIR}/prep-{jobId}-{rand}/` (`0o700`) | Ephemeral local | Unconditionally removed via `shutil.rmtree` in `finally:` on success, error, timeout, or cancellation |

---

## 7. Security Review Summary

- **Non-Root Execution:** `services/ai-transcription/Dockerfile` runs exclusively as unprivileged user `misai` (UID `1001`) with `tmpfs` & `no-new-privileges` recommendations.
- **Zero Shell Interpolation:** All `ffmpeg`/`ffprobe` invocations use `asyncio.create_subprocess_exec` with argument lists (`shell=False`).
- **Protocol Lockdown:** `-protocol_whitelist file` blocks `http`, `https`, `tcp`, `udp`, `rtp`, `concat`, `subfile`, and `pipe`, preventing SSRF or arbitrary resource reads via crafted playlists/containers.
- **Resource & Execution Bounds:** Bounded worker concurrency semaphore (`AI_MAX_CONCURRENT_PREPROCESSING_JOBS`), bounded FFmpeg threads (`AI_FFMPEG_THREADS`), hard subprocess timeout + kill, streaming download max-bytes abort, and POSIX `RLIMIT_CPU` / `RLIMIT_FSIZE` / `RLIMIT_NOFILE` / `RLIMIT_AS` limits on Linux containers.
- **Multi-Tenant Isolation:** Enforced at four independent layers: (1) NestJS `TenantContextService.runAsWorkspaceMember`, (2) PostgreSQL `FORCE ROW LEVEL SECURITY` + composite FK `(media_asset_id, workspace_id)`, (3) Python `PreprocessingRequest` validator enforcing `workspaces/{workspace_id}/original/` and `/derived/`, and (4) `S3SigV4StorageClient` key boundary checks on every GET/PUT.
- **Secret & URL Hygiene:** S3 credentials are required from env/secrets manager in staging/production (fail-closed startup validation); presigned download URLs and HMAC signatures are never logged.
