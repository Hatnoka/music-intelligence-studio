# AI Service Observability (Phase 05.1)

## 1. Structured JSON Logging

Implemented in [logging.py](file:///d:/music/services/ai-transcription/app/observability/logging.py). Every lifecycle event (`ai_service.started`, `transcription.job.accepted`, `transcription.job.idempotent_replay`, `transcription.job.succeeded`, `transcription.job.failed`, `transcription.job.timed_out`, `transcription.job.cancelled`) emits single-line JSON containing:

- `timestamp` (UTC ISO-8601)
- `level`, `service`, `event`
- `request_id`
- `correlation_id`
- `transcription_job_id`
- `provider_id`
- `model_id`
- `model_version`
- `execution_status`
- `duration_ms`
- `error_code`
- `traceparent` (validated W3C Trace Context header)

**Privacy & Secret Scrubbing:** Logs never contain audio content, raw tokens, HMAC signatures, passwords, presigned URLs, or sensitive user PII.

---

## 2. Runtime Metrics (`GET /internal/v1/metrics`)

Implemented in [metrics.py](file:///d:/music/services/ai-transcription/app/observability/metrics.py), exposed strictly behind internal HMAC authentication:

| Metric | Type | Description |
| :--- | :--- | :--- |
| `inference_count` | Counter | Total completed/failed inference executions |
| `success_count` / `success_rate` | Counter / Ratio | Successful canonical-validated inferences |
| `failure_count` / `failure_rate` | Counter / Ratio | Failed, timed-out, or cancelled inferences |
| `timeout_count` | Counter | Inferences terminated by `asyncio.wait_for` timeout |
| `queue_wait_ms` | Summary (`count`, `total_ms`, `avg_ms`, `max_ms`) | Time spent waiting for bounded concurrency slot |
| `model_load_ms` | Summary | Lazy model initialization duration |
| `inference_duration_ms` | Summary | End-to-end provider `transcribe()` execution duration |
| `provider_availability` | Gauge map (`0` / `1`) | Per-`provider_id/model_id@model_version` live availability |
| `duplicate_dispatch_count` | Counter | Duplicate dispatches deduplicated via atomic Redis claim |
| `lease_expiration_count` | Counter | Expired worker leases recovered by another instance |
| `job_recovery_count` | Counter | Jobs recovered from crash/timeout/retryable failure |
| `abandoned_job_count` / `dead_letter_count` | Counter | Abandoned & dead-lettered jobs |

### Customer Workspace-Scoped Metrics (`GET /api/v1/workspaces/:workspaceId/transcriptions/metrics`)

- **Authorization:** Server-verified `OWNER` or `ADMIN` membership in `:workspaceId` (enforced via `AuthGuard` + `TenantContextService.runAsWorkspaceMember` under PostgreSQL `FORCE ROW LEVEL SECURITY`). `EDITOR`, `MEMBER`, `VIEWER`, and non-members are denied (`403`).
- **Tenant Isolation:** Returns **strictly workspace-scoped** counts (`workspaceId`, `jobs.{total, pending, queued, transcribing, completed, failed, cancelled, deadLettered}`, and workspace-filtered `outbox.{backlogCount, processingCount, deadLetterCount, oldestUnpublishedEventAgeMs}`). Never leaks other workspaces' job/outbox counts or internal global orchestration counters.

### Internal Platform Operational Metrics (`GET /api/v1/admin/transcription-metrics`)

- **Authorization:** Exposed exclusively through the independent Admin API (`AdminSecurityController`), guarded by `AuthGuard` (Admin channel session + verified MFA) and `AdminPermissionGuard` (`@RequireAdminPermission('admin.audit.read')`). Regular customer Web sessions are rejected (`401`/`403`).
- Implemented in [outbox.service.ts](file:///d:/music/apps/api/src/infrastructure/outbox/outbox.service.ts) and [transcription-metrics.service.ts](file:///d:/music/apps/api/src/modules/transcription/transcription-metrics.service.ts):

| Metric | Source | Description |
| :--- | :--- | :--- |
| `outbox.backlogCount` | PostgreSQL `outbox_events` (global) | Current `UNPUBLISHED` events awaiting dispatch |
| `outbox.oldestUnpublishedEventAgeMs` | PostgreSQL `outbox_events` (global) | Age (ms) of oldest unpublished outbox event |
| `outbox.deadLetterCount` | PostgreSQL `outbox_events` (global) | Total `DEAD_LETTER` outbox events |
| `orchestration.dispatchAttempts` / `dispatchFailures` | NestJS Orchestrator | Total AI dispatch attempts and failures |
| `orchestration.abandonedJobs` / `leaseExpirations` / `jobRecoveryCount` | Reconciler | Expired job leases detected, recovered, or abandoned |
| `orchestration.duplicateDispatchCount` / `deadLetterCount` | Orchestrator | Idempotent replay detections and dead-lettered jobs |
| `orchestration.pythonWorkerAvailability` | Health Gauge (`0`/`1`) | Live reachability of internal Python AI service |

Structured recovery events logged without secrets: `transcription.job.lease_recovered`, `transcription.job.lease_extended_healthy`, `transcription.job.stale_commit_rejected`, `transcription.job.stale_fencing_rejected`, `transcription.job.abandoned_recovered`, `transcription.job.abandoned_dead_lettered`, `transcription.job.reconcile_ai_unavailable_deferred`, `transcription.job.reconcile_ai_unavailable_recovered`, `outbox_relay.retry_scheduled`, `outbox_relay.event_dead_lettered`.

---

## 3. OpenTelemetry Readiness

- NestJS `HttpAiTranscriptionClient` propagates W3C `traceparent`, `X-Request-Id`, and `X-Correlation-Id` headers on every internal request.
- Python validates incoming `traceparent` headers (`sanitize_traceparent`) and attaches them to structured log entries so OpenTelemetry SDK instrumentation (`opentelemetry-instrumentation-fastapi` + OTLP exporter via `OTEL_EXPORTER_OTLP_ENDPOINT`) can be activated in Phase 05.2+ without altering service contracts or log schemas.
