# AI Job Recovery & Lease Durability (Updated Phase 05.1.2)

## 1. Authoritative vs. Ephemeral State Separation

- **PostgreSQL 17 (`transcription_jobs`, `outbox_events`, `job_events`, `transcription_outputs`)** is the **sole authoritative business database** (strictly under `mis_app` + `FORCE ROW LEVEL SECURITY`).
- **Redis 8 (`mis:ai:job:{job_id}`, `mis:ai:lock:{job_id}`, `mis:ai:nonce:{service}:{nonce}`)** holds **ephemeral shared execution state, worker leases, and TTL-based nonce replay protection** across multiple Python replicas. Redis is **never** a second competing business database: even if Redis were completely flushed, PostgreSQL's `reconcileAbandonedJobsForWorkspace` detects expired `transcription_jobs.lease_expires_at` and safely recovers or dead-letters every affected job.

---

## 2. Formal Job State Machine

```mermaid
stateDiagram-v2
    [*] --> PENDING: POST /transcriptions/jobs\n(ACID + outbox_events UNPUBLISHED)
    PENDING --> QUEUED: Outbox Relay claims & dispatches\n(attempt_count++, lease set)
    PENDING --> CANCELLED: Authorized cancel
    QUEUED --> TRANSCRIBING: Python 202 Accepted\n(outbox -> PUBLISHED, lease refreshed)
    QUEUED --> QUEUED: Retryable dispatch failure\n(outbox exponential backoff + jitter)
    QUEUED --> FAILED: Non-retryable error or max retries\n(dead_lettered_at set)
    QUEUED --> CANCELLED: Authorized cancel
    TRANSCRIBING --> COMPLETED: Python SUCCEEDED + Zod valid\n(FOR UPDATE terminal commit)
    TRANSCRIBING --> QUEUED: Retryable AI failure/timeout or\nabandoned lease recovery (< max_attempts)
    TRANSCRIBING --> FAILED: Non-retryable AI error or\nabandoned lease (>= max_attempts, dead_lettered)
    TRANSCRIBING --> CANCELLED: Authorized cancel

    COMPLETED --> [*]: Terminal & Immutable
    FAILED --> [*]: Terminal & Immutable
    CANCELLED --> [*]: Terminal & Immutable
```

**Terminal State Immutability:** `COMPLETED`, `FAILED`, and `CANCELLED` are strictly terminal. Both PostgreSQL (`SELECT ... FROM transcription_jobs WHERE id = $1 FOR UPDATE`) and Redis (`_LUA_FENCED_FINALIZE`) refuse to overwrite a committed terminal result or create duplicate outputs.

---

## 3. Crash-Recovery Scenarios at Every Execution Stage

| Crash Stage | State at Crash | Automatic Recovery Mechanism | Duplicate / Conflict Prevention |
| :--- | :--- | :--- | :--- |
| **1. NestJS crashes before Outbox claim** | `transcription_jobs = PENDING`, `outbox_events = UNPUBLISHED` | Restarted NestJS Outbox Relay claims row via `FOR UPDATE SKIP LOCKED` and enqueues to BullMQ. | Deterministic BullMQ `jobId = outbox_{id}_r{retry}`. |
| **2. NestJS crashes AFTER claiming Outbox (`PROCESSING`) BEFORE Python `202`** | `outbox_events = PROCESSING`, `lease_expires_at` stops renewing | After `OUTBOX_LEASE_SECONDS`, another relay reclaims `status = 'PROCESSING' AND lease_expires_at <= NOW()`. | Python `atomic_claim_job` Lua script deduplicates by `job_id`. |
| **3. NestJS crashes AFTER Python `202` BEFORE marking Outbox `PUBLISHED`** | Python already running `job_id`; `outbox_events` still `PROCESSING` | Outbox lease expires -> relay re-dispatches -> while Redis lease is still live, Python returns `202` (`idempotent_replay=true`) -> NestJS marks `PUBLISHED`. | Live Redis lease deduplicates normal replays; if lease expired or Redis restarted empty, inference may re-run and monotonic fencing + PostgreSQL `FOR UPDATE` ensure only one result commits. |
| **4. Python process killed (`SIGKILL`) or split-brain pause mid-inference** | `transcription_jobs = TRANSCRIBING`; Worker A stops heartbeating `mis:ai:lock:{job_id}` | Redis lock TTL expires AND PostgreSQL `lease_expires_at` expires -> NestJS reconciler resets to `QUEUED` + enqueues recovery outbox -> Worker B claims with higher `fencing_generation` and finishes job! | Both Redis `_LUA_FENCED_FINALIZE` (`lease_token` + `attempt`) and PostgreSQL `reconcileAiStatus` (`fencing_generation >= attempt_count` + terminal-state guard) reject any stale commit if Worker A later wakes up. |
| **5. Full Redis Data Loss (`FLUSHALL` / volume loss / cold restart)** | Redis loses all ephemeral `mis:ai:*` keys and BullMQ queue state; PostgreSQL still holds `transcription_jobs` (`TRANSCRIBING`) and `outbox_events` | After PostgreSQL `lease_expires_at` expires, reconciler queries Python (`404` since Redis is empty) -> resets job to `QUEUED` and enqueues fresh recovery outbox -> relay re-dispatches with bumped `fencing_generation` -> job completes and commits strictly once in PostgreSQL. | Recovery does **not** depend on Redis retaining accepted job state. Stale pre-loss workers carry lower `fencing_generation` and are rejected by PostgreSQL. |
| **6. Python graceful shutdown (`SIGTERM`) mid-inference** | Active task receives `CancelledError` | Runner marks Redis job `CANCELLED` (`JOB_CANCELLED`, `retryable=True`) and immediately releases `mis:ai:lock:{job_id}` so retry/recovery happens immediately without waiting for TTL expiry. | Terminal PostgreSQL commit checks `FOR UPDATE` state & fencing generation. |
| **7. Healthy long-running inference exceeds initial PG lease** | `transcription_jobs.lease_expires_at <= NOW()`, but Python reports `RUNNING` with a live future `lease_expires_at` | Reconciler sees active Python heartbeat and extends PostgreSQL `lease_expires_at` + `heartbeat_at` (`extendedHealthy`) instead of failing or re-queueing (bounded by a hard maximum runtime cap). | Prevents false abandonment of slow legitimate piano transcriptions. |
| **8. Job permanently stuck (`attempt_count >= max_attempts`)** | `transcription_jobs = TRANSCRIBING`, `lease_expires_at <= NOW()` (and Python reports `404` or expired/failed) | Reconciler transitions job to terminal `FAILED` (`JOB_ABANDONED_MAX_RETRIES`, `dead_lettered_at = NOW()`), emits `JobEvent`, and increments `abandonedJobs` & `deadLetterCount`. If Python/Redis is temporarily unreachable (`503`), reconciler defers up to the hard runtime cap before dead-lettering. | Terminal state blocks any further automatic retries. |

---

## 4. Python Restart Recovery Sequence

```mermaid
sequenceDiagram
    participant PG as PostgreSQL (Authoritative)
    participant API as NestJS Reconciler / Relay
    participant R as Redis 8 (Ephemeral Leases)
    participant Py1 as Python Instance 1 (Crashes)
    participant Py2 as Python Instance 1b / 2 (Healthy)

    API->>Py1: Signed POST /internal/v1/transcriptions/jobs (job_id)
    Py1->>R: Lua ATOMIC_CLAIM (lock TTL = 2s, heartbeat = 0.5s)
    Py1-->>API: 202 Accepted
    Note over Py1: SIGKILL mid-inference (heartbeat stops)
    Note over R,PG: Redis lock & PG lease_expires_at expire
    API->>Py2: GET /internal/v1/transcriptions/jobs/{job_id}
    Py2->>R: GET mis:ai:job:{job_id} (status=RUNNING, lock expired)
    API->>PG: Reconciler FOR UPDATE SKIP LOCKED -> QUEUED + recovery outbox
    API->>Py2: Re-dispatch signed POST /internal/v1/transcriptions/jobs
    Py2->>R: Lua ATOMIC_CLAIM -> CLAIMED_RECOVERY (attempt=2, new lock)
    Py2->>R: Lua FENCED_FINALIZE -> SUCCEEDED (lock match verified)
    API->>Py2: GET /internal/v1/transcriptions/jobs/{job_id} -> SUCCEEDED
    API->>PG: FOR UPDATE terminal commit (fencing_generation validated) -> COMPLETED + transcription_outputs
```

---

## 5. Guarantee Boundaries (No Misleading "Exactly-Once Inference" Claims)

| Property | Guaranteed? | Mechanism & Caveat |
| :--- | :--- | :--- |
| **At-least-once dispatch** | **Yes** | PostgreSQL `outbox_events` + `FOR UPDATE SKIP LOCKED` + post-202 `PUBLISHED` marking. |
| **Single inference computation** | **No (Best-effort only)** | Live Redis lease prevents concurrent duplicate claims under healthy operation, but inference **can run more than once** after a crash, GC/network split-brain lease expiry, or Redis data loss. |
| **Single committed result** | **Yes** | Monotonic `fencing_generation` (`transcription_jobs.attempt_count`) validated inside PostgreSQL `FOR UPDATE` + Redis `_LUA_FENCED_FINALIZE` + unique `transcription_outputs.storage_key`. |
| **Immutable completed result** | **Yes** | Terminal `COMPLETED`, `FAILED`, and `CANCELLED` states cannot be overwritten by stale workers, retries, or concurrent sync calls. |

---

## 6. Redis 8 Persistence & Data-Loss Recovery

In local development ([docker-compose.yml](file:///d:/music/docker-compose.yml)), Redis runs `redis:8-alpine` (`mis-redis`) with:
- **AOF:** Enabled (`--appendonly yes`), default `appendfsync everysec`.
- **RDB Snapshotting:** Redis 8 default `save "3600 1 300 100 60 10000"`.
- **Persistence Volume:** Named Docker volume `mis_redis_data:/data`.
- **Restart Behavior:** Normal restarts replay the AOF/RDB files from `mis_redis_data`, preserving non-expired keys up to ~1 second of recent writes (`everysec`).
- **Data Loss Behavior:** Even under total volatile loss (`FLUSHALL`, corrupted/deleted Redis volume, or failover to a fresh replica):
  - Redis is **never** the authoritative job database.
  - HMAC nonces fail closed (`503`) while Redis is down; once Redis returns empty, nonce TTL keys start fresh (replay window remains bounded by the ±300s timestamp window).
  - Active jobs whose Redis execution state disappeared are automatically detected by PostgreSQL's continuous periodic reconciler (`TranscriptionOutboxRelayService.reconcileActiveWorkspacesOnce`, bounded batches + `FOR UPDATE SKIP LOCKED` + in-lock lease re-verification), re-enqueued via PostgreSQL outbox, re-dispatched with an incremented `fencing_generation`, and committed exactly once to `transcription_outputs`.
