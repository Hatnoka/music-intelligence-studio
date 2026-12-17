from __future__ import annotations

import pytest

from app.providers.base import TranscriptionProviderException
from app.providers.mock_piano import DeterministicMockPianoProvider
from app.providers.registry import DuplicateProviderRegistrationError, ModelRegistry
from app.schemas.capabilities import InstrumentType
from app.schemas.contracts import ModelStatus, TranscriptionErrorCode


def test_registry_registration_duplicate_rejection_and_version_selection() -> None:
    registry = ModelRegistry()
    v1 = DeterministicMockPianoProvider(
        model_id="mock-piano", model_version="1.0.0", is_default=True
    )
    v2 = DeterministicMockPianoProvider(
        model_id="mock-piano", model_version="2.0.0", is_default=False
    )

    registry.register(v1)
    registry.register(v2)

    # Duplicate (provider_id, model_id, model_version) rejected
    with pytest.raises(DuplicateProviderRegistrationError):
        registry.register(
            DeterministicMockPianoProvider(model_id="mock-piano", model_version="1.0.0")
        )

    # Default selection picks is_default=True (v1)
    _, default_meta = registry.select_provider(instrument=InstrumentType.PIANO)
    assert default_meta.model_id == "mock-piano"
    assert default_meta.model_version == "1.0.0"

    # Explicit version pinning selects v2
    _, v2_meta = registry.select_provider(
        instrument=InstrumentType.PIANO,
        model_id="mock-piano",
        model_version="2.0.0",
    )
    assert v2_meta.model_version == "2.0.0"


def test_registry_rejects_disabled_unknown_and_unsupported_instrument() -> None:
    registry = ModelRegistry()
    disabled = DeterministicMockPianoProvider(
        model_id="mock-disabled",
        model_version="1.0.0",
        status=ModelStatus.DISABLED,
        is_default=False,
    )
    active = DeterministicMockPianoProvider(
        model_id="mock-active",
        model_version="1.0.0",
        status=ModelStatus.AVAILABLE,
        is_default=True,
    )
    registry.register(disabled)
    registry.register(active)

    # Disabled model rejected
    with pytest.raises(TranscriptionProviderException) as disabled_err:
        registry.select_provider(
            instrument=InstrumentType.PIANO,
            model_id="mock-disabled",
            model_version="1.0.0",
        )
    assert disabled_err.value.error.error_code == TranscriptionErrorCode.MODEL_DISABLED
    assert disabled_err.value.error.retryable is False

    # Unknown model rejected
    with pytest.raises(TranscriptionProviderException) as unknown_err:
        registry.select_provider(
            instrument=InstrumentType.PIANO,
            model_id="does-not-exist",
            model_version="9.9.9",
        )
    assert unknown_err.value.error.error_code == TranscriptionErrorCode.MODEL_NOT_FOUND

    # Unsupported instrument rejected (piano-only model asked for drums)
    with pytest.raises(TranscriptionProviderException) as inst_err:
        registry.select_provider(
            instrument=InstrumentType.DRUMS,
            model_id="mock-active",
            model_version="1.0.0",
        )
    assert inst_err.value.error.error_code == TranscriptionErrorCode.UNSUPPORTED_INSTRUMENT
