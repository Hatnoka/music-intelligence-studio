# Transactional Outbox Reliability & BullMQ Relay (Updated Phase 05.1.2)

## 1. Delivery Semantics (Honest Distributed Guarantee)

Music Intelligence Studio provides **At-Least-Once Delivery with Idempotent Consumers and Fenced Single-Result Commits** across the PostgreSQL → BullMQ → Python AI Service boundary.

We explicitly do **not** claim distributed exactly-once delivery or exactly-once inference execution across separate HTTP/process boundaries. Under process crashes, network/GC split-brain lease expiration, or Redis data loss, inference computation **may run more than once**. Correctness is instead guaranteed at the durable commit boundary by combining:
1. **Atomic Outbox Enqueue:** `transcription_jobs`, `transcription_inputs`, `job_events`, and `outbox_events` (`UNPUBLISHED`) commit in a single PostgreSQL ACID transaction.
2. **Crash-Safe Lease Claiming:** `OutboxService.claimPendingBatch` uses `SELECT ... FOR UPDATE SKIP LOCKED` to claim both due `UNPUBLISHED` events AND previously `PROCESSING` events whose `lease_expires_at <= NOW()` (recovering automatically after a NestJS process crash).
3. **Post-Acknowledgement Publishing:** `TranscriptionOutboxRelayService` enqueues claimed events to BullMQ (`Queue('mis-transcription-dispatch')` with deterministic `jobId = outbox_{eventId}_r{retryCount}`), and **never** marks `outbox_events = PUBLISHED` until the BullMQ worker receives a `202 Accepted` acknowledgement from `services/ai-transcription`.
4. **Continuous Bounded Reconciliation Scheduler:** Alongside the outbox poll loop, `TranscriptionOutboxRelayService` runs a periodic round-robin workspace reconciliation sweep (`reconcileActiveWorkspacesOnce`, configurable via `JOB_RECONCILE_INTERVAL_MS`, bounded workspace and job batch sizes, `FOR UPDATE SKIP LOCKED` + in-lock lease re-check) that recovers abandoned or Redis-lost jobs strictly from PostgreSQL while protecting healthy long-running inferences.
5. **Monotonic Fencing & Immutable Single-Result Commit:**
   - NestJS sends PostgreSQL's monotonic `attempt_count` as `fencing_generation`; Python deduplicates live claims via `_LUA_ATOMIC_CLAIM` and fences terminal writes via `_LUA_FENCED_FINALIZE` (`lease_token` + `attempt`).
   - PostgreSQL validates `fencing_generation >= attempt_count` and terminal-state immutability inside `SELECT ... FOR UPDATE` and enforces `transcription_outputs.storage_key` uniqueness, guaranteeing a single immutable committed result even if split-brain workers run concurrently.

---

## 2. Outbox Relay Flow & Backoff Policy

```mermaid
flowchart TD
    A["PostgreSQL outbox_events\n(UNPUBLISHED or expired PROCESSING lease)"]
    B["OutboxService.claimPendingBatch\n(FOR UPDATE SKIP LOCKED + lease_expires_at)"]
    C["BullMQ Queue\n(jobId = outbox_{id}_r{retry})"]
    D["BullMQ Worker\nTranscriptionService.dispatchJobToAiService"]
    E{"Python 202 Accepted?"}
    F["Mark outbox_events = PUBLISHED\nMark job = TRANSCRIBING + lease"]
    G{"Retryable error &\nretry_count < max?"}
    H["Exponential Backoff + ±25% Jitter\nstatus = UNPUBLISHED, available_at = NOW + delay"]
    I["Mark outbox_events = DEAD_LETTER\nMark job = FAILED + dead_lettered_at"]

    A --> B --> C --> D --> E
    E -->|Yes| F
    E -->|No| G
    G -->|Yes| H --> A
    G -->|No| I
```

- **Exponential Backoff with Jitter:** `delayMs = min(maxBackoffMs, baseBackoffMs * 2^retryCount) * (0.75 + rand() * 0.5)`. Prevents thundering-herd retries when Python AI recovers from transient downtime.
- **Event Ordering:** `ORDER BY available_at ASC, created_at ASC` preserves chronological dispatch order per aggregate.
- **Dead-Letter Handling:** Exhausted retries (`retryCount >= outboxMaxRetries`) or non-retryable errors (`MODEL_DISABLED`, `INVALID_AUDIO_INPUT`) immediately move `outbox_events` to `DEAD_LETTER` and mark `transcription_jobs.dead_lettered_at` for operator review without infinite retry loops.
