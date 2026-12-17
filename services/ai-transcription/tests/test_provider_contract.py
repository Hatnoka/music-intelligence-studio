from __future__ import annotations

import hashlib
from pathlib import Path

import pytest

from app.config import AIServiceSettings
from app.execution.job_runner import AsyncTranscriptionJobRunner
from app.observability.logging import StructuredEventLogger
from app.observability.metrics import MetricsCollector
from app.providers.artifact_loader import verify_artifact_sha256
from app.providers.base import TranscriptionProviderException
from app.providers.mock_piano import DeterministicMockPianoProvider, MockBehaviorConfig
from app.providers.registry import ModelRegistry
from app.schemas.capabilities import AudioFormat, InstrumentType
from app.schemas.contracts import (
    AudioSourceReference,
    JobExecutionStatus,
    TranscriptionErrorCode,
    TranscriptionRequest,
)


def _make_request(
    *,
    job_id: str = "job-contract-1",
    correlation_id: str = "corr-contract-1",
    timeout_sec: float = 2.0,
    options: dict[str, object] | None = None,
) -> TranscriptionRequest:
    return TranscriptionRequest(
        job_id=job_id,
        correlation_id=correlation_id,
        request_id="req-contract-1",
        instrument=InstrumentType.PIANO,
        audio_source=AudioSourceReference(
            media_asset_id="asset-001",
            storage_bucket="mis-media-private-dev",
            storage_key="workspaces/ws-1/original/asset-001/object.bin",
            expected_sha256="a" * 64,
            byte_size=44144,
            audio_format=AudioFormat.WAV,
            duration_ms=1000.0,
            sample_rate_hz=44100,
            channels=1,
        ),
        timeout_sec=timeout_sec,
        options=options or {},
    )


async def test_provider_lifecycle_init_metadata_health_transcribe_shutdown() -> None:
    provider = DeterministicMockPianoProvider()

    meta = provider.get_metadata()
    assert meta.provider_id == "mock_deterministic"
    assert meta.model_id == "mock-piano-v1"
    assert meta.model_version == "1.0.0"
    assert meta.is_test_provider is True
    assert meta.capabilities.piano is not None
    assert meta.capabilities.piano.note_detection is True
    assert meta.capabilities.piano.hand_separation is False
    assert meta.capabilities.piano.sustain_pedal_detection is False

    health_before = await provider.health_check()
    assert health_before.healthy is True
    assert health_before.initialized is False

    await provider.initialize()
    health_after = await provider.health_check()
    assert health_after.healthy is True
    assert health_after.initialized is True

    result = await provider.transcribe(_make_request())
    assert result.result_schema_version == "1.0.0"
    assert result.time_unit == "milliseconds"
    assert result.processing_metadata.is_mock_output is True
    assert len(result.tracks) == 1
    assert [n.midi_pitch for n in result.tracks[0].notes] == [60, 64, 67, 72]
    assert any("TEST_PROVIDER_OUTPUT" in w for w in result.warnings)

    await provider.shutdown()
    health_closed = await provider.health_check()
    assert health_closed.initialized is False


async def test_provider_unavailable_health_and_error() -> None:
    provider = DeterministicMockPianoProvider(
        behavior=MockBehaviorConfig(simulate_unavailable=True)
    )
    health = await provider.health_check()
    assert health.healthy is False

    with pytest.raises(TranscriptionProviderException) as exc_info:
        await provider.transcribe(_make_request())
    assert exc_info.value.error.error_code == TranscriptionErrorCode.PROVIDER_UNAVAILABLE
    assert exc_info.value.error.retryable is True


async def test_provider_timeout_and_invalid_output_caught_by_runner() -> None:
    settings = AIServiceSettings(
        app_env="test",
        default_inference_timeout_sec=0.2,
        max_concurrent_jobs=2,
    )
    registry = ModelRegistry()
    provider = DeterministicMockPianoProvider()
    registry.register(provider)
    metrics = MetricsCollector()
    runner = AsyncTranscriptionJobRunner(
        settings=settings,
        registry=registry,
        metrics=metrics,
        logger=StructuredEventLogger("mis.test.contract"),
    )

    # 1. Timeout simulation
    await runner.submit_job(
        _make_request(
            job_id="job-timeout-1",
            timeout_sec=0.15,
            options={"mock_simulate_timeout": True},
        )
    )
    timed_out = await runner.wait_for_job("job-timeout-1", timeout=5.0)
    assert timed_out is not None
    assert timed_out.status == JobExecutionStatus.TIMED_OUT
    assert timed_out.error is not None
    assert timed_out.error.error_code == TranscriptionErrorCode.INFERENCE_TIMEOUT
    assert timed_out.error.retryable is True

    # 2. Invalid output simulation -> runner MUST block corrupted output and report INVALID_RESULT
    await runner.submit_job(
        _make_request(
            job_id="job-invalid-1",
            options={"mock_simulate_invalid_output": True},
        )
    )
    invalid_status = await runner.wait_for_job("job-invalid-1", timeout=5.0)
    assert invalid_status is not None
    assert invalid_status.status == JobExecutionStatus.FAILED
    assert invalid_status.result is None
    assert invalid_status.error is not None
    assert invalid_status.error.error_code == TranscriptionErrorCode.INVALID_RESULT
    assert invalid_status.error.retryable is False

    await runner.shutdown(grace_period_sec=1.0)


def test_artifact_sha256_verification_and_traversal_blocking(tmp_path: Path) -> None:
    weights_file = tmp_path / "piano-v1.bin"
    payload = b"trusted-model-weights-fixture"
    weights_file.write_bytes(payload)
    valid_hash = hashlib.sha256(payload).hexdigest()

    verified = verify_artifact_sha256(tmp_path, "piano-v1.bin", valid_hash)
    assert verified == weights_file.resolve()

    # Corrupted / mismatched SHA-256 rejected
    with pytest.raises(TranscriptionProviderException) as mismatch_err:
        verify_artifact_sha256(tmp_path, "piano-v1.bin", "0" * 64)
    assert mismatch_err.value.error.error_code == TranscriptionErrorCode.ARTIFACT_CHECKSUM_MISMATCH

    # Path traversal rejected
    with pytest.raises(TranscriptionProviderException) as traversal_err:
        verify_artifact_sha256(tmp_path, "../outside.bin", valid_hash)
    assert traversal_err.value.error.error_code == TranscriptionErrorCode.MODEL_INIT_FAILED
