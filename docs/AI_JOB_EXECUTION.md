# AI Transcription Job Execution & Reliability (Phase 05.1)

## 1. End-to-End Asynchronous Sequence

```mermaid
sequenceDiagram
    participant U as User (Web)
    participant API as NestJS TranscriptionService
    participant PG as PostgreSQL (RLS + Outbox)
    participant AI as Python FastAPI + JobRunner
    participant Prov as ModelRegistry + Provider

    U->>API: POST /api/v1/workspaces/:wsId/transcriptions/jobs
    API->>PG: ACID Tx: verify READY media + INSERT job(PENDING) + input + outbox
    API-->>U: 202 Accepted (jobId, PENDING)

    API->>PG: Lock job FOR UPDATE -> QUEUED (attemptCount++)
    API->>AI: Signed POST /internal/v1/transcriptions/jobs (5s timeout)
    AI->>AI: Verify HMAC + Nonce + Capabilities + Idempotency(job_id)
    AI-->>API: 202 Accepted (QUEUED)
    API->>PG: Update job -> TRANSCRIBING + mark Outbox PUBLISHED

    Note over AI,Prov: Asynchronous bounded-concurrency execution (asyncio.Semaphore)
    AI->>Prov: ensure_initialized() (lazy load + SHA-256 check)
    AI->>Prov: asyncio.wait_for(transcribe(req), timeout)
    AI->>AI: Strict TranscriptionResult v1.0.0 validation gate

    API->>AI: Signed GET /internal/v1/transcriptions/jobs/:jobId
    AI-->>API: SUCCEEDED (validated result) / FAILED / TIMED_OUT
    API->>PG: Lock job FOR UPDATE (terminal-state guard) -> COMPLETED + transcription_outputs
```

---

## 2. Reliability Controls & Honest Execution Guarantees (Updated Phase 05.1.2)

We explicitly distinguish four separate distributed-systems guarantees:

- **At-Least-Once Dispatch:** PostgreSQL Transactional Outbox + BullMQ guarantees every committed job request is dispatched at least once.
- **Potentially Repeated Inference Execution:** While a live Redis lease (`mis:ai:lock:{job_id}`) deduplicates concurrent dispatches under normal operation, an inference **may execute more than once** after a worker crash, GC/network pause causing lease expiration (split-brain), or full Redis data loss. A lease and fencing token prevent stale commits, not duplicate computation.
- **Single Committed Result:** Monotonic fencing generations (`transcription_jobs.attempt_count` propagated as `fencing_generation`), PostgreSQL `SELECT ... FOR UPDATE` row locking, Redis `_LUA_FENCED_FINALIZE`, and unique `transcription_outputs.storage_key` guarantee that at most one result can ever be committed per job.
- **Immutable Completed Result:** Once a job reaches `COMPLETED`, `FAILED`, or `CANCELLED`, both PostgreSQL and Redis refuse to overwrite its state or create conflicting outputs.

Concrete controls:

1. **Shared Redis Ephemeral State & Atomic Lua Claim (`job_store.py`):** Multi-replica Python instances share `mis:ai:job:{job_id}` and `mis:ai:lock:{job_id}` in Redis. Atomic Lua scripts (`_LUA_ATOMIC_CLAIM`, `_LUA_FENCED_UPDATE`, `_LUA_FENCED_FINALIZE`) prevent concurrent claims while a lease is live, enforce monotonic fencing generations (`attempt` / `fencing_generation`), reject stale commits from superseded workers, and allow safe recovery after a lease expires or Redis restarts.
2. **PostgreSQL Authoritative Leases & Continuous Bounded Reconciler:** Migration 0009 adds `lease_owner`, `lease_expires_at`, `heartbeat_at`, `max_attempts`, `correlation_id`, and `dead_lettered_at` to `transcription_jobs` and `lease_owner`/`lease_expires_at` to `outbox_events`. `TranscriptionOutboxRelayService` runs a periodic bounded reconciliation scheduler (`reconcileActiveWorkspacesOnce`) across active workspaces while preserving `FORCE ROW LEVEL SECURITY`. Healthy long-running inferences with active Python heartbeats have their PostgreSQL lease extended rather than being falsely failed; genuinely abandoned or Redis-lost jobs are recovered from PostgreSQL or dead-lettered after `max_attempts`.
3. **Continuous BullMQ Outbox Relay (`TranscriptionOutboxRelayService`):** Polls `outbox_events` via `FOR UPDATE SKIP LOCKED`, dispatches via BullMQ, marks `PUBLISHED` strictly after Python `202 Accepted`, and uses exponential backoff with ±25% jitter before dead-lettering. See [OUTBOX_RELIABILITY.md](file:///d:/music/docs/OUTBOX_RELIABILITY.md) and [AI_JOB_RECOVERY.md](file:///d:/music/docs/AI_JOB_RECOVERY.md).
4. **Fenced Atomic Result Commit & Terminal-State Immutability in PostgreSQL:** `TranscriptionService.reconcileAiStatus` acquires `SELECT ... FROM transcription_jobs WHERE id = $1 FOR UPDATE`, rejects stale `fencing_generation < attempt_count` commits (even while a newer attempt is still running), refuses to overwrite any job already in `COMPLETED`, `FAILED`, or `CANCELLED`, and commits `transcription_outputs` + `COMPLETED` atomically.
5. **Bounded Concurrency & Explicit Timeouts:** `AsyncTranscriptionJobRunner` gates inference with `asyncio.Semaphore(AI_MAX_CONCURRENT_JOBS)` and `asyncio.wait_for(..., timeout=effective_timeout)`.
6. **Graceful Worker Shutdown:** Drains active tasks up to `shutdown_grace_seconds`, cancels stragglers cleanly as `CANCELLED` (`JOB_CANCELLED`, `retryable=True`) while releasing their Redis lease immediately, and invokes `provider.shutdown()`.
