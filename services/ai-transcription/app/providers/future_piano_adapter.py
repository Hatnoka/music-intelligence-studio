from __future__ import annotations

from abc import abstractmethod
from pathlib import Path
from typing import Any

from app.providers.artifact_loader import verify_artifact_sha256
from app.providers.base import TranscriptionProvider, TranscriptionProviderException
from app.schemas.contracts import (
    ModelMetadata,
    TranscriptionError,
    TranscriptionErrorCode,
    TranscriptionRequest,
)
from app.schemas.result import TranscriptionResult


class ExternalPianoModelAdapter(TranscriptionProvider):
    """Extension boundary for real piano transcription models in Phase 05.2+.

    Enforces safe model artifact SHA-256 verification before loading weights and separates:
    1. Controlled artifact verification (`verify_artifact_sha256`).
    2. Model weight loading (`_load_weights`).
    3. Audio decoding via controlled internal storage access (`_prepare_audio`).
    4. Raw model inference (`_run_inference`).
    5. Normalization into canonical `TranscriptionResult` (`_normalize_output`).

    NOTE: Does NOT depend on Spotify Basic Pitch, TensorFlow, or PyTorch — concrete model
    implementations plug into this boundary via optional runtime extras in Phase 05.2+.
    """

    def __init__(self, *, metadata: ModelMetadata, artifacts_root: Path) -> None:
        self._metadata = metadata
        self._artifacts_root = artifacts_root
        self._initialized = False

    def get_metadata(self) -> ModelMetadata:
        return self._metadata

    async def initialize(self) -> None:
        if self._metadata.artifact_location is None or self._metadata.artifact_sha256 is None:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.MODEL_INIT_FAILED,
                    message=(
                        "Real model adapter requires configured artifact_location "
                        "and artifact_sha256."
                    ),
                    retryable=False,
                    provider_id=self._metadata.provider_id,
                    model_id=self._metadata.model_id,
                    model_version=self._metadata.model_version,
                )
            )
        verified_path = verify_artifact_sha256(
            self._artifacts_root,
            self._metadata.artifact_location,
            self._metadata.artifact_sha256,
            provider_id=self._metadata.provider_id,
            model_id=self._metadata.model_id,
            model_version=self._metadata.model_version,
        )
        await self._load_weights(verified_path)
        self._initialized = True

    @abstractmethod
    async def _load_weights(self, verified_artifact_path: Path) -> None:
        """Load verified model artifact into CPU/GPU memory."""

    @abstractmethod
    async def _run_inference(self, request: TranscriptionRequest) -> Any:
        """Execute model-specific audio inference and return raw predictions."""

    @abstractmethod
    def _normalize_output(
        self, request: TranscriptionRequest, raw_output: Any
    ) -> TranscriptionResult:
        """Convert provider-specific predictions into canonical TranscriptionResult v1.0.0."""

    async def transcribe(self, request: TranscriptionRequest) -> TranscriptionResult:
        if not self._initialized:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.PROVIDER_UNAVAILABLE,
                    message="Provider has not been initialized.",
                    retryable=True,
                    provider_id=self._metadata.provider_id,
                    model_id=self._metadata.model_id,
                    model_version=self._metadata.model_version,
                )
            )
        raw_output = await self._run_inference(request)
        return self._normalize_output(request, raw_output)
