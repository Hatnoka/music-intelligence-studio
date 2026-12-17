from __future__ import annotations

import os
import socket
import tempfile
from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class AIServiceSettings(BaseSettings):
    """Centralized, environment-driven configuration for the Python AI Transcription Service.

    Never embeds hardcoded production secrets. In staging/production environments:
    - `internal_auth_secret` MUST be >= 32 characters.
    - `redis_url` MUST be provided for shared nonce replay protection and job leases.
    - `fail_closed_on_redis_error` MUST remain True.
    - `enable_mock_provider` MUST remain False.
    """

    model_config = SettingsConfigDict(
        env_prefix="AI_",
        case_sensitive=False,
        extra="ignore",
    )

    app_env: Literal["development", "test", "staging", "production"] = "development"
    service_name: str = "mis-ai-transcription"
    service_version: str = "0.2.1"
    port: int = Field(default=8000, ge=1, le=65535)
    worker_instance_id: str = Field(
        default_factory=lambda: f"ai-worker-{socket.gethostname()}-{os.getpid()}"
    )

    # Internal HMAC-SHA256 authentication (with optional overlapping secondary secret for rotation)
    internal_auth_secret: SecretStr | None = None
    internal_auth_secondary_secret: SecretStr | None = None
    internal_auth_max_skew_seconds: int = Field(default=300, ge=10, le=3600)
    allowed_caller_services: str = "mis-api"

    # Shared Redis ephemeral execution state & atomic nonce replay protection
    redis_url: SecretStr | None = None
    fail_closed_on_redis_error: bool = True

    # Execution, lease & security limits
    max_request_body_bytes: int = Field(default=1_048_576, ge=4096, le=10_485_760)
    max_concurrent_jobs: int = Field(default=4, ge=1, le=64)
    default_inference_timeout_sec: float = Field(default=120.0, gt=0.0, le=1800.0)
    job_lease_seconds: int = Field(default=30, ge=2, le=600)
    job_heartbeat_interval_seconds: float = Field(default=5.0, ge=0.2, le=120.0)
    job_state_ttl_seconds: int = Field(default=86400, ge=60, le=604800)
    shutdown_grace_seconds: float = Field(default=15.0, ge=0.05, le=120.0)

    # Model artifact root directory (strictly bounded against path traversal)
    model_artifacts_dir: Path = Field(default=Path("/var/lib/mis-ai/models"))

    # Private S3-compatible object storage for audio preprocessing (least-privilege worker creds)
    s3_endpoint: str = "http://127.0.0.1:9000"
    s3_region: str = "us-east-1"
    s3_access_key_id: SecretStr | None = None
    s3_secret_access_key: SecretStr | None = None
    s3_force_path_style: bool = True
    s3_timeout_sec: float = Field(default=30.0, gt=0.0, le=300.0)

    # Hardened FFmpeg audio preprocessing limits & isolated temp storage
    preprocessing_tmp_dir: Path = Field(
        default_factory=lambda: Path(tempfile.gettempdir()) / "mis-ai-prep"
    )
    max_concurrent_preprocessing_jobs: int = Field(default=2, ge=1, le=32)
    preprocessing_timeout_sec: float = Field(default=120.0, gt=0.0, le=1800.0)
    ffmpeg_threads: int = Field(default=2, ge=1, le=8)
    ffmpeg_max_memory_mb: int = Field(default=1024, ge=128, le=8192)

    # Provider registration flags & real piano ONNX engine configuration
    enable_mock_provider: bool = False
    enable_basic_pitch_provider: bool = False
    basic_pitch_artifact_location: str = "basic_pitch/icassp_2022/nmp.onnx"
    basic_pitch_artifact_sha256: str = (
        "2c3c1d144bfa61ad236e92e169c13535c880469a12a047d4e73451f2c059a0ec"
    )
    onnx_intra_op_threads: int = Field(default=4, ge=1, le=16)
    min_available_ram_mb: int = Field(default=128, ge=32, le=16384)
    transcription_segment_duration_sec: float = Field(default=30.0, ge=2.0, le=600.0)
    transcription_segment_overlap_sec: float = Field(default=2.0, ge=0.0, le=30.0)
    default_piano_model_id: str | None = None
    default_piano_model_version: str | None = None

    @property
    def allowed_caller_service_set(self) -> frozenset[str]:
        return frozenset(s.strip() for s in self.allowed_caller_services.split(",") if s.strip())

    @property
    def effective_s3_access_key_id(self) -> str:
        if self.s3_access_key_id is not None:
            return self.s3_access_key_id.get_secret_value()
        return "CHANGE_ME_LOCAL_DEV_ONLY"

    @property
    def effective_s3_secret_access_key(self) -> str:
        if self.s3_secret_access_key is not None:
            return self.s3_secret_access_key.get_secret_value()
        return "CHANGE_ME_LOCAL_DEV_ONLY"

    @model_validator(mode="after")
    def _validate_security_posture(self) -> AIServiceSettings:
        if self.app_env in ("staging", "production"):
            if self.internal_auth_secret is None:
                raise ValueError(
                    "AI_INTERNAL_AUTH_SECRET is required in staging/production environments."
                )
            if len(self.internal_auth_secret.get_secret_value()) < 32:
                raise ValueError(
                    "AI_INTERNAL_AUTH_SECRET must be at least 32 characters in staging/production."
                )
            if self.redis_url is None:
                raise ValueError(
                    "AI_REDIS_URL is required in staging/production for shared nonce & job leases."
                )
            if not self.fail_closed_on_redis_error:
                raise ValueError(
                    "AI_FAIL_CLOSED_ON_REDIS_ERROR must be True in staging/production."
                )
            if self.enable_mock_provider:
                raise ValueError(
                    "AI_ENABLE_MOCK_PROVIDER must be false in staging/production environments."
                )
            if self.s3_access_key_id is None or self.s3_secret_access_key is None:
                raise ValueError(
                    "AI_S3_ACCESS_KEY_ID and AI_S3_SECRET_ACCESS_KEY are required in "
                    "staging/production environments."
                )
        return self
