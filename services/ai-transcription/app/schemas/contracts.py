from __future__ import annotations

from datetime import datetime
from enum import StrEnum
from typing import Any, Final, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.schemas.capabilities import AudioFormat, InstrumentType, ProviderCapabilities
from app.schemas.result import TranscriptionResult

INTERNAL_CONTRACT_VERSION: Final[Literal["1.0"]] = "1.0"


class ModelStatus(StrEnum):
    AVAILABLE = "AVAILABLE"
    DISABLED = "DISABLED"
    DEPRECATED = "DEPRECATED"
    FAILED = "FAILED"


class RuntimeRequirements(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    cpu_cores: float = Field(gt=0.0)
    memory_mb: int = Field(ge=64)
    gpu_required: bool = False
    gpu_memory_mb: int | None = Field(default=None, ge=0)
    python_version: str = Field(min_length=3, max_length=32)


class ModelMetadata(BaseModel):
    """Complete model identity, capabilities, artifact provenance, and status manifest."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    provider_id: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9][a-z0-9_-]*$")
    model_id: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9][a-z0-9._-]*$")
    model_version: str = Field(min_length=1, max_length=64)
    display_name: str = Field(min_length=1, max_length=120)
    instrument_support: tuple[InstrumentType, ...] = Field(min_length=1)
    capabilities: ProviderCapabilities
    runtime_requirements: RuntimeRequirements
    artifact_location: str | None = Field(
        default=None,
        max_length=512,
        description="Relative path under model_artifacts_dir or controlled artifact URI.",
    )
    model_config_params: dict[str, Any] = Field(default_factory=dict)
    artifact_sha256: str | None = Field(default=None, pattern=r"^[a-fA-F0-9]{64}$")
    framework: str = Field(min_length=1, max_length=64)
    framework_version: str = Field(min_length=1, max_length=64)
    precision_mode: Literal["fp32", "fp16", "bf16", "int8", "deterministic"] = "fp32"
    status: ModelStatus = ModelStatus.AVAILABLE
    is_default: bool = False
    is_test_provider: bool = False


class ModelHealthStatus(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    provider_id: str
    model_id: str
    model_version: str
    healthy: bool
    initialized: bool
    status: ModelStatus
    checked_at: datetime
    latency_ms: float = Field(ge=0.0)
    details: str | None = None


class TranscriptionErrorCode(StrEnum):
    PROVIDER_UNAVAILABLE = "PROVIDER_UNAVAILABLE"
    MODEL_DISABLED = "MODEL_DISABLED"
    MODEL_NOT_FOUND = "MODEL_NOT_FOUND"
    MODEL_VERSION_MISMATCH = "MODEL_VERSION_MISMATCH"
    MODEL_INIT_FAILED = "MODEL_INIT_FAILED"
    ARTIFACT_CHECKSUM_MISMATCH = "ARTIFACT_CHECKSUM_MISMATCH"
    INSUFFICIENT_RESOURCES = "INSUFFICIENT_RESOURCES"
    INVALID_AUDIO_INPUT = "INVALID_AUDIO_INPUT"
    UNSUPPORTED_INSTRUMENT = "UNSUPPORTED_INSTRUMENT"
    INFERENCE_TIMEOUT = "INFERENCE_TIMEOUT"
    INFERENCE_FAILED = "INFERENCE_FAILED"
    INVALID_RESULT = "INVALID_RESULT"
    CONCURRENCY_LIMIT_EXCEEDED = "CONCURRENCY_LIMIT_EXCEEDED"
    JOB_CANCELLED = "JOB_CANCELLED"
    INTERNAL_ERROR = "INTERNAL_ERROR"


class TranscriptionError(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    error_code: TranscriptionErrorCode
    message: str = Field(min_length=1, max_length=500)
    retryable: bool
    provider_id: str | None = None
    model_id: str | None = None
    model_version: str | None = None
    details: dict[str, Any] = Field(default_factory=dict)


class AudioSourceReference(BaseModel):
    """Controlled internal reference to a verified private object storage asset.

    Explicitly forbids arbitrary URLs, absolute filesystem paths, or path traversal segments.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    media_asset_id: str = Field(min_length=1, max_length=128)
    storage_bucket: str = Field(min_length=3, max_length=128, pattern=r"^[a-z0-9][a-z0-9.-]*$")
    storage_key: str = Field(min_length=5, max_length=512)
    expected_sha256: str = Field(pattern=r"^[a-fA-F0-9]{64}$")
    byte_size: int = Field(gt=0)
    audio_format: AudioFormat
    duration_ms: float = Field(gt=0.0)
    sample_rate_hz: int = Field(ge=8000, le=384000)
    channels: int = Field(ge=1, le=16)
    # Optional Phase 05.2 verified preprocessing provenance (workspaces/<id>/derived/)
    preprocessing_job_id: str | None = Field(default=None, max_length=128)
    preprocessing_profile_id: str | None = Field(default=None, max_length=64)
    preprocessing_profile_version: str | None = Field(default=None, max_length=32)
    processed_storage_bucket: str | None = Field(
        default=None, min_length=3, max_length=128, pattern=r"^[a-z0-9][a-z0-9.-]*$"
    )
    processed_storage_key: str | None = Field(default=None, min_length=5, max_length=512)
    processed_sha256: str | None = Field(default=None, pattern=r"^[a-fA-F0-9]{64}$")

    @field_validator("storage_key", "processed_storage_key")
    @classmethod
    def _validate_safe_storage_key(cls, v: str | None) -> str | None:
        if v is None:
            return None
        lower = v.lower()
        if (
            ".." in v
            or v.startswith("/")
            or v.startswith("\\")
            or "://" in lower
            or "\x00" in v
            or not v.startswith("workspaces/")
        ):
            raise ValueError(
                "storage_key must be a canonical relative workspaces/<id>/... key "
                "without path traversal or URLs."
            )
        return v


class TranscriptionRequest(BaseModel):
    """Versioned internal API request from NestJS orchestrator to Python AI service (v1.0)."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    contract_version: Literal["1.0"] = INTERNAL_CONTRACT_VERSION
    job_id: str = Field(min_length=1, max_length=128)
    correlation_id: str = Field(min_length=1, max_length=128)
    request_id: str = Field(min_length=1, max_length=128)
    provider_id: str | None = Field(default=None, max_length=64)
    model_id: str | None = Field(default=None, max_length=64)
    model_version: str | None = Field(default=None, max_length=64)
    instrument: InstrumentType = InstrumentType.PIANO
    fencing_generation: int = Field(default=1, ge=1)
    audio_source: AudioSourceReference
    timeout_sec: float | None = Field(default=None, gt=0.0, le=1800.0)
    options: dict[str, Any] = Field(default_factory=dict)


class JobExecutionStatus(StrEnum):
    ACCEPTED = "ACCEPTED"
    QUEUED = "QUEUED"
    RUNNING = "RUNNING"
    SUCCEEDED = "SUCCEEDED"
    FAILED = "FAILED"
    TIMED_OUT = "TIMED_OUT"
    CANCELLED = "CANCELLED"


class JobAcceptedResponse(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    contract_version: Literal["1.0"] = INTERNAL_CONTRACT_VERSION
    job_id: str
    correlation_id: str
    status: JobExecutionStatus
    provider_id: str
    model_id: str
    model_version: str
    fencing_generation: int = Field(default=1, ge=1)
    idempotent_replay: bool = False
    accepted_at: datetime


class JobStatusResponse(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    contract_version: Literal["1.0"] = INTERNAL_CONTRACT_VERSION
    job_id: str
    correlation_id: str
    status: JobExecutionStatus
    provider_id: str
    model_id: str
    model_version: str
    fencing_generation: int = Field(default=1, ge=1)
    lease_owner: str | None = None
    lease_expires_at: datetime | None = None
    heartbeat_at: datetime | None = None
    accepted_at: datetime
    started_at: datetime | None = None
    completed_at: datetime | None = None
    result: TranscriptionResult | None = None
    error: TranscriptionError | None = None
