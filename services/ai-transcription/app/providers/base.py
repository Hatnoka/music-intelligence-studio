from __future__ import annotations

from abc import ABC, abstractmethod

from app.schemas.contracts import (
    ModelHealthStatus,
    ModelMetadata,
    TranscriptionError,
    TranscriptionRequest,
)
from app.schemas.result import TranscriptionResult


class TranscriptionProviderException(Exception):
    """Structured exception carrying a typed TranscriptionError."""

    def __init__(self, error: TranscriptionError) -> None:
        super().__init__(error.message)
        self.error = error


class TranscriptionProvider(ABC):
    """Stable, vendor-independent contract implemented by all AI transcription providers."""

    @abstractmethod
    async def initialize(self) -> None:
        """Load model weights/runtime lazily under explicit lifecycle control."""

    @abstractmethod
    async def health_check(self) -> ModelHealthStatus:
        """Report provider readiness, initialization state, and probe latency."""

    @abstractmethod
    def get_metadata(self) -> ModelMetadata:
        """Return immutable model provenance, capabilities, runtime spec, and status."""

    @abstractmethod
    async def transcribe(self, request: TranscriptionRequest) -> TranscriptionResult:
        """Execute inference for an authorized transcription request and return canonical result."""

    @abstractmethod
    async def shutdown(self) -> None:
        """Release model memory, GPU handles, or executor pools gracefully."""
