from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field

from app.providers.base import TranscriptionProvider, TranscriptionProviderException
from app.schemas.capabilities import InstrumentType
from app.schemas.contracts import (
    ModelHealthStatus,
    ModelMetadata,
    ModelStatus,
    TranscriptionError,
    TranscriptionErrorCode,
)


class DuplicateProviderRegistrationError(ValueError):
    """Raised when registering a provider with an already-registered identity key."""


@dataclass
class _RegisteredEntry:
    provider: TranscriptionProvider
    status_override: ModelStatus | None = None
    initialized: bool = False
    last_load_ms: float | None = None
    init_lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    def effective_metadata(self) -> ModelMetadata:
        meta = self.provider.get_metadata()
        if self.status_override is not None and self.status_override != meta.status:
            return meta.model_copy(update={"status": self.status_override})
        return meta


class ModelRegistry:
    """Explicit registry managing transcription providers, model versions, lazy initialization,
    capability-aware selection, and lifecycle shutdown.

    Never automatically downloads weights during startup; providers are initialized lazily
    or via explicit `initialize_model(...)` calls.
    """

    def __init__(self) -> None:
        self._entries: dict[tuple[str, str, str], _RegisteredEntry] = {}

    def register(self, provider: TranscriptionProvider) -> ModelMetadata:
        meta = provider.get_metadata()
        key = (meta.provider_id, meta.model_id, meta.model_version)
        if key in self._entries:
            raise DuplicateProviderRegistrationError(
                f"Provider/model already registered: "
                f"{meta.provider_id}/{meta.model_id}@{meta.model_version}"
            )
        self._entries[key] = _RegisteredEntry(provider=provider)
        return meta

    def set_status(
        self, provider_id: str, model_id: str, model_version: str, status: ModelStatus
    ) -> ModelMetadata:
        key = (provider_id, model_id, model_version)
        entry = self._entries.get(key)
        if entry is None:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.MODEL_NOT_FOUND,
                    message=f"Model not found: {provider_id}/{model_id}@{model_version}",
                    retryable=False,
                    provider_id=provider_id,
                    model_id=model_id,
                    model_version=model_version,
                )
            )
        entry.status_override = status
        return entry.effective_metadata()

    def list_models(self) -> list[ModelMetadata]:
        return [entry.effective_metadata() for entry in self._entries.values()]

    def select_provider(
        self,
        *,
        instrument: InstrumentType,
        provider_id: str | None = None,
        model_id: str | None = None,
        model_version: str | None = None,
    ) -> tuple[TranscriptionProvider, ModelMetadata]:
        """Resolves a registered provider by explicit identity or default selection policy."""
        candidates: list[_RegisteredEntry] = []
        for entry in self._entries.values():
            meta = entry.effective_metadata()
            if provider_id is not None and meta.provider_id != provider_id:
                continue
            if model_id is not None and meta.model_id != model_id:
                continue
            if model_version is not None and meta.model_version != model_version:
                continue
            candidates.append(entry)

        if not candidates:
            # Distinguish explicit model_version mismatch for a known model_id vs unknown model
            if model_id is not None and model_version is not None:
                same_model_exists = any(
                    e.effective_metadata().model_id == model_id
                    and (provider_id is None or e.effective_metadata().provider_id == provider_id)
                    for e in self._entries.values()
                )
                if same_model_exists:
                    raise TranscriptionProviderException(
                        TranscriptionError(
                            error_code=TranscriptionErrorCode.MODEL_VERSION_MISMATCH,
                            message=(
                                f"Model '{model_id}' is registered, but requested version "
                                f"'{model_version}' does not match any installed version."
                            ),
                            retryable=False,
                            provider_id=provider_id,
                            model_id=model_id,
                            model_version=model_version,
                        )
                    )
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.MODEL_NOT_FOUND,
                    message="Requested transcription model/version is not registered.",
                    retryable=False,
                    provider_id=provider_id,
                    model_id=model_id,
                    model_version=model_version,
                )
            )

        # If caller did not specify a concrete model_id, apply default selection policy
        if model_id is None:
            matching_instrument = [
                c
                for c in candidates
                if instrument in c.effective_metadata().instrument_support
                and c.effective_metadata().status == ModelStatus.AVAILABLE
            ]
            if not matching_instrument:
                raise TranscriptionProviderException(
                    TranscriptionError(
                        error_code=TranscriptionErrorCode.UNSUPPORTED_INSTRUMENT,
                        message=f"No available model supports instrument '{instrument.value}'.",
                        retryable=False,
                    )
                )
            defaults = [c for c in matching_instrument if c.effective_metadata().is_default]
            chosen = defaults[0] if defaults else matching_instrument[0]
        else:
            # Explicit model_id selection: prefer default/latest available if version unpinned
            if model_version is None and len(candidates) > 1:
                available_defaults = [
                    c
                    for c in candidates
                    if c.effective_metadata().is_default
                    and c.effective_metadata().status == ModelStatus.AVAILABLE
                ]
                chosen = available_defaults[0] if available_defaults else candidates[-1]
            else:
                chosen = candidates[0]

        meta = chosen.effective_metadata()

        if meta.status == ModelStatus.DISABLED:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.MODEL_DISABLED,
                    message=f"Model {meta.model_id}@{meta.model_version} is currently DISABLED.",
                    retryable=False,
                    provider_id=meta.provider_id,
                    model_id=meta.model_id,
                    model_version=meta.model_version,
                )
            )

        if meta.status == ModelStatus.FAILED:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.PROVIDER_UNAVAILABLE,
                    message=f"Model {meta.model_id}@{meta.model_version} is in FAILED state.",
                    retryable=True,
                    provider_id=meta.provider_id,
                    model_id=meta.model_id,
                    model_version=meta.model_version,
                )
            )

        if instrument not in meta.instrument_support:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.UNSUPPORTED_INSTRUMENT,
                    message=(
                        f"Model {meta.model_id}@{meta.model_version} does not support "
                        f"instrument '{instrument.value}'."
                    ),
                    retryable=False,
                    provider_id=meta.provider_id,
                    model_id=meta.model_id,
                    model_version=meta.model_version,
                )
            )

        return chosen.provider, meta

    async def ensure_initialized(
        self, provider_id: str, model_id: str, model_version: str
    ) -> float | None:
        """Lazily initializes a provider once with concurrency protection and failure tracking.

        Returns model load time in milliseconds on first load, or None if already loaded.
        """
        key = (provider_id, model_id, model_version)
        entry = self._entries.get(key)
        if entry is None:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.MODEL_NOT_FOUND,
                    message=f"Model not found: {provider_id}/{model_id}@{model_version}",
                    retryable=False,
                    provider_id=provider_id,
                    model_id=model_id,
                    model_version=model_version,
                )
            )
        if entry.initialized:
            return None

        async with entry.init_lock:
            if entry.initialized:
                return None
            start = time.perf_counter()
            try:
                await entry.provider.initialize()
                load_ms = (time.perf_counter() - start) * 1000.0
                entry.initialized = True
                entry.last_load_ms = load_ms
                if entry.status_override == ModelStatus.FAILED:
                    entry.status_override = ModelStatus.AVAILABLE
                return load_ms
            except TranscriptionProviderException:
                entry.status_override = ModelStatus.FAILED
                raise
            except Exception as exc:
                entry.status_override = ModelStatus.FAILED
                raise TranscriptionProviderException(
                    TranscriptionError(
                        error_code=TranscriptionErrorCode.MODEL_INIT_FAILED,
                        message=f"Provider initialization failed: {exc}",
                        retryable=True,
                        provider_id=provider_id,
                        model_id=model_id,
                        model_version=model_version,
                    )
                ) from exc

    async def health_check_all(self) -> list[ModelHealthStatus]:
        results: list[ModelHealthStatus] = []
        for entry in self._entries.values():
            health = await entry.provider.health_check()
            eff = entry.effective_metadata()
            if eff.status != health.status:
                health = health.model_copy(
                    update={
                        "status": eff.status,
                        "healthy": health.healthy and eff.status == ModelStatus.AVAILABLE,
                    }
                )
            results.append(health)
        return results

    async def shutdown_all(self) -> None:
        for entry in self._entries.values():
            if entry.initialized:
                await entry.provider.shutdown()
                entry.initialized = False
