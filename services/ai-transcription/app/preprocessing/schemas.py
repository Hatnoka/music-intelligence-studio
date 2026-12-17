from __future__ import annotations

import math
from datetime import datetime
from enum import StrEnum
from typing import Any, Final, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.schemas.contracts import INTERNAL_CONTRACT_VERSION, JobExecutionStatus

PREPROCESSING_RESULT_SCHEMA_VERSION: Final[Literal["1.0.0"]] = "1.0.0"


class PreprocessingErrorCode(StrEnum):
    EMPTY_AUDIO_FILE = "EMPTY_AUDIO_FILE"
    FILE_TOO_LARGE = "FILE_TOO_LARGE"
    DURATION_EXCEEDS_LIMIT = "DURATION_EXCEEDS_LIMIT"
    INVALID_DURATION = "INVALID_DURATION"
    UNSUPPORTED_SAMPLE_RATE = "UNSUPPORTED_SAMPLE_RATE"
    UNSUPPORTED_CHANNELS = "UNSUPPORTED_CHANNELS"
    UNSUPPORTED_AUDIO_FORMAT = "UNSUPPORTED_AUDIO_FORMAT"
    UNSUPPORTED_EXTENSION = "UNSUPPORTED_EXTENSION"
    UNRECOGNIZED_MAGIC_SIGNATURE = "UNRECOGNIZED_MAGIC_SIGNATURE"
    MIME_SPOOFING_DETECTED = "MIME_SPOOFING_DETECTED"
    CORRUPTED_AUDIO = "CORRUPTED_AUDIO"
    INVALID_CONTAINER_METADATA = "INVALID_CONTAINER_METADATA"
    ORIGINAL_SHA256_MISMATCH = "ORIGINAL_SHA256_MISMATCH"
    PATH_SECURITY_VIOLATION = "PATH_SECURITY_VIOLATION"
    CROSS_WORKSPACE_ACCESS_DENIED = "CROSS_WORKSPACE_ACCESS_DENIED"
    PROFILE_NOT_FOUND = "PROFILE_NOT_FOUND"
    PREPROCESSING_TIMEOUT = "PREPROCESSING_TIMEOUT"
    FFMPEG_EXECUTION_FAILED = "FFMPEG_EXECUTION_FAILED"
    OBJECT_STORAGE_UNAVAILABLE = "OBJECT_STORAGE_UNAVAILABLE"
    ARTIFACT_INTEGRITY_FAILED = "ARTIFACT_INTEGRITY_FAILED"
    JOB_CANCELLED = "JOB_CANCELLED"
    INTERNAL_ERROR = "INTERNAL_ERROR"


class PreprocessingProfile(BaseModel):
    """Immutable, versioned audio preprocessing profile decoupled from ML model providers."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    profile_id: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9][a-z0-9_-]*$")
    profile_version: str = Field(min_length=1, max_length=32)
    display_name: str = Field(min_length=1, max_length=120)
    description: str = Field(min_length=1, max_length=500)
    target_format: Literal["wav"] = "wav"
    target_codec: Literal["pcm_s16le"] = "pcm_s16le"
    target_bit_depth: Literal[16] = 16
    target_sample_rate_hz: int = Field(ge=8000, le=192000)
    target_channels: int = Field(ge=1, le=2)
    # Musical integrity invariants: never silently trim silence or apply destructive denoise
    trim_silence: Literal[False] = False
    apply_denoise: Literal[False] = False
    max_segment_duration_sec: float = Field(gt=0.0, le=1800.0)
    segment_overlap_sec: float = Field(default=0.0, ge=0.0, le=10.0)
    max_file_size_bytes: int = Field(gt=0, le=524_288_000)
    max_duration_sec: float = Field(gt=0.0, le=7200.0)
    min_sample_rate_hz: int = Field(default=8000, ge=8000, le=192000)
    max_sample_rate_hz: int = Field(default=192000, ge=8000, le=384000)
    min_channels: int = Field(default=1, ge=1, le=16)
    max_channels: int = Field(default=8, ge=1, le=16)
    allowed_extensions: tuple[str, ...] = ("wav", "mp3", "flac", "m4a", "aac", "ogg")
    allowed_formats: tuple[str, ...] = ("wav", "mp3", "flac", "m4a", "aac", "ogg")
    is_default: bool = False


class AudioValidationReport(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    valid: bool
    original_filename: str | None = None
    file_extension: str | None = None
    declared_mime_type: str | None = None
    detected_magic_signature: str | None = None
    detected_mime_type: str | None = None
    container_format: str | None = None
    codec_name: str | None = None
    file_size_bytes: int = Field(ge=0)
    duration_ms: int | None = Field(default=None, ge=0)
    sample_rate_hz: int | None = Field(default=None, ge=0)
    channels: int | None = Field(default=None, ge=0)
    bit_rate_bps: int | None = Field(default=None, ge=0)
    bit_depth: int | None = Field(default=None, ge=0)
    audio_stream_count: int = Field(default=0, ge=0)
    original_sha256_verified: bool = False
    checks_passed: list[str] = Field(default_factory=list)
    rejection_code: PreprocessingErrorCode | None = None
    rejection_reason: str | None = None


class SignalAnalysisMetrics(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    peak_dbfs: float | None = Field(default=None, le=0.5)
    rms_dbfs: float | None = Field(default=None, le=0.5)
    clipping_detected: bool
    clipped_sample_count: int = Field(ge=0)
    clipped_sample_ratio: float = Field(ge=0.0, le=1.0)
    silence_ratio: float = Field(ge=0.0, le=1.0)
    leading_silence_ms: int = Field(ge=0)
    trailing_silence_ms: int = Field(ge=0)
    is_mostly_silent: bool

    @field_validator("peak_dbfs", "rms_dbfs", "clipped_sample_ratio", "silence_ratio")
    @classmethod
    def _ensure_finite(cls, v: float | None) -> float | None:
        if v is not None and not math.isfinite(v):
            raise ValueError("Signal metric must be finite.")
        return v


class AudioSegmentArtifact(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    segment_index: int = Field(ge=0)
    start_ms: int = Field(ge=0)
    end_ms: int = Field(gt=0)
    duration_ms: int = Field(gt=0)
    storage_bucket: str = Field(min_length=3, max_length=128)
    storage_key: str = Field(min_length=5, max_length=512)
    sha256_hex: str = Field(pattern=r"^[a-fA-F0-9]{64}$")
    byte_size: int = Field(gt=0)
    peak_dbfs: float | None = None
    rms_dbfs: float | None = None
    clipping_detected: bool = False
    is_mostly_silent: bool = False


class PreprocessingError(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    error_code: PreprocessingErrorCode
    message: str = Field(min_length=1, max_length=1000)
    retryable: bool
    validation_report: AudioValidationReport | None = None
    details: dict[str, Any] = Field(default_factory=dict)


def _assert_safe_object_key(key: str, *, expected_prefix: str, label: str) -> str:
    lower = key.lower()
    if (
        ".." in key
        or key.startswith("/")
        or key.startswith("\\")
        or "\\" in key
        or "://" in lower
        or "\x00" in key
        or not key.startswith(expected_prefix)
    ):
        raise ValueError(
            f"{label} must stay strictly within '{expected_prefix}' without traversal or URLs."
        )
    return key


class PreprocessingRequest(BaseModel):
    """Versioned internal API request from NestJS orchestrator to Python preprocessing pipeline."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    contract_version: Literal["1.0"] = INTERNAL_CONTRACT_VERSION
    job_id: str = Field(min_length=1, max_length=128)
    workspace_id: str = Field(min_length=1, max_length=128, pattern=r"^[a-zA-Z0-9_-]+$")
    media_asset_id: str = Field(min_length=1, max_length=128, pattern=r"^[a-zA-Z0-9_-]+$")
    correlation_id: str = Field(min_length=1, max_length=128)
    request_id: str = Field(min_length=1, max_length=128)
    fencing_generation: int = Field(default=1, ge=1)
    profile_id: str = Field(default="piano_transcription_v1", min_length=1, max_length=64)
    profile_version: str | None = Field(default=None, max_length=32)
    storage_bucket: str = Field(min_length=3, max_length=128, pattern=r"^[a-z0-9][a-z0-9.-]*$")
    source_storage_key: str = Field(min_length=5, max_length=512)
    output_storage_prefix: str = Field(min_length=5, max_length=512)
    expected_original_sha256: str = Field(pattern=r"^[a-fA-F0-9]{64}$")
    original_filename: str | None = Field(default=None, max_length=255)
    declared_mime_type: str | None = Field(default=None, max_length=128)
    max_file_size_bytes: int | None = Field(default=None, gt=0, le=524_288_000)
    max_duration_sec: float | None = Field(default=None, gt=0.0, le=7200.0)
    max_segment_duration_sec: float | None = Field(default=None, gt=0.5, le=1800.0)
    timeout_sec: float | None = Field(default=None, gt=0.0, le=1800.0)
    options: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _validate_workspace_key_boundaries(self) -> PreprocessingRequest:
        _assert_safe_object_key(
            self.source_storage_key,
            expected_prefix=f"workspaces/{self.workspace_id}/original/",
            label="source_storage_key",
        )
        _assert_safe_object_key(
            self.output_storage_prefix,
            expected_prefix=f"workspaces/{self.workspace_id}/derived/",
            label="output_storage_prefix",
        )
        return self


class PreprocessingResult(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    result_schema_version: Literal["1.0.0"] = PREPROCESSING_RESULT_SCHEMA_VERSION
    job_id: str
    workspace_id: str
    media_asset_id: str
    correlation_id: str
    profile_id: str
    profile_version: str
    ffmpeg_version: str
    original_sha256: str = Field(pattern=r"^[a-fA-F0-9]{64}$")
    processed_storage_bucket: str
    processed_storage_key: str
    processed_sha256: str = Field(pattern=r"^[a-fA-F0-9]{64}$")
    processed_byte_size: int = Field(gt=0)
    duration_ms: int = Field(gt=0)
    sample_rate_hz: int = Field(ge=8000, le=192000)
    channels: int = Field(ge=1, le=2)
    codec_name: str
    bit_depth: int = Field(ge=8, le=64)
    signal_analysis: SignalAnalysisMetrics
    segments: list[AudioSegmentArtifact] = Field(default_factory=list)
    validation_report: AudioValidationReport
    processing_parameters: dict[str, Any] = Field(default_factory=dict)
    warnings: list[str] = Field(default_factory=list)
    started_at: datetime
    completed_at: datetime
    processing_duration_ms: float = Field(ge=0.0)


class PreprocessingJobAcceptedResponse(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    contract_version: Literal["1.0"] = INTERNAL_CONTRACT_VERSION
    job_id: str
    correlation_id: str
    status: JobExecutionStatus
    profile_id: str
    profile_version: str
    fencing_generation: int = Field(default=1, ge=1)
    idempotent_replay: bool = False
    accepted_at: datetime


class PreprocessingJobStatusResponse(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    contract_version: Literal["1.0"] = INTERNAL_CONTRACT_VERSION
    job_id: str
    correlation_id: str
    status: JobExecutionStatus
    profile_id: str
    profile_version: str
    fencing_generation: int = Field(default=1, ge=1)
    lease_owner: str | None = None
    lease_expires_at: datetime | None = None
    heartbeat_at: datetime | None = None
    accepted_at: datetime
    started_at: datetime | None = None
    completed_at: datetime | None = None
    result: PreprocessingResult | None = None
    error: PreprocessingError | None = None


class PreprocessingPipelineException(Exception):
    """Typed failure thrown during audio validation or FFmpeg preprocessing."""

    def __init__(self, error: PreprocessingError) -> None:
        super().__init__(error.message)
        self.error = error
