from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass
from datetime import UTC, datetime

from app.providers.base import TranscriptionProvider, TranscriptionProviderException
from app.schemas.capabilities import (
    AudioFormat,
    InstrumentType,
    PianoCapabilities,
    ProviderCapabilities,
)
from app.schemas.contracts import (
    ModelHealthStatus,
    ModelMetadata,
    ModelStatus,
    RuntimeRequirements,
    TranscriptionError,
    TranscriptionErrorCode,
    TranscriptionRequest,
)
from app.schemas.result import (
    NoteEvent,
    ProcessingMetadata,
    TranscriptionResult,
    TranscriptionTrack,
)


@dataclass
class MockBehaviorConfig:
    """Deterministic simulation controls for contract, reliability, and integration testing."""

    delay_ms: int = 0
    simulate_timeout: bool = False
    simulate_unavailable: bool = False
    simulate_failure: bool = False
    failure_retryable: bool = True
    simulate_invalid_output: bool = False
    simulate_init_failure: bool = False
    omit_confidence: bool = False
    omit_velocity: bool = False


class DeterministicMockPianoProvider(TranscriptionProvider):
    """Explicit TEST-ONLY deterministic mock provider for architectural & integration verification.

    IMPORTANT:
    - Clearly marked `is_test_provider=True` and `is_mock_output=True`.
    - NEVER presents mock output as real AI piano transcription.
    - Supports configurable delay, timeout, provider unavailable, inference failure,
      init failure, and invalid output simulation for deterministic CI testing.
    """

    def __init__(
        self,
        *,
        provider_id: str = "mock_deterministic",
        model_id: str = "mock-piano-v1",
        model_version: str = "1.0.0",
        is_default: bool = True,
        status: ModelStatus = ModelStatus.AVAILABLE,
        behavior: MockBehaviorConfig | None = None,
    ) -> None:
        self._behavior = behavior or MockBehaviorConfig()
        self._initialized = False
        self._metadata = ModelMetadata(
            provider_id=provider_id,
            model_id=model_id,
            model_version=model_version,
            display_name="Deterministic Mock Piano Provider (Test Only)",
            instrument_support=(InstrumentType.PIANO,),
            capabilities=ProviderCapabilities(
                supported_instruments=(InstrumentType.PIANO,),
                monophonic=True,
                polyphonic=True,
                note_onset_detection=True,
                note_offset_detection=True,
                pitch_estimation=True,
                velocity_estimation=not self._behavior.omit_velocity,
                sustain_pedal_support=False,
                multi_channel_audio=True,
                min_sample_rate_hz=16000,
                max_sample_rate_hz=96000,
                max_duration_sec=1800.0,
                max_file_size_bytes=200 * 1024 * 1024,
                supported_input_formats=(
                    AudioFormat.WAV,
                    AudioFormat.MP3,
                    AudioFormat.FLAC,
                    AudioFormat.M4A,
                    AudioFormat.AAC,
                    AudioFormat.OGG,
                ),
                gpu_required=False,
                gpu_supported=False,
                cpu_supported=True,
                piano=PianoCapabilities(
                    note_detection=True,
                    note_timing=True,
                    note_duration=True,
                    velocity_estimation=not self._behavior.omit_velocity,
                    sustain_pedal_detection=False,
                    hand_separation=False,
                ),
            ),
            runtime_requirements=RuntimeRequirements(
                cpu_cores=0.25,
                memory_mb=128,
                gpu_required=False,
                gpu_memory_mb=None,
                python_version=">=3.11,<3.13",
            ),
            artifact_location=None,
            model_config_params={"mode": "deterministic_test_fixture"},
            artifact_sha256=None,
            framework="deterministic-mock",
            framework_version="1.0.0",
            precision_mode="deterministic",
            status=status,
            is_default=is_default,
            is_test_provider=True,
        )

    @property
    def behavior(self) -> MockBehaviorConfig:
        return self._behavior

    async def initialize(self) -> None:
        if self._behavior.simulate_init_failure:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.MODEL_INIT_FAILED,
                    message="Simulated mock model initialization failure.",
                    retryable=True,
                    provider_id=self._metadata.provider_id,
                    model_id=self._metadata.model_id,
                    model_version=self._metadata.model_version,
                )
            )
        self._initialized = True

    async def health_check(self) -> ModelHealthStatus:
        start = time.perf_counter()
        healthy = (
            not self._behavior.simulate_unavailable
            and self._metadata.status == ModelStatus.AVAILABLE
        )
        latency_ms = (time.perf_counter() - start) * 1000.0
        return ModelHealthStatus(
            provider_id=self._metadata.provider_id,
            model_id=self._metadata.model_id,
            model_version=self._metadata.model_version,
            healthy=healthy,
            initialized=self._initialized,
            status=(
                ModelStatus.FAILED if self._behavior.simulate_unavailable else self._metadata.status
            ),
            checked_at=datetime.now(UTC),
            latency_ms=latency_ms,
            details=(
                "Simulated unavailable"
                if self._behavior.simulate_unavailable
                else "Test mock provider operational (not real AI inference)"
            ),
        )

    def get_metadata(self) -> ModelMetadata:
        return self._metadata

    async def transcribe(self, request: TranscriptionRequest) -> TranscriptionResult:
        start = time.perf_counter()
        opts = request.options

        delay_ms = int(opts.get("mock_delay_ms", self._behavior.delay_ms))
        sim_timeout = bool(opts.get("mock_simulate_timeout", self._behavior.simulate_timeout))
        sim_unavail = bool(
            opts.get("mock_simulate_unavailable", self._behavior.simulate_unavailable)
        )
        sim_fail = bool(opts.get("mock_simulate_failure", self._behavior.simulate_failure))
        fail_retryable = bool(opts.get("mock_failure_retryable", self._behavior.failure_retryable))
        sim_invalid = bool(
            opts.get("mock_simulate_invalid_output", self._behavior.simulate_invalid_output)
        )
        omit_conf = bool(opts.get("mock_omit_confidence", self._behavior.omit_confidence))
        omit_vel = bool(opts.get("mock_omit_velocity", self._behavior.omit_velocity))

        if sim_unavail:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.PROVIDER_UNAVAILABLE,
                    message="Mock provider simulated unavailable state.",
                    retryable=True,
                    provider_id=self._metadata.provider_id,
                    model_id=self._metadata.model_id,
                    model_version=self._metadata.model_version,
                )
            )

        if sim_timeout:
            # Sleep longer than timeout so asyncio.wait_for exercises real timeout cancellation
            await asyncio.sleep(max((request.timeout_sec or 1.0) + 5.0, 5.0))

        if delay_ms > 0:
            await asyncio.sleep(delay_ms / 1000.0)

        if sim_fail:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.INFERENCE_FAILED,
                    message="Mock provider simulated inference failure.",
                    retryable=fail_retryable,
                    provider_id=self._metadata.provider_id,
                    model_id=self._metadata.model_id,
                    model_version=self._metadata.model_version,
                )
            )

        if sim_invalid:
            # Deliberately bypass constructor validation to test runner's post-inference output gate
            return TranscriptionResult.model_construct(
                result_schema_version="1.0.0",
                time_unit="milliseconds",
                job_id=request.job_id,
                correlation_id=request.correlation_id,
                provider_id=self._metadata.provider_id,
                model_id=self._metadata.model_id,
                model_version=self._metadata.model_version,
                audio_duration_ms=request.audio_source.duration_ms,
                sample_rate_hz=request.audio_source.sample_rate_hz,
                channels=request.audio_source.channels,
                instrument=request.instrument,
                tracks=[
                    TranscriptionTrack.model_construct(
                        track_index=0,
                        name="Invalid Mock Track",
                        instrument=request.instrument,
                        notes=[
                            NoteEvent.model_construct(
                                onset_ms=-50.0,  # Invalid negative onset
                                offset_ms=-10.0,  # Invalid offset
                                midi_pitch=200,  # Invalid MIDI pitch > 127
                                velocity=80,
                                confidence=float("nan"),  # Invalid NaN
                                hand=None,
                                staff=None,
                            )
                        ],
                        pedal_events=[],
                    )
                ],
                processing_metadata=ProcessingMetadata(
                    inference_duration_ms=(time.perf_counter() - start) * 1000.0,
                    queue_wait_ms=0.0,
                    device="mock",
                    audio_sha256=request.audio_source.expected_sha256,
                    is_mock_output=True,
                ),
                warnings=["TEST_PROVIDER_INVALID_OUTPUT_SIMULATION"],
            )

        duration_ms = request.audio_source.duration_ms
        # Predictable deterministic C-major piano pattern bounded strictly inside audio_duration_ms
        raw_pattern = [
            (0.0, 240.0, 60, 84, 0.96),  # C4
            (250.0, 490.0, 64, 88, 0.94),  # E4
            (500.0, 740.0, 67, 90, 0.95),  # G4
            (750.0, 980.0, 72, 92, 0.97),  # C5
        ]
        notes: list[NoteEvent] = []
        for onset, offset, pitch, vel, conf in raw_pattern:
            if onset >= duration_ms:
                break
            clamped_offset = min(offset, duration_ms)
            if clamped_offset <= onset:
                continue
            notes.append(
                NoteEvent(
                    onset_ms=onset,
                    offset_ms=clamped_offset,
                    midi_pitch=pitch,
                    velocity=None if omit_vel else vel,
                    confidence=None if omit_conf else conf,
                    hand=None,
                    staff=None,
                )
            )

        elapsed_ms = (time.perf_counter() - start) * 1000.0
        return TranscriptionResult(
            job_id=request.job_id,
            correlation_id=request.correlation_id,
            provider_id=self._metadata.provider_id,
            model_id=self._metadata.model_id,
            model_version=self._metadata.model_version,
            audio_duration_ms=duration_ms,
            sample_rate_hz=request.audio_source.sample_rate_hz,
            channels=request.audio_source.channels,
            instrument=request.instrument,
            tracks=[
                TranscriptionTrack(
                    track_index=0,
                    name="Piano (Mock Test Output)",
                    instrument=InstrumentType.PIANO,
                    notes=notes,
                    pedal_events=[],
                )
            ],
            processing_metadata=ProcessingMetadata(
                inference_duration_ms=elapsed_ms,
                queue_wait_ms=0.0,
                device="mock",
                audio_sha256=request.audio_source.expected_sha256,
                is_mock_output=True,
            ),
            warnings=[
                "TEST_PROVIDER_OUTPUT: Generated by DeterministicMockPianoProvider; "
                "not real AI inference."
            ],
        )

    async def shutdown(self) -> None:
        self._initialized = False
