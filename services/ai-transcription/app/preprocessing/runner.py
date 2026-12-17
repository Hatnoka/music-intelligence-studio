from __future__ import annotations

import asyncio
import logging
import time
import uuid
from abc import ABC, abstractmethod
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from pydantic import BaseModel, ConfigDict
from redis.asyncio import Redis

from app.config import AIServiceSettings
from app.execution.job_store import (
    _LUA_ATOMIC_CLAIM,
    _LUA_FENCED_FINALIZE,
    _LUA_FENCED_UPDATE,
    ClaimOutcome,
)
from app.observability.logging import StructuredEventLogger
from app.observability.metrics import MetricsCollector
from app.preprocessing.processor import HardenedAudioPreprocessor
from app.preprocessing.profiles import PreprocessingProfileRegistry
from app.preprocessing.schemas import (
    PreprocessingError,
    PreprocessingErrorCode,
    PreprocessingJobAcceptedResponse,
    PreprocessingJobStatusResponse,
    PreprocessingPipelineException,
    PreprocessingRequest,
    PreprocessingResult,
)
from app.schemas.contracts import JobExecutionStatus


class StoredPreprocessingState(BaseModel):
    """Ephemeral Redis state for audio preprocessing (PostgreSQL remains sole authority)."""

    model_config = ConfigDict(extra="forbid")

    job_id: str
    correlation_id: str
    request_id: str
    profile_id: str
    profile_version: str
    status: JobExecutionStatus
    attempt: int = 1
    lease_owner: str | None = None
    lease_expires_at: datetime | None = None
    heartbeat_at: datetime | None = None
    accepted_at: datetime
    started_at: datetime | None = None
    completed_at: datetime | None = None
    result: PreprocessingResult | None = None
    error: PreprocessingError | None = None

    def to_status_response(self) -> PreprocessingJobStatusResponse:
        return PreprocessingJobStatusResponse(
            job_id=self.job_id,
            correlation_id=self.correlation_id,
            status=self.status,
            profile_id=self.profile_id,
            profile_version=self.profile_version,
            fencing_generation=self.attempt,
            lease_owner=self.lease_owner,
            lease_expires_at=self.lease_expires_at,
            heartbeat_at=self.heartbeat_at,
            accepted_at=self.accepted_at,
            started_at=self.started_at,
            completed_at=self.completed_at,
            result=self.result,
            error=self.error,
        )


@dataclass(frozen=True)
class PreprocessingClaimDecision:
    outcome: ClaimOutcome
    state: StoredPreprocessingState
    lease_token: str | None


class PreprocessingStateStore(ABC):
    @abstractmethod
    async def atomic_claim_job(
        self,
        *,
        job_id: str,
        initial_state: StoredPreprocessingState,
        lease_token: str,
        lease_seconds: int,
        ttl_seconds: int,
    ) -> PreprocessingClaimDecision: ...

    @abstractmethod
    async def update_running_state(
        self,
        *,
        job_id: str,
        lease_token: str,
        updated_state: StoredPreprocessingState,
        lease_seconds: int,
        ttl_seconds: int,
    ) -> bool: ...

    @abstractmethod
    async def fenced_finalize_job(
        self,
        *,
        job_id: str,
        lease_token: str,
        final_state: StoredPreprocessingState,
        ttl_seconds: int,
    ) -> bool: ...

    @abstractmethod
    async def get_job(self, job_id: str) -> StoredPreprocessingState | None: ...

    @abstractmethod
    async def close(self) -> None: ...


class InMemoryPreprocessingStateStore(PreprocessingStateStore):
    def __init__(self) -> None:
        self._jobs: dict[str, StoredPreprocessingState] = {}
        self._locks: dict[str, tuple[str, float]] = {}
        self._mu = asyncio.Lock()

    async def atomic_claim_job(
        self,
        *,
        job_id: str,
        initial_state: StoredPreprocessingState,
        lease_token: str,
        lease_seconds: int,
        ttl_seconds: int,
    ) -> PreprocessingClaimDecision:
        _ = ttl_seconds
        now = time.time()
        async with self._mu:
            cur = self._jobs.get(job_id)
            lock_entry = self._locks.get(job_id)
            lock_alive = lock_entry is not None and lock_entry[1] > now

            if cur is None:
                self._locks[job_id] = (lease_token, now + lease_seconds)
                self._jobs[job_id] = initial_state
                return PreprocessingClaimDecision("CLAIMED_NEW", initial_state, lease_token)

            if cur.status == JobExecutionStatus.SUCCEEDED:
                return PreprocessingClaimDecision("ALREADY_TERMINAL", cur, None)

            if (
                cur.status == JobExecutionStatus.FAILED
                and cur.error is not None
                and not cur.error.retryable
            ):
                return PreprocessingClaimDecision("ALREADY_TERMINAL", cur, None)

            if cur.status in (JobExecutionStatus.QUEUED, JobExecutionStatus.RUNNING) and lock_alive:
                return PreprocessingClaimDecision("ALREADY_ACTIVE", cur, None)

            outcome: ClaimOutcome = (
                "CLAIMED_RECOVERY"
                if cur.status in (JobExecutionStatus.QUEUED, JobExecutionStatus.RUNNING)
                else "CLAIMED_RETRY"
            )
            claimed = initial_state.model_copy(
                update={
                    "attempt": max(cur.attempt + 1, initial_state.attempt),
                    "accepted_at": cur.accepted_at,
                }
            )
            self._locks[job_id] = (lease_token, now + lease_seconds)
            self._jobs[job_id] = claimed
            return PreprocessingClaimDecision(outcome, claimed, lease_token)

    async def update_running_state(
        self,
        *,
        job_id: str,
        lease_token: str,
        updated_state: StoredPreprocessingState,
        lease_seconds: int,
        ttl_seconds: int,
    ) -> bool:
        _ = ttl_seconds
        now = time.time()
        async with self._mu:
            lock_entry = self._locks.get(job_id)
            if lock_entry is None or lock_entry[0] != lease_token or lock_entry[1] <= now:
                return False
            self._locks[job_id] = (lease_token, now + lease_seconds)
            self._jobs[job_id] = updated_state
            return True

    async def fenced_finalize_job(
        self,
        *,
        job_id: str,
        lease_token: str,
        final_state: StoredPreprocessingState,
        ttl_seconds: int,
    ) -> bool:
        _ = ttl_seconds
        now = time.time()
        async with self._mu:
            cur = self._jobs.get(job_id)
            if cur is not None:
                if cur.status == JobExecutionStatus.SUCCEEDED:
                    return False
                if final_state.attempt < cur.attempt:
                    return False
            lock_entry = self._locks.get(job_id)
            if lock_entry is None or lock_entry[0] != lease_token or lock_entry[1] <= now:
                return False
            self._jobs[job_id] = final_state
            self._locks.pop(job_id, None)
            return True

    async def get_job(self, job_id: str) -> StoredPreprocessingState | None:
        async with self._mu:
            cur = self._jobs.get(job_id)
            if cur is None:
                return None
            if cur.status in (JobExecutionStatus.QUEUED, JobExecutionStatus.RUNNING):
                lock_entry = self._locks.get(job_id)
                if lock_entry is None or lock_entry[1] <= time.time():
                    return cur.model_copy(update={"lease_owner": None, "lease_expires_at": None})
            return cur

    async def close(self) -> None:
        return None


class RedisPreprocessingStateStore(PreprocessingStateStore):
    """Reuses atomic Lua claim, heartbeat & monotonic fencing scripts on `mis:ai:prep:`."""

    def __init__(
        self,
        redis_client: Redis,
        *,
        key_prefix: str = "mis:ai:prep:",
        owns_client: bool = False,
    ) -> None:
        self._client = redis_client
        self._prefix = key_prefix
        self._owns_client = owns_client

    def _job_key(self, job_id: str) -> str:
        return f"{self._prefix}job:{job_id}"

    def _lock_key(self, job_id: str) -> str:
        return f"{self._prefix}lock:{job_id}"

    async def atomic_claim_job(
        self,
        *,
        job_id: str,
        initial_state: StoredPreprocessingState,
        lease_token: str,
        lease_seconds: int,
        ttl_seconds: int,
    ) -> PreprocessingClaimDecision:
        raw_res: Any = await self._client.eval(  # type: ignore[misc]
            _LUA_ATOMIC_CLAIM,
            2,
            self._job_key(job_id),
            self._lock_key(job_id),
            initial_state.model_dump_json(),
            lease_token,
            str(lease_seconds),
            str(ttl_seconds),
        )
        outcome: ClaimOutcome = raw_res[0]
        state = StoredPreprocessingState.model_validate_json(raw_res[1])
        claimed_token = (
            lease_token if outcome in ("CLAIMED_NEW", "CLAIMED_RECOVERY", "CLAIMED_RETRY") else None
        )
        return PreprocessingClaimDecision(outcome=outcome, state=state, lease_token=claimed_token)

    async def update_running_state(
        self,
        *,
        job_id: str,
        lease_token: str,
        updated_state: StoredPreprocessingState,
        lease_seconds: int,
        ttl_seconds: int,
    ) -> bool:
        updated: Any = await self._client.eval(  # type: ignore[misc]
            _LUA_FENCED_UPDATE,
            2,
            self._job_key(job_id),
            self._lock_key(job_id),
            lease_token,
            updated_state.model_dump_json(),
            str(lease_seconds),
            str(ttl_seconds),
        )
        return int(updated) == 1

    async def fenced_finalize_job(
        self,
        *,
        job_id: str,
        lease_token: str,
        final_state: StoredPreprocessingState,
        ttl_seconds: int,
    ) -> bool:
        committed: Any = await self._client.eval(  # type: ignore[misc]
            _LUA_FENCED_FINALIZE,
            2,
            self._job_key(job_id),
            self._lock_key(job_id),
            lease_token,
            final_state.model_dump_json(),
            str(ttl_seconds),
        )
        return int(committed) == 1

    async def get_job(self, job_id: str) -> StoredPreprocessingState | None:
        raw = await self._client.get(self._job_key(job_id))
        if raw is None:
            return None
        state = StoredPreprocessingState.model_validate_json(raw)
        if state.status in (JobExecutionStatus.QUEUED, JobExecutionStatus.RUNNING):
            pttl_ms = await self._client.pttl(self._lock_key(job_id))
            if pttl_ms <= 0:
                return state.model_copy(update={"lease_owner": None, "lease_expires_at": None})
        return state

    async def close(self) -> None:
        if self._owns_client:
            await self._client.aclose()


class AsyncAudioPreprocessingRunner:
    """Durable, lease-fenced, bounded-concurrency async FFmpeg audio preprocessing runner."""

    def __init__(
        self,
        *,
        settings: AIServiceSettings,
        profile_registry: PreprocessingProfileRegistry,
        preprocessor: HardenedAudioPreprocessor,
        metrics: MetricsCollector,
        logger: StructuredEventLogger,
        state_store: PreprocessingStateStore | None = None,
    ) -> None:
        self._settings = settings
        self._profiles = profile_registry
        self._preprocessor = preprocessor
        self._metrics = metrics
        self._logger = logger
        self._store: PreprocessingStateStore = state_store or InMemoryPreprocessingStateStore()
        self._semaphore = asyncio.Semaphore(settings.max_concurrent_preprocessing_jobs)
        self._local_tasks: dict[str, asyncio.Task[None]] = {}
        self._accepting_jobs = True

    @property
    def is_accepting_jobs(self) -> bool:
        return self._accepting_jobs

    async def submit_job(
        self, request: PreprocessingRequest, *, traceparent: str | None = None
    ) -> PreprocessingJobAcceptedResponse:
        if not self._accepting_jobs:
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.INTERNAL_ERROR,
                    message="Audio preprocessing worker is shutting down.",
                    retryable=True,
                )
            )

        profile = self._profiles.resolve(request.profile_id, request.profile_version)
        now = datetime.now(UTC)
        lease_expires = now + timedelta(seconds=self._settings.job_lease_seconds)
        lease_token = f"{self._settings.worker_instance_id}:{uuid.uuid4().hex}"

        candidate = StoredPreprocessingState(
            job_id=request.job_id,
            correlation_id=request.correlation_id,
            request_id=request.request_id,
            profile_id=profile.profile_id,
            profile_version=profile.profile_version,
            status=JobExecutionStatus.QUEUED,
            attempt=request.fencing_generation,
            lease_owner=self._settings.worker_instance_id,
            lease_expires_at=lease_expires,
            heartbeat_at=now,
            accepted_at=now,
        )

        decision = await self._store.atomic_claim_job(
            job_id=request.job_id,
            initial_state=candidate,
            lease_token=lease_token,
            lease_seconds=self._settings.job_lease_seconds,
            ttl_seconds=self._settings.job_state_ttl_seconds,
        )

        if decision.outcome in ("ALREADY_ACTIVE", "ALREADY_TERMINAL"):
            self._metrics.record_duplicate_dispatch()
            self._logger.log_event(
                event="audio.preprocessing.idempotent_replay",
                request_id=request.request_id,
                correlation_id=request.correlation_id,
                transcription_job_id=request.job_id,
                execution_status=decision.state.status.value,
                traceparent=traceparent,
                extra={"claim_outcome": decision.outcome, "attempt": decision.state.attempt},
            )
            return PreprocessingJobAcceptedResponse(
                job_id=decision.state.job_id,
                correlation_id=decision.state.correlation_id,
                status=decision.state.status,
                profile_id=decision.state.profile_id,
                profile_version=decision.state.profile_version,
                fencing_generation=decision.state.attempt,
                idempotent_replay=True,
                accepted_at=decision.state.accepted_at,
            )

        if decision.outcome == "CLAIMED_RECOVERY":
            self._metrics.record_lease_recovery()
        elif decision.outcome == "CLAIMED_RETRY":
            self._metrics.record_job_retry()

        active_token = decision.lease_token or lease_token
        task = asyncio.create_task(
            self._execute_job(
                claimed_state=decision.state,
                lease_token=active_token,
                request=request,
                traceparent=traceparent,
            ),
            name=f"mis-preprocessing-{request.job_id}",
        )
        self._local_tasks[request.job_id] = task
        jid = request.job_id

        def _cleanup(_t: asyncio.Task[None]) -> None:
            self._local_tasks.pop(jid, None)

        task.add_done_callback(_cleanup)

        self._logger.log_event(
            event="audio.preprocessing.accepted",
            request_id=request.request_id,
            correlation_id=request.correlation_id,
            transcription_job_id=request.job_id,
            execution_status=decision.state.status.value,
            traceparent=traceparent,
            extra={
                "claim_outcome": decision.outcome,
                "profile_id": profile.profile_id,
                "profile_version": profile.profile_version,
                "fencing_generation": decision.state.attempt,
            },
        )

        return PreprocessingJobAcceptedResponse(
            job_id=decision.state.job_id,
            correlation_id=decision.state.correlation_id,
            status=decision.state.status,
            profile_id=decision.state.profile_id,
            profile_version=decision.state.profile_version,
            fencing_generation=decision.state.attempt,
            idempotent_replay=False,
            accepted_at=decision.state.accepted_at,
        )

    async def get_job_status(self, job_id: str) -> PreprocessingJobStatusResponse | None:
        stored = await self._store.get_job(job_id)
        return stored.to_status_response() if stored is not None else None

    async def wait_for_job(
        self, job_id: str, timeout: float = 15.0
    ) -> PreprocessingJobStatusResponse | None:
        task = self._local_tasks.get(job_id)
        if task is not None and not task.done():
            await asyncio.wait_for(asyncio.shield(task), timeout=timeout)
        return await self.get_job_status(job_id)

    async def _heartbeat_loop(
        self,
        *,
        job_id: str,
        lease_token: str,
        running_state: StoredPreprocessingState,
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
                renewed = running_state.model_copy(
                    update={
                        "heartbeat_at": now,
                        "lease_expires_at": now
                        + timedelta(seconds=self._settings.job_lease_seconds),
                    }
                )
                ok = await self._store.update_running_state(
                    job_id=job_id,
                    lease_token=lease_token,
                    updated_state=renewed,
                    lease_seconds=self._settings.job_lease_seconds,
                    ttl_seconds=self._settings.job_state_ttl_seconds,
                )
                if not ok:
                    break

    async def _execute_job(
        self,
        *,
        claimed_state: StoredPreprocessingState,
        lease_token: str,
        request: PreprocessingRequest,
        traceparent: str | None,
    ) -> None:
        stop_hb = asyncio.Event()
        hb_task: asyncio.Task[None] | None = None
        current_state = claimed_state

        try:
            async with self._semaphore:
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
                        stop_event=stop_hb,
                    )
                )

                result = await self._preprocessor.preprocess(request)

                final_state = current_state.model_copy(
                    update={
                        "status": JobExecutionStatus.SUCCEEDED,
                        "completed_at": datetime.now(UTC),
                        "lease_owner": None,
                        "lease_expires_at": None,
                        "result": result,
                        "error": None,
                    }
                )
                committed = await self._store.fenced_finalize_job(
                    job_id=request.job_id,
                    lease_token=lease_token,
                    final_state=final_state,
                    ttl_seconds=self._settings.job_state_ttl_seconds,
                )
                self._logger.log_event(
                    level=logging.INFO if committed else logging.WARNING,
                    event=(
                        "audio.preprocessing.succeeded"
                        if committed
                        else "audio.preprocessing.stale_commit_rejected"
                    ),
                    request_id=request.request_id,
                    correlation_id=request.correlation_id,
                    transcription_job_id=request.job_id,
                    execution_status=(
                        JobExecutionStatus.SUCCEEDED.value if committed else "FENCED_REJECTED"
                    ),
                    duration_ms=result.processing_duration_ms,
                    traceparent=traceparent,
                )

        except asyncio.CancelledError:
            err = PreprocessingError(
                error_code=PreprocessingErrorCode.JOB_CANCELLED,
                message="Audio preprocessing was cancelled due to worker shutdown.",
                retryable=True,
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

        except PreprocessingPipelineException as prep_err:
            status_val = (
                JobExecutionStatus.TIMED_OUT
                if prep_err.error.error_code == PreprocessingErrorCode.PREPROCESSING_TIMEOUT
                else JobExecutionStatus.FAILED
            )
            final_state = current_state.model_copy(
                update={
                    "status": status_val,
                    "completed_at": datetime.now(UTC),
                    "lease_owner": None,
                    "lease_expires_at": None,
                    "error": prep_err.error,
                }
            )
            await self._store.fenced_finalize_job(
                job_id=request.job_id,
                lease_token=lease_token,
                final_state=final_state,
                ttl_seconds=self._settings.job_state_ttl_seconds,
            )
            self._logger.log_event(
                level=logging.WARNING,
                event="audio.preprocessing.failed",
                request_id=request.request_id,
                correlation_id=request.correlation_id,
                transcription_job_id=request.job_id,
                execution_status=status_val.value,
                error_code=prep_err.error.error_code.value,
                traceparent=traceparent,
            )

        except Exception as exc:
            err = PreprocessingError(
                error_code=PreprocessingErrorCode.INTERNAL_ERROR,
                message=f"Unexpected preprocessing failure: {type(exc).__name__}",
                retryable=True,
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
            self._logger.log_event(
                level=logging.ERROR,
                event="audio.preprocessing.internal_error",
                request_id=request.request_id,
                correlation_id=request.correlation_id,
                transcription_job_id=request.job_id,
                execution_status=JobExecutionStatus.FAILED.value,
                error_code=PreprocessingErrorCode.INTERNAL_ERROR.value,
                traceparent=traceparent,
            )

        finally:
            stop_hb.set()
            if hb_task is not None and not hb_task.done():
                hb_task.cancel()
                await asyncio.gather(hb_task, return_exceptions=True)

    async def shutdown(self, grace_period_sec: float | None = None) -> None:
        self._accepting_jobs = False
        grace = (
            grace_period_sec
            if grace_period_sec is not None
            else self._settings.shutdown_grace_seconds
        )
        pending = [t for t in self._local_tasks.values() if not t.done()]
        if pending:
            _done, still = await asyncio.wait(pending, timeout=grace)
            for t in still:
                t.cancel()
            if still:
                await asyncio.gather(*still, return_exceptions=True)
        await self._store.close()
