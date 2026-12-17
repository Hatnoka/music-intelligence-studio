from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, status

from app.execution.job_runner import AsyncTranscriptionJobRunner
from app.observability.metrics import MetricsCollector
from app.preprocessing.profiles import PreprocessingProfileRegistry
from app.preprocessing.runner import AsyncAudioPreprocessingRunner
from app.preprocessing.schemas import (
    PreprocessingErrorCode,
    PreprocessingJobAcceptedResponse,
    PreprocessingJobStatusResponse,
    PreprocessingPipelineException,
    PreprocessingProfile,
    PreprocessingRequest,
)
from app.providers.base import TranscriptionProviderException
from app.providers.registry import ModelRegistry
from app.schemas.contracts import (
    JobAcceptedResponse,
    JobStatusResponse,
    ModelHealthStatus,
    ModelMetadata,
    TranscriptionErrorCode,
    TranscriptionRequest,
)
from app.security.internal_auth import InternalAuthVerifier

_ERROR_CODE_TO_HTTP_STATUS: dict[TranscriptionErrorCode, int] = {
    TranscriptionErrorCode.MODEL_NOT_FOUND: status.HTTP_404_NOT_FOUND,
    TranscriptionErrorCode.MODEL_VERSION_MISMATCH: status.HTTP_409_CONFLICT,
    TranscriptionErrorCode.MODEL_DISABLED: status.HTTP_409_CONFLICT,
    TranscriptionErrorCode.UNSUPPORTED_INSTRUMENT: status.HTTP_422_UNPROCESSABLE_CONTENT,
    TranscriptionErrorCode.INVALID_AUDIO_INPUT: status.HTTP_422_UNPROCESSABLE_CONTENT,
    TranscriptionErrorCode.PROVIDER_UNAVAILABLE: status.HTTP_503_SERVICE_UNAVAILABLE,
    TranscriptionErrorCode.INSUFFICIENT_RESOURCES: status.HTTP_503_SERVICE_UNAVAILABLE,
    TranscriptionErrorCode.CONCURRENCY_LIMIT_EXCEEDED: status.HTTP_429_TOO_MANY_REQUESTS,
}


_PREP_ERROR_CODE_TO_HTTP_STATUS: dict[PreprocessingErrorCode, int] = {
    PreprocessingErrorCode.PROFILE_NOT_FOUND: status.HTTP_404_NOT_FOUND,
    PreprocessingErrorCode.CROSS_WORKSPACE_ACCESS_DENIED: status.HTTP_403_FORBIDDEN,
    PreprocessingErrorCode.PATH_SECURITY_VIOLATION: status.HTTP_422_UNPROCESSABLE_CONTENT,
    PreprocessingErrorCode.OBJECT_STORAGE_UNAVAILABLE: status.HTTP_503_SERVICE_UNAVAILABLE,
}


def build_internal_router(
    *,
    auth_verifier: InternalAuthVerifier,
    registry: ModelRegistry,
    runner: AsyncTranscriptionJobRunner,
    metrics: MetricsCollector,
    profile_registry: PreprocessingProfileRegistry | None = None,
    preprocessing_runner: AsyncAudioPreprocessingRunner | None = None,
) -> APIRouter:
    router = APIRouter()

    async def require_internal_auth(request: Request) -> str:
        return await auth_verifier.verify_request(request)

    @router.get("/health/live", tags=["health"])
    async def health_live() -> dict[str, str]:
        return {"status": "ok"}

    @router.get("/health/ready", tags=["health"])
    async def health_ready() -> dict[str, Any]:
        health_list = await registry.health_check_all()
        any_healthy = any(h.healthy for h in health_list) if health_list else False
        ready = runner.is_accepting_jobs and (any_healthy or len(health_list) == 0)
        return {
            "status": "ready" if ready else "degraded",
            "accepting_jobs": runner.is_accepting_jobs,
            "registered_models": len(health_list),
            "healthy_models": sum(1 for h in health_list if h.healthy),
        }

    @router.get(
        "/internal/v1/models",
        response_model=list[ModelMetadata],
        dependencies=[Depends(require_internal_auth)],
        tags=["internal-models"],
    )
    async def list_models() -> list[ModelMetadata]:
        return registry.list_models()

    @router.get(
        "/internal/v1/models/health",
        response_model=list[ModelHealthStatus],
        dependencies=[Depends(require_internal_auth)],
        tags=["internal-models"],
    )
    async def models_health() -> list[ModelHealthStatus]:
        return await registry.health_check_all()

    @router.post(
        "/internal/v1/transcriptions/jobs",
        response_model=JobAcceptedResponse,
        status_code=status.HTTP_202_ACCEPTED,
        dependencies=[Depends(require_internal_auth)],
        tags=["internal-transcriptions"],
    )
    async def submit_transcription_job(
        payload: TranscriptionRequest, request: Request
    ) -> JobAcceptedResponse:
        traceparent = request.headers.get("traceparent")
        try:
            return await runner.submit_job(payload, traceparent=traceparent)
        except TranscriptionProviderException as exc:
            http_status = _ERROR_CODE_TO_HTTP_STATUS.get(
                exc.error.error_code, status.HTTP_500_INTERNAL_SERVER_ERROR
            )
            raise HTTPException(
                status_code=http_status,
                detail=exc.error.model_dump(mode="json"),
            ) from exc

    @router.get(
        "/internal/v1/transcriptions/jobs/{job_id}",
        response_model=JobStatusResponse,
        dependencies=[Depends(require_internal_auth)],
        tags=["internal-transcriptions"],
    )
    async def get_transcription_job(job_id: str) -> JobStatusResponse:
        job = await runner.get_job_status(job_id)
        if job is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={
                    "error_code": "JOB_NOT_FOUND",
                    "message": f"Transcription job '{job_id}' was not found.",
                },
            )
        return job

    @router.get(
        "/internal/v1/preprocessing/profiles",
        response_model=list[PreprocessingProfile],
        dependencies=[Depends(require_internal_auth)],
        tags=["internal-preprocessing"],
    )
    async def list_preprocessing_profiles() -> list[PreprocessingProfile]:
        if profile_registry is None:
            return []
        return profile_registry.list_profiles()

    @router.post(
        "/internal/v1/preprocessing/jobs",
        response_model=PreprocessingJobAcceptedResponse,
        status_code=status.HTTP_202_ACCEPTED,
        dependencies=[Depends(require_internal_auth)],
        tags=["internal-preprocessing"],
    )
    async def submit_preprocessing_job(
        payload: PreprocessingRequest, request: Request
    ) -> PreprocessingJobAcceptedResponse:
        if preprocessing_runner is None:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail={
                    "error_code": "PREPROCESSING_UNAVAILABLE",
                    "message": "Audio preprocessing runner is not enabled.",
                },
            )
        traceparent = request.headers.get("traceparent")
        try:
            return await preprocessing_runner.submit_job(payload, traceparent=traceparent)
        except PreprocessingPipelineException as exc:
            http_status = _PREP_ERROR_CODE_TO_HTTP_STATUS.get(
                exc.error.error_code, status.HTTP_422_UNPROCESSABLE_CONTENT
            )
            raise HTTPException(
                status_code=http_status,
                detail=exc.error.model_dump(mode="json"),
            ) from exc

    @router.get(
        "/internal/v1/preprocessing/jobs/{job_id}",
        response_model=PreprocessingJobStatusResponse,
        dependencies=[Depends(require_internal_auth)],
        tags=["internal-preprocessing"],
    )
    async def get_preprocessing_job(job_id: str) -> PreprocessingJobStatusResponse:
        if preprocessing_runner is None:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail={
                    "error_code": "PREPROCESSING_UNAVAILABLE",
                    "message": "Audio preprocessing runner is not enabled.",
                },
            )
        job = await preprocessing_runner.get_job_status(job_id)
        if job is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={
                    "error_code": "JOB_NOT_FOUND",
                    "message": f"Audio preprocessing job '{job_id}' was not found.",
                },
            )
        return job

    @router.get(
        "/internal/v1/metrics",
        dependencies=[Depends(require_internal_auth)],
        tags=["internal-observability"],
    )
    async def get_metrics() -> dict[str, Any]:
        return metrics.snapshot()

    return router
