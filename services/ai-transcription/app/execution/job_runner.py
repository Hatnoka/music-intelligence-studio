from __future__ import annotations

import asyncio
import logging
import time
import uuid
from datetime import UTC, datetime, timedelta

from pydantic import ValidationError

from app.config import AIServiceSettings
from app.execution.job_store import (
    ExecutionStateStore,
    InMemoryExecutionStateStore,
    StoredJobState,
)
from app.observability.logging import StructuredEventLogger
from app.observability.metrics import MetricsCollector
from app.providers.base import TranscriptionProvider, TranscriptionProviderException
from app.providers.registry import ModelRegistry
from app.schemas.contracts import (
    JobAcceptedResponse,
    JobExecutionStatus,
    JobStatusResponse,
    ModelMetadata,
    TranscriptionError,
    TranscriptionErrorCode,
    TranscriptionRequest,
)
from app.schemas.result import TranscriptionResult


class AsyncTranscriptionJobRunner:
    """Durable, lease-fenced, bounded-concurrency async inference executor.

    - Shared `ExecutionStateStore` (Redis in multi-replica/production; in-memory in unit tests).
    - Atomic job claim via Lua script prevents concurrent claims while a lease is live;
      expired leases allow recovery with a higher fencing generation.
    - Periodic lease heartbeat keeps active ownership alive; expired leases permit safe recovery.
    - Fenced terminal commits ensure stale workers cannot overwrite a recovered/SUCCEEDED job.
    """

    def __init__(
        self,
        *,
        settings: AIServiceSettings,
        registry: ModelRegistry,
        metrics: MetricsCollector,
        logger: StructuredEventLogger,
        state_store: ExecutionStateStore | None = None,
    ) -> None:
        self._settings = settings
        self._registry = registry
        self._metrics = metrics
        self._logger = logger
        self._store: ExecutionStateStore = state_store or InMemoryExecutionStateStore()
        self._semaphore = asyncio.Semaphore(settings.max_concurrent_jobs)
        self._local_tasks: dict[str, asyncio.Task[None]] = {}
        self._accepting_jobs = True

    @property
    def is_accepting_jobs(self) -> bool:
        return self._accepting_jobs

    def _validate_request_against_capabilities(
        self, request: TranscriptionRequest, metadata: ModelMetadata
    ) -> None:
        caps = metadata.capabilities
        audio = request.audio_source

        if audio.audio_format not in caps.supported_input_formats:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.INVALID_AUDIO_INPUT,
                    message=(
                        f"Audio format '{audio.audio_format.value}' is not supported "
                        f"by {metadata.model_id}."
                    ),
                    retryable=False,
                    provider_id=metadata.provider_id,
                    model_id=metadata.model_id,
                    model_version=metadata.model_version,
                )
            )

        if audio.byte_size > caps.max_file_size_bytes:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.INVALID_AUDIO_INPUT,
                    message=(
                        f"Audio byte_size ({audio.byte_size}) exceeds model maximum "
                        f"({caps.max_file_size_bytes})."
                    ),
                    retryable=False,
                    provider_id=metadata.provider_id,
                    model_id=metadata.model_id,
                    model_version=metadata.model_version,
                )
            )

        if (audio.duration_ms / 1000.0) > caps.max_duration_sec:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.INVALID_AUDIO_INPUT,
                    message=f"Audio duration exceeds model maximum ({caps.max_duration_sec}s).",
                    retryable=False,
                    provider_id=metadata.provider_id,
                    model_id=metadata.model_id,
                    model_version=metadata.model_version,
                )
            )

        if not (caps.min_sample_rate_hz <= audio.sample_rate_hz <= caps.max_sample_rate_hz):
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.INVALID_AUDIO_INPUT,
                    message=(
                        f"Audio sample_rate_hz ({audio.sample_rate_hz}) outside supported range "
                        f"[{caps.min_sample_rate_hz}, {caps.max_sample_rate_hz}]."
                    ),
                    retryable=False,
                    provider_id=metadata.provider_id,
                    model_id=metadata.model_id,
                    model_version=metadata.model_version,
                )
            )

    async def submit_job(
        self, request: TranscriptionRequest, *, traceparent: str | None = None
    ) -> JobAcceptedResponse:
        if not self._accepting_jobs:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.PROVIDER_UNAVAILABLE,
                    message="AI worker is shutting down and not accepting new jobs.",
                    retryable=True,
                )
            )

        provider, metadata = self._registry.select_provider(
            instrument=request.instrument,
            provider_id=request.provider_id,
            model_id=request.model_id,
            model_version=request.model_version,
        )
        self._validate_request_against_capabilities(request, metadata)

        now = datetime.now(UTC)
        lease_expires = now + timedelta(seconds=self._settings.job_lease_seconds)
        lease_token = f"{self._settings.worker_instance_id}:{uuid.uuid4().hex}"

        candidate_state = StoredJobState(
            job_id=request.job_id,
            correlation_id=request.correlation_id,
            request_id=request.request_id,
            provider_id=metadata.provider_id,
            model_id=metadata.model_id,
            model_version=metadata.model_version,
            status=JobExecutionStatus.QUEUED,
            attempt=request.fencing_generation,
            lease_owner=self._settings.worker_instance_id,
            lease_expires_at=lease_expires,
            heartbeat_at=now,
            accepted_at=now,
        )

        decision = await self._store.atomic_claim_job(
            job_id=request.job_id,
            initial_state=candidate_state,
            lease_token=lease_token,
            lease_seconds=self._settings.job_lease_seconds,
            ttl_seconds=self._settings.job_state_ttl_seconds,
        )

        if decision.outcome in ("ALREADY_ACTIVE", "ALREADY_TERMINAL"):
            self._metrics.record_duplicate_dispatch()
            self._logger.log_event(
                event="transcription.job.idempotent_replay",
                request_id=request.request_id,
                correlation_id=request.correlation_id,
                transcription_job_id=request.job_id,
                provider_id=decision.state.provider_id,
                model_id=decision.state.model_id,
                model_version=decision.state.model_version,
                execution_status=decision.state.status.value,
                traceparent=traceparent,
                extra={"claim_outcome": decision.outcome, "attempt": decision.state.attempt},
            )
            return JobAcceptedResponse(
                job_id=decision.state.job_id,
                correlation_id=decision.state.correlation_id,
                status=decision.state.status,
                provider_id=decision.state.provider_id,
                model_id=decision.state.model_id,
                model_version=decision.state.model_version,
                fencing_generation=decision.state.attempt,
                idempotent_replay=True,
                accepted_at=decision.state.accepted_at,
            )

        if decision.outcome == "CLAIMED_RECOVERY":
            self._metrics.record_lease_recovery()
            self._logger.log_event(
                level=logging.WARNING,
                event="transcription.job.lease_recovered",
                request_id=request.request_id,
                correlation_id=request.correlation_id,
                transcription_job_id=request.job_id,
                provider_id=metadata.provider_id,
                model_id=metadata.model_id,
                model_version=metadata.model_version,
                execution_status=decision.state.status.value,
                traceparent=traceparent,
                extra={
                    "attempt": decision.state.attempt,
                    "new_lease_owner": self._settings.worker_instance_id,
                },
            )
        elif decision.outcome == "CLAIMED_RETRY":
            self._metrics.record_job_retry()

        enqueue_perf = time.perf_counter()
        active_token = decision.lease_token or lease_token
        task = asyncio.create_task(
            self._execute_job(
                claimed_state=decision.state,
                lease_token=active_token,
                request=request,
                provider=provider,
                metadata=metadata,
                enqueue_perf=enqueue_perf,
                traceparent=traceparent,
            ),
            name=f"mis-transcription-{request.job_id}",
        )
        self._local_tasks[request.job_id] = task
        jid = request.job_id

        def _cleanup_task(_t: asyncio.Task[None]) -> None:
            self._local_tasks.pop(jid, None)

        task.add_done_callback(_cleanup_task)

        self._logger.log_event(
            event="transcription.job.accepted",
            request_id=request.request_id,
            correlation_id=request.correlation_id,
            transcription_job_id=request.job_id,
            provider_id=metadata.provider_id,
            model_id=metadata.model_id,
            model_version=metadata.model_version,
            execution_status=decision.state.status.value,
            traceparent=traceparent,
            extra={"claim_outcome": decision.outcome, "attempt": decision.state.attempt},
        )

        return JobAcceptedResponse(
            job_id=decision.state.job_id,
            correlation_id=decision.state.correlation_id,
            status=decision.state.status,
            provider_id=decision.state.provider_id,
            model_id=decision.state.model_id,
            model_version=decision.state.model_version,
            fencing_generation=decision.state.attempt,
            idempotent_replay=False,
            accepted_at=decision.state.accepted_at,
        )

    async def get_job_status(self, job_id: str) -> JobStatusResponse | None:
        stored = await self._store.get_job(job_id)
        return stored.to_status_response() if stored is not None else None

    async def wait_for_job(self, job_id: str, timeout: float = 10.0) -> JobStatusResponse | None:
        """Test/internal helper to await completion of an in-process task."""
        task = self._local_tasks.get(job_id)
        if task is not None and not task.done():
            await asyncio.wait_for(asyncio.shield(task), timeout=timeout)
        return await self.get_job_status(job_id)

    async def _heartbeat_loop(
        self,
        *,
        job_id: str,
        lease_token: str,
        running_state: StoredJobState,
        stop_event: asyncio.Event,
    ) -> None:
        interval = min(
            self._settings.job_heartbeat_interval_seconds,
            max(0.2, self._settings.job_lease_seconds / 3.0),
        )
        while not stop_event.is_set():
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=interval)
                break
            except TimeoutError:
                now = datetime.now(UTC)
                renewed_state = running_state.model_copy(
                    update={
                        "heartbeat_at": now,
                        "lease_expires_at": now
                        + timedelta(seconds=self._settings.job_lease_seconds),
                    }
                )
                ok = await self._store.update_running_state(
                    job_id=job_id,
                    lease_token=lease_token,
                    updated_state=renewed_state,
                    lease_seconds=self._settings.job_lease_seconds,
                    ttl_seconds=self._settings.job_state_ttl_seconds,
                )
                if not ok:
                    break

    async def _execute_job(
        self,
        *,
        claimed_state: StoredJobState,
        lease_token: str,
        request: TranscriptionRequest,
        provider: TranscriptionProvider,
        metadata: ModelMetadata,
        enqueue_perf: float,
        traceparent: str | None,
    ) -> None:
        effective_timeout = request.timeout_sec or self._settings.default_inference_timeout_sec
        infer_start: float | None = None
        stop_heartbeat = asyncio.Event()
        hb_task: asyncio.Task[None] | None = None
        current_state = claimed_state

        try:
            async with self._semaphore:
                queue_wait_ms = (time.perf_counter() - enqueue_perf) * 1000.0
                self._metrics.record_queue_wait(queue_wait_ms)
                now = datetime.now(UTC)
                current_state = claimed_state.model_copy(
                    update={
                        "status": JobExecutionStatus.RUNNING,
                        "started_at": now,
                        "heartbeat_at": now,
                        "lease_expires_at": now
                        + timedelta(seconds=self._settings.job_lease_seconds),
                    }
                )
                still_owner = await self._store.update_running_state(
                    job_id=request.job_id,
                    lease_token=lease_token,
                    updated_state=current_state,
                    lease_seconds=self._settings.job_lease_seconds,
                    ttl_seconds=self._settings.job_state_ttl_seconds,
                )
                if not still_owner:
                    return

                hb_task = asyncio.create_task(
                    self._heartbeat_loop(
                        job_id=request.job_id,
                        lease_token=lease_token,
                        running_state=current_state,
                        stop_event=stop_heartbeat,
                    )
                )

                load_ms = await self._registry.ensure_initialized(
                    metadata.provider_id, metadata.model_id, metadata.model_version
                )
                if load_ms is not None:
                    self._metrics.record_model_load(load_ms)
                    self._metrics.set_provider_availability(
                        metadata.provider_id, metadata.model_id, metadata.model_version, True
                    )

                infer_start = time.perf_counter()
                raw_result = await asyncio.wait_for(
                    provider.transcribe(request), timeout=effective_timeout
                )
                infer_duration_ms = (time.perf_counter() - infer_start) * 1000.0

                try:
                    dumped = raw_result.model_dump()
                    if isinstance(dumped.get("processing_metadata"), dict):
                        dumped["processing_metadata"]["queue_wait_ms"] = round(queue_wait_ms, 3)
                    validated = TranscriptionResult.model_validate(dumped)
                except ValidationError as val_err:
                    raise TranscriptionProviderException(
                        TranscriptionError(
                            error_code=TranscriptionErrorCode.INVALID_RESULT,
                            message=(
                                "Provider returned a malformed transcription result that failed "
                                "canonical schema validation."
                            ),
                            retryable=False,
                            provider_id=metadata.provider_id,
                            model_id=metadata.model_id,
                            model_version=metadata.model_version,
                            details={"validation_errors_count": len(val_err.errors())},
                        )
                    ) from val_err

                final_state = current_state.model_copy(
                    update={
                        "status": JobExecutionStatus.SUCCEEDED,
                        "completed_at": datetime.now(UTC),
                        "lease_owner": None,
                        "lease_expires_at": None,
                        "result": validated,
                        "error": None,
                    }
                )
                committed = await self._store.fenced_finalize_job(
                    job_id=request.job_id,
                    lease_token=lease_token,
                    final_state=final_state,
                    ttl_seconds=self._settings.job_state_ttl_seconds,
                )
                if committed:
                    self._metrics.record_inference_success(infer_duration_ms)
                    self._logger.log_event(
                        event="transcription.job.succeeded",
                        request_id=request.request_id,
                        correlation_id=request.correlation_id,
                        transcription_job_id=request.job_id,
                        provider_id=metadata.provider_id,
                        model_id=metadata.model_id,
                        model_version=metadata.model_version,
                        execution_status=JobExecutionStatus.SUCCEEDED.value,
                        duration_ms=infer_duration_ms,
                        traceparent=traceparent,
                    )
                else:
                    self._logger.log_event(
                        level=logging.WARNING,
                        event="transcription.job.stale_commit_rejected",
                        request_id=request.request_id,
                        correlation_id=request.correlation_id,
                        transcription_job_id=request.job_id,
                        provider_id=metadata.provider_id,
                        model_id=metadata.model_id,
                        model_version=metadata.model_version,
                        execution_status="FENCED_REJECTED",
                        traceparent=traceparent,
                    )

        except TimeoutError:
            elapsed_ms = (
                (time.perf_counter() - infer_start) * 1000.0
                if infer_start is not None
                else effective_timeout * 1000.0
            )
            err = TranscriptionError(
                error_code=TranscriptionErrorCode.INFERENCE_TIMEOUT,
                message=f"Inference exceeded timeout of {effective_timeout}s.",
                retryable=True,
                provider_id=metadata.provider_id,
                model_id=metadata.model_id,
                model_version=metadata.model_version,
            )
            final_state = current_state.model_copy(
                update={
                    "status": JobExecutionStatus.TIMED_OUT,
                    "completed_at": datetime.now(UTC),
                    "lease_owner": None,
                    "lease_expires_at": None,
                    "error": err,
                }
            )
            await self._store.fenced_finalize_job(
                job_id=request.job_id,
                lease_token=lease_token,
                final_state=final_state,
                ttl_seconds=self._settings.job_state_ttl_seconds,
            )
            self._metrics.record_inference_failure(elapsed_ms, timed_out=True)
            self._logger.log_event(
                level=logging.WARNING,
                event="transcription.job.timed_out",
                request_id=request.request_id,
                correlation_id=request.correlation_id,
                transcription_job_id=request.job_id,
                provider_id=metadata.provider_id,
                model_id=metadata.model_id,
                model_version=metadata.model_version,
                execution_status=JobExecutionStatus.TIMED_OUT.value,
                duration_ms=elapsed_ms,
                error_code=TranscriptionErrorCode.INFERENCE_TIMEOUT.value,
                traceparent=traceparent,
            )

        except asyncio.CancelledError:
            elapsed_ms = (time.perf_counter() - infer_start) * 1000.0 if infer_start else 0.0
            err = TranscriptionError(
                error_code=TranscriptionErrorCode.JOB_CANCELLED,
                message="Inference job was cancelled due to worker shutdown.",
                retryable=True,
                provider_id=metadata.provider_id,
                model_id=metadata.model_id,
                model_version=metadata.model_version,
            )
            final_state = current_state.model_copy(
                update={
                    "status": JobExecutionStatus.CANCELLED,
                    "completed_at": datetime.now(UTC),
                    "lease_owner": None,
                    "lease_expires_at": None,
                    "error": err,
                }
            )
            await self._store.fenced_finalize_job(
                job_id=request.job_id,
                lease_token=lease_token,
                final_state=final_state,
                ttl_seconds=self._settings.job_state_ttl_seconds,
            )
            self._metrics.record_inference_failure(elapsed_ms)
            self._logger.log_event(
                level=logging.WARNING,
                event="transcription.job.cancelled",
                request_id=request.request_id,
                correlation_id=request.correlation_id,
                transcription_job_id=request.job_id,
                provider_id=metadata.provider_id,
                model_id=metadata.model_id,
                model_version=metadata.model_version,
                execution_status=JobExecutionStatus.CANCELLED.value,
                duration_ms=elapsed_ms,
                error_code=TranscriptionErrorCode.JOB_CANCELLED.value,
                traceparent=traceparent,
            )

        except TranscriptionProviderException as prov_err:
            elapsed_ms = (time.perf_counter() - infer_start) * 1000.0 if infer_start else 0.0
            final_state = current_state.model_copy(
                update={
                    "status": JobExecutionStatus.FAILED,
                    "completed_at": datetime.now(UTC),
                    "lease_owner": None,
                    "lease_expires_at": None,
                    "error": prov_err.error,
                }
            )
            await self._store.fenced_finalize_job(
                job_id=request.job_id,
                lease_token=lease_token,
                final_state=final_state,
                ttl_seconds=self._settings.job_state_ttl_seconds,
            )
            if prov_err.error.error_code in (
                TranscriptionErrorCode.MODEL_INIT_FAILED,
                TranscriptionErrorCode.PROVIDER_UNAVAILABLE,
            ):
                self._metrics.set_provider_availability(
                    metadata.provider_id, metadata.model_id, metadata.model_version, False
                )
            self._metrics.record_inference_failure(elapsed_ms)
            self._logger.log_event(
                level=logging.ERROR,
                event="transcription.job.failed",
                request_id=request.request_id,
                correlation_id=request.correlation_id,
                transcription_job_id=request.job_id,
                provider_id=metadata.provider_id,
                model_id=metadata.model_id,
                model_version=metadata.model_version,
                execution_status=JobExecutionStatus.FAILED.value,
                duration_ms=elapsed_ms,
                error_code=prov_err.error.error_code.value,
                traceparent=traceparent,
            )

        except Exception as exc:
            elapsed_ms = (time.perf_counter() - infer_start) * 1000.0 if infer_start else 0.0
            err = TranscriptionError(
                error_code=TranscriptionErrorCode.INTERNAL_ERROR,
                message=f"Unexpected inference execution error: {type(exc).__name__}",
                retryable=True,
                provider_id=metadata.provider_id,
                model_id=metadata.model_id,
                model_version=metadata.model_version,
            )
            final_state = current_state.model_copy(
                update={
                    "status": JobExecutionStatus.FAILED,
                    "completed_at": datetime.now(UTC),
                    "lease_owner": None,
                    "lease_expires_at": None,
                    "error": err,
                }
            )
            await self._store.fenced_finalize_job(
                job_id=request.job_id,
                lease_token=lease_token,
                final_state=final_state,
                ttl_seconds=self._settings.job_state_ttl_seconds,
            )
            self._metrics.record_inference_failure(elapsed_ms)
            self._logger.log_event(
                level=logging.ERROR,
                event="transcription.job.internal_error",
                request_id=request.request_id,
                correlation_id=request.correlation_id,
                transcription_job_id=request.job_id,
                provider_id=metadata.provider_id,
                model_id=metadata.model_id,
                model_version=metadata.model_version,
                execution_status=JobExecutionStatus.FAILED.value,
                duration_ms=elapsed_ms,
                error_code=TranscriptionErrorCode.INTERNAL_ERROR.value,
                traceparent=traceparent,
            )

        finally:
            stop_heartbeat.set()
            if hb_task is not None and not hb_task.done():
                hb_task.cancel()
                await asyncio.gather(hb_task, return_exceptions=True)

    async def shutdown(self, grace_period_sec: float | None = None) -> None:
        """Stops accepting jobs, drains up to grace period, releases leases, and shuts down."""
        self._accepting_jobs = False
        grace = (
            grace_period_sec
            if grace_period_sec is not None
            else self._settings.shutdown_grace_seconds
        )
        pending_tasks = [t for t in self._local_tasks.values() if not t.done()]
        if pending_tasks:
            _done, still_running = await asyncio.wait(pending_tasks, timeout=grace)
            for task in still_running:
                task.cancel()
            if still_running:
                await asyncio.gather(*still_running, return_exceptions=True)

        await self._registry.shutdown_all()
        await self._store.close()
