from __future__ import annotations

import asyncio
import hashlib
import json
import shutil
import tempfile
import time
import wave
from collections.abc import Generator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from httpx import ASGITransport, AsyncClient

from app.config import AIServiceSettings
from app.execution.job_runner import AsyncTranscriptionJobRunner
from app.main import create_app
from app.observability.logging import StructuredEventLogger
from app.observability.metrics import MetricsCollector
from app.preprocessing.schemas import (
    PreprocessingError,
    PreprocessingErrorCode,
    PreprocessingPipelineException,
)
from app.preprocessing.storage import (
    DownloadedObjectInfo,
    PreprocessingStoragePort,
    UploadedObjectInfo,
)
from app.providers.base import TranscriptionProvider, TranscriptionProviderException
from app.providers.basic_pitch_decoder import DecodedPianoNote
from app.providers.basic_pitch_piano import (
    BASIC_PITCH_ONNX_OFFICIAL_SHA256,
    BasicPitchPianoProvider,
)
from app.providers.registry import ModelRegistry
from app.providers.segment_merger import (
    SegmentMergeConfig,
    SegmentWindow,
    merge_segmented_notes,
    plan_overlapping_segments,
)
from app.schemas.capabilities import (
    AudioFormat,
    InstrumentType,
    PianoCapabilities,
    ProviderCapabilities,
)
from app.schemas.contracts import (
    AudioSourceReference,
    ModelHealthStatus,
    ModelMetadata,
    ModelStatus,
    RuntimeRequirements,
    TranscriptionErrorCode,
    TranscriptionRequest,
)
from app.schemas.result import (
    NoteEvent,
    ProcessingMetadata,
    TranscriptionResult,
    TranscriptionTrack,
)
from app.security.internal_auth import compute_internal_hmac_signature
from benchmarks.dataset import PianoBenchmarkItem, build_benchmark_dataset
from benchmarks.metrics import PredictedNote, evaluate_transcription
from benchmarks.piano_synth import GroundTruthNote, pcm_float_to_wav_bytes, synthesize_piano_audio

_SERVICE_ROOT = Path(__file__).resolve().parents[1]
_ARTIFACTS_DIR = _SERVICE_ROOT / ".model_artifacts"
_ONNX_ARTIFACT_PATH = _ARTIFACTS_DIR / "basic_pitch" / "icassp_2022" / "nmp.onnx"


class _InMemoryAudioStorage(PreprocessingStoragePort):
    """In-memory S3 stub for deterministic Python unit & model-evaluation tests."""

    def __init__(self) -> None:
        self._objects: dict[tuple[str, str], bytes] = {}

    def put_bytes(self, bucket: str, key: str, payload: bytes) -> str:
        self._objects[(bucket, key)] = payload
        return hashlib.sha256(payload).hexdigest()

    async def download_original_verified(
        self,
        *,
        workspace_id: str,
        bucket: str,
        key: str,
        dest_path: Path,
        max_bytes: int,
    ) -> DownloadedObjectInfo:
        allowed_prefixes = (
            f"workspaces/{workspace_id}/original/",
            f"workspaces/{workspace_id}/derived/",
        )
        if not key.startswith(allowed_prefixes):
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.CROSS_WORKSPACE_ACCESS_DENIED,
                    message="Cross-workspace storage key rejected.",
                    retryable=False,
                )
            )
        payload = self._objects.get((bucket, key))
        if payload is None:
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.OBJECT_STORAGE_UNAVAILABLE,
                    message="Audio object not found.",
                    retryable=False,
                )
            )
        if len(payload) > max_bytes:
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.FILE_TOO_LARGE,
                    message="Audio exceeds max bytes.",
                    retryable=False,
                )
            )
        dest_path.write_bytes(payload)
        return DownloadedObjectInfo(
            local_path=dest_path,
            byte_size=len(payload),
            sha256_hex=hashlib.sha256(payload).hexdigest(),
        )

    async def upload_derived_verified(
        self,
        *,
        workspace_id: str,
        bucket: str,
        key: str,
        source_path: Path,
        content_type: str = "audio/wav",
    ) -> UploadedObjectInfo:
        data = source_path.read_bytes()
        sha = self.put_bytes(bucket, key, data)
        return UploadedObjectInfo(
            bucket=bucket,
            key=key,
            byte_size=len(data),
            sha256_hex=sha,
        )

    async def head_object_exists(self, *, bucket: str, key: str) -> bool:
        return (bucket, key) in self._objects

    async def close(self) -> None:
        return None


def _make_settings(tmp_dir: Path, artifacts_dir: Path | None = None) -> AIServiceSettings:
    return AIServiceSettings(
        app_env="test",
        internal_auth_secret="phase053-unit-test-secret-at-least-32-bytes!",
        model_artifacts_dir=artifacts_dir or _ARTIFACTS_DIR,
        preprocessing_tmp_dir=tmp_dir,
        enable_basic_pitch_provider=True,
        enable_mock_provider=False,
        onnx_intra_op_threads=4,
        onnx_inter_op_threads=1,
        min_available_ram_mb=32,
        transcription_segment_duration_sec=30.0,
        transcription_segment_overlap_sec=2.0,
    )


def _piece_to_wav_bytes(piece: PianoBenchmarkItem) -> tuple[bytes, float]:
    audio = synthesize_piano_audio(
        list(piece.notes),
        duration_sec=piece.duration_sec,
        sample_rate=22050,
        timbre=piece.timbre,
        noise_snr_db=piece.noise_snr_db,
        seed=piece.seed,
    )
    return pcm_float_to_wav_bytes(audio, sample_rate=22050), piece.duration_sec


def _build_request(
    *,
    job_id: str,
    bucket: str,
    orig_key: str,
    orig_sha: str,
    proc_key: str | None,
    proc_sha: str | None,
    byte_size: int,
    duration_sec: float,
    options: dict[str, Any] | None = None,
) -> TranscriptionRequest:
    return TranscriptionRequest(
        job_id=job_id,
        correlation_id=f"corr-{job_id}",
        request_id=f"req-{job_id}",
        provider_id="spotify_basic_pitch",
        model_id="basic-pitch-piano-v1",
        model_version="1.0.0",
        instrument=InstrumentType.PIANO,
        audio_source=AudioSourceReference(
            media_asset_id="asset-053",
            storage_bucket=bucket,
            storage_key=orig_key,
            expected_sha256=orig_sha,
            byte_size=byte_size,
            audio_format=AudioFormat.WAV,
            duration_ms=duration_sec * 1000.0,
            sample_rate_hz=22050,
            channels=1,
            preprocessing_job_id="prep-job-053" if proc_key else None,
            preprocessing_profile_id="piano_transcription_v1" if proc_key else None,
            preprocessing_profile_version="1.0.0" if proc_key else None,
            processed_storage_bucket=bucket if proc_key else None,
            processed_storage_key=proc_key,
            processed_sha256=proc_sha,
        ),
        options=options or {},
    )


def _signed_headers(secret: str, method: str, path: str, body: bytes, nonce: str) -> dict[str, str]:
    ts = str(int(time.time()))
    sig = compute_internal_hmac_signature(
        secret=secret,
        method=method,
        path=path,
        timestamp=ts,
        nonce=nonce,
        body=body,
    )
    return {
        "X-MIS-Service-Id": "mis-api",
        "X-MIS-Timestamp": ts,
        "X-MIS-Nonce": nonce,
        "X-MIS-Signature": sig,
    }


# =============================================================================
# PART 1: UNIT & SECURITY TESTS (SEGMENT MERGER, ANTI-PICKLE, SHA-256,
#         VERSION MISMATCH, UNAVAILABLE, RAM GUARD, INVALID OUTPUT, CORRUPT AUDIO)
# =============================================================================


def test_unit_segment_merger_boundary_sustain_overlap_dedup_and_rearticulation() -> None:
    windows = plan_overlapping_segments(13.0, segment_duration_sec=5.0, overlap_sec=1.0)
    assert len(windows) == 3
    assert windows[0] == SegmentWindow("seg_0000", 0, 0.0, 5.0)
    assert windows[1] == SegmentWindow("seg_0001", 1, 4.0, 9.0)
    assert windows[2] == SegmentWindow("seg_0002", 2, 8.0, 13.0)

    # 1. Sustained note MIDI 48 starts at 3.5s, truncated at 5.0s in seg_0, continues 4.0..7.2s in
    #    seg_1 -> must stitch into ONE note [3.5, 7.2]!
    # 2. Duplicate onset MIDI 64 detected in overlap region at 4.50s (seg_0) and 4.52s (seg_1) ->
    #    must deduplicate to ONE note preferring interior onset (seg_1 is further from edge)!
    # 3. Same-segment re-articulated MIDI 60 at [0.5, 0.9] and [1.0, 1.4] in seg_0 -> MUST remain 2!
    seg0_notes = [
        DecodedPianoNote(60, 0.50, 0.90, 0.90, "seg_0000"),
        DecodedPianoNote(60, 1.00, 1.40, 0.88, "seg_0000"),
        DecodedPianoNote(48, 3.50, 4.98, 0.85, "seg_0000"),
        DecodedPianoNote(64, 4.50, 4.95, 0.80, "seg_0000"),
    ]
    seg1_notes = [
        DecodedPianoNote(48, 0.02, 3.20, 0.86, "seg_0001"),  # global 4.02..7.20
        DecodedPianoNote(64, 0.52, 1.40, 0.92, "seg_0001"),  # global 4.52..5.40
    ]

    merged = merge_segmented_notes(
        [(windows[0], seg0_notes), (windows[1], seg1_notes)],
        audio_duration_sec=13.0,
        config=SegmentMergeConfig(segment_duration_sec=5.0, overlap_sec=1.0),
    )

    pitches = [n.midi_pitch for n in merged]
    assert pitches == [60, 60, 48, 64]

    # Re-articulated notes preserved
    assert merged[0].onset_sec == 0.5 and merged[0].offset_sec == 0.9
    assert merged[1].onset_sec == 1.0 and merged[1].offset_sec == 1.4

    # Boundary-spanning sustained bass stitched seamlessly without duplication
    assert merged[2].midi_pitch == 48
    assert merged[2].onset_sec == 3.5
    assert merged[2].offset_sec == 7.2

    # Overlap duplicate merged into single note using cleaner interior onset
    assert merged[3].midi_pitch == 64
    assert merged[3].onset_sec == 4.52
    assert merged[3].offset_sec == 5.40


async def test_unit_anti_pickle_refuses_pth_and_pkl_artifacts(tmp_path: Path) -> None:
    storage = _InMemoryAudioStorage()
    for bad_name in ("malicious_weights.pth", "unsafe_model.pkl"):
        bad_file = tmp_path / bad_name
        bad_file.write_bytes(b"fake-pickle-payload")
        bad_sha = hashlib.sha256(bad_file.read_bytes()).hexdigest()

        settings = _make_settings(tmp_path / "work", artifacts_dir=tmp_path)
        provider = BasicPitchPianoProvider(
            settings=settings,
            storage=storage,
            artifact_location=bad_name,
            artifact_sha256=bad_sha,
        )
        with pytest.raises(TranscriptionProviderException) as exc_info:
            await provider.initialize()
        assert exc_info.value.error.error_code == TranscriptionErrorCode.MODEL_INIT_FAILED
        assert exc_info.value.error.retryable is False
        assert "pickle" in exc_info.value.error.message.lower()


async def test_unit_tampered_onnx_sha256_mismatch_rejected(tmp_path: Path) -> None:
    assert _ONNX_ARTIFACT_PATH.exists(), "Official nmp.onnx artifact must exist for tests"
    tampered = tmp_path / "tampered_nmp.onnx"
    raw = bytearray(_ONNX_ARTIFACT_PATH.read_bytes())
    raw[-1] ^= 0xFF
    tampered.write_bytes(bytes(raw))

    storage = _InMemoryAudioStorage()
    settings = _make_settings(tmp_path / "work", artifacts_dir=tmp_path)
    provider = BasicPitchPianoProvider(
        settings=settings,
        storage=storage,
        artifact_location="tampered_nmp.onnx",
        artifact_sha256=BASIC_PITCH_ONNX_OFFICIAL_SHA256,
    )
    with pytest.raises(TranscriptionProviderException) as exc_info:
        await provider.initialize()
    assert exc_info.value.error.error_code == TranscriptionErrorCode.ARTIFACT_CHECKSUM_MISMATCH
    assert exc_info.value.error.retryable is False


async def test_unit_model_version_mismatch_and_unavailable_status(tmp_path: Path) -> None:
    secret = "phase053-route-test-secret-at-least-32-chars!"
    settings = AIServiceSettings(
        app_env="test",
        internal_auth_secret=secret,
        model_artifacts_dir=_ARTIFACTS_DIR,
        preprocessing_tmp_dir=tmp_path,
        enable_basic_pitch_provider=True,
        enable_mock_provider=False,
    )
    app = create_app(settings=settings)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        path = "/internal/v1/transcriptions/jobs"
        payload = {
            "contract_version": "1.0",
            "job_id": "job-ver-mismatch",
            "correlation_id": "corr-ver-mismatch",
            "request_id": "req-ver-mismatch",
            "model_id": "basic-pitch-piano-v1",
            "model_version": "9.9.9",
            "instrument": "piano",
            "audio_source": {
                "media_asset_id": "asset-1",
                "storage_bucket": "mis-media",
                "storage_key": "workspaces/ws-1/original/asset-1.wav",
                "expected_sha256": "a" * 64,
                "byte_size": 4096,
                "audio_format": "wav",
                "duration_ms": 1000.0,
                "sample_rate_hz": 22050,
                "channels": 1,
            },
        }
        body = json.dumps(payload).encode("utf-8")
        headers = _signed_headers(secret, "POST", path, body, "nonce-ver-mismatch-1")
        headers["Content-Type"] = "application/json"
        res = await client.post(path, content=body, headers=headers)
        assert res.status_code == 409
        assert res.json()["detail"]["error_code"] == "MODEL_VERSION_MISMATCH"

    # Also test DISABLED and FAILED provider states directly on ModelRegistry
    storage = _InMemoryAudioStorage()
    reg = ModelRegistry()
    failed_prov = BasicPitchPianoProvider(
        settings=_make_settings(tmp_path),
        storage=storage,
        model_id="piano-failed",
        status=ModelStatus.FAILED,
        is_default=False,
    )
    disabled_prov = BasicPitchPianoProvider(
        settings=_make_settings(tmp_path),
        storage=storage,
        model_id="piano-disabled",
        status=ModelStatus.DISABLED,
        is_default=False,
    )
    reg.register(failed_prov)
    reg.register(disabled_prov)

    with pytest.raises(TranscriptionProviderException) as exc_fail:
        reg.select_provider(
            instrument=InstrumentType.PIANO,
            provider_id=None,
            model_id="piano-failed",
            model_version="1.0.0",
        )
    assert exc_fail.value.error.error_code == TranscriptionErrorCode.PROVIDER_UNAVAILABLE
    assert exc_fail.value.error.retryable is True

    with pytest.raises(TranscriptionProviderException) as exc_dis:
        reg.select_provider(
            instrument=InstrumentType.PIANO,
            provider_id=None,
            model_id="piano-disabled",
            model_version="1.0.0",
        )
    assert exc_dis.value.error.error_code == TranscriptionErrorCode.MODEL_DISABLED
    assert exc_dis.value.error.retryable is False


async def test_unit_insufficient_ram_guard_raises_retryable_error(tmp_path: Path) -> None:
    storage = _InMemoryAudioStorage()
    settings = _make_settings(tmp_path)
    provider = BasicPitchPianoProvider(settings=settings, storage=storage)
    await provider.initialize()

    ws_id = "ws-ram"
    key = f"workspaces/{ws_id}/original/sample.wav"
    sha = storage.put_bytes("mis-media", key, b"RIFF" + b"\x00" * 64)
    req = _build_request(
        job_id="job-ram-guard",
        bucket="mis-media",
        orig_key=key,
        orig_sha=sha,
        proc_key=None,
        proc_sha=None,
        byte_size=68,
        duration_sec=1.0,
        options={"min_required_ram_mb": 999_999},
    )

    with pytest.raises(TranscriptionProviderException) as exc_info:
        await provider.transcribe(req)
    assert exc_info.value.error.error_code == TranscriptionErrorCode.INSUFFICIENT_RESOURCES
    assert exc_info.value.error.retryable is True


async def test_unit_corrupted_preprocessing_artifact_and_cross_workspace_rejected(
    tmp_path: Path,
) -> None:
    storage = _InMemoryAudioStorage()
    settings = _make_settings(tmp_path)
    provider = BasicPitchPianoProvider(settings=settings, storage=storage)
    await provider.initialize()

    ws_id = "ws-corrupt"
    orig_key = f"workspaces/{ws_id}/original/a.wav"
    orig_sha = storage.put_bytes("mis-media", orig_key, b"RIFF" + b"\x00" * 64)

    # 1. Corrupted derived artifact (SHA-256 mismatch)
    proc_key = f"workspaces/{ws_id}/derived/a/preprocessed/p.wav"
    storage.put_bytes("mis-media", proc_key, b"CORRUPTED_BYTES_NOT_MATCHING_SHA")
    req_sha = _build_request(
        job_id="job-bad-sha",
        bucket="mis-media",
        orig_key=orig_key,
        orig_sha=orig_sha,
        proc_key=proc_key,
        proc_sha="f" * 64,
        byte_size=68,
        duration_sec=1.0,
    )
    with pytest.raises(TranscriptionProviderException) as exc_sha:
        await provider.transcribe(req_sha)
    assert exc_sha.value.error.error_code == TranscriptionErrorCode.INVALID_AUDIO_INPUT
    assert exc_sha.value.error.retryable is False

    # 2. Corrupted audio bytes (SHA matches, but invalid audio payload)
    corrupt_bytes = b"NOT_A_VALID_WAV_OR_AUDIO_CONTAINER_AT_ALL_0123456789"
    corrupt_sha = storage.put_bytes("mis-media", proc_key, corrupt_bytes)
    req_bytes = _build_request(
        job_id="job-bad-wav",
        bucket="mis-media",
        orig_key=orig_key,
        orig_sha=orig_sha,
        proc_key=proc_key,
        proc_sha=corrupt_sha,
        byte_size=len(corrupt_bytes),
        duration_sec=1.0,
    )
    with pytest.raises(TranscriptionProviderException) as exc_wav:
        await provider.transcribe(req_bytes)
    assert exc_wav.value.error.error_code == TranscriptionErrorCode.INVALID_AUDIO_INPUT
    assert exc_wav.value.error.retryable is False

    # 3. Cross-workspace processed_storage_key rejected
    other_proc_key = "workspaces/ws-victim/derived/x/preprocessed/p.wav"
    other_sha = storage.put_bytes("mis-media", other_proc_key, b"RIFF" + b"\x00" * 64)
    req_xws = _build_request(
        job_id="job-xws",
        bucket="mis-media",
        orig_key=orig_key,
        orig_sha=orig_sha,
        proc_key=other_proc_key,
        proc_sha=other_sha,
        byte_size=68,
        duration_sec=1.0,
    )
    with pytest.raises(TranscriptionProviderException) as exc_xws:
        await provider.transcribe(req_xws)
    assert exc_xws.value.error.error_code == TranscriptionErrorCode.INVALID_AUDIO_INPUT
    assert exc_xws.value.error.retryable is False


class _BrokenOutputProvider(TranscriptionProvider):
    """Test-only provider that intentionally violates canonical output contract."""

    def __init__(self) -> None:
        self._meta = ModelMetadata(
            provider_id="broken_test",
            model_id="broken-piano-v1",
            model_version="1.0.0",
            display_name="Broken Test Provider",
            instrument_support=(InstrumentType.PIANO,),
            capabilities=ProviderCapabilities(
                supported_instruments=(InstrumentType.PIANO,),
                monophonic=True,
                polyphonic=True,
                note_onset_detection=True,
                note_offset_detection=True,
                pitch_estimation=True,
                velocity_estimation=False,
                sustain_pedal_support=False,
                multi_channel_audio=False,
                min_sample_rate_hz=8000,
                max_sample_rate_hz=48000,
                max_duration_sec=60.0,
                max_file_size_bytes=10_000_000,
                supported_input_formats=(AudioFormat.WAV,),
                gpu_required=False,
                gpu_supported=False,
                cpu_supported=True,
                piano=PianoCapabilities(
                    note_detection=True,
                    note_timing=True,
                    note_duration=True,
                    velocity_estimation=False,
                    sustain_pedal_detection=False,
                    hand_separation=False,
                ),
            ),
            runtime_requirements=RuntimeRequirements(
                cpu_cores=1.0,
                memory_mb=64,
                gpu_required=False,
                gpu_memory_mb=None,
                python_version=">=3.11",
            ),
            framework="test",
            framework_version="1.0.0",
            precision_mode="deterministic",
            status=ModelStatus.AVAILABLE,
            is_default=True,
            is_test_provider=True,
        )

    async def initialize(self) -> None:
        return None

    async def health_check(self) -> ModelHealthStatus:
        return ModelHealthStatus(
            provider_id="broken_test",
            model_id="broken-piano-v1",
            model_version="1.0.0",
            healthy=True,
            initialized=True,
            status=ModelStatus.AVAILABLE,
            checked_at=datetime.now(UTC),
            latency_ms=0.1,
        )

    def get_metadata(self) -> ModelMetadata:
        return self._meta

    async def transcribe(self, request: TranscriptionRequest) -> TranscriptionResult:
        # Bypass Pydantic validation using model_construct to simulate malformed model output!
        bad_note = NoteEvent.model_construct(
            onset_ms=500.0,
            offset_ms=200.0,  # INVALID: offset < onset
            midi_pitch=200,  # INVALID: > 127
            velocity=None,
            confidence=0.9,
            hand=None,
            staff=None,
        )
        bad_track = TranscriptionTrack.model_construct(
            track_index=0,
            name="Piano",
            instrument=InstrumentType.PIANO,
            notes=[bad_note],
            pedal_events=[],
        )
        return TranscriptionResult.model_construct(
            result_schema_version="1.0.0",
            time_unit="milliseconds",
            job_id=request.job_id,
            correlation_id=request.correlation_id,
            provider_id="broken_test",
            model_id="broken-piano-v1",
            model_version="1.0.0",
            audio_duration_ms=1000.0,
            sample_rate_hz=22050,
            channels=1,
            instrument=InstrumentType.PIANO,
            tracks=[bad_track],
            processing_metadata=ProcessingMetadata(
                inference_duration_ms=1.0,
                queue_wait_ms=0.0,
                device="mock",
                audio_sha256="a" * 64,
                is_mock_output=True,
            ),
            warnings=[],
        )

    async def shutdown(self) -> None:
        return None


async def test_unit_invalid_output_contract_rejected_by_runner(tmp_path: Path) -> None:
    reg = ModelRegistry()
    reg.register(_BrokenOutputProvider())
    runner = AsyncTranscriptionJobRunner(
        settings=_make_settings(tmp_path),
        registry=reg,
        metrics=MetricsCollector(),
        logger=StructuredEventLogger(),
    )
    req = TranscriptionRequest(
        job_id="job-invalid-out",
        correlation_id="corr-invalid-out",
        request_id="req-invalid-out",
        model_id="broken-piano-v1",
        model_version="1.0.0",
        instrument=InstrumentType.PIANO,
        audio_source=AudioSourceReference(
            media_asset_id="asset-broken",
            storage_bucket="mis-media",
            storage_key="workspaces/ws-1/original/broken.wav",
            expected_sha256="a" * 64,
            byte_size=1024,
            audio_format=AudioFormat.WAV,
            duration_ms=1000.0,
            sample_rate_hz=22050,
            channels=1,
        ),
    )
    await runner.submit_job(req)
    for _ in range(50):
        status = await runner.get_job_status("job-invalid-out")
        if status and status.status in ("FAILED", "SUCCEEDED"):
            break
        await asyncio.sleep(0.05)

    final = await runner.get_job_status("job-invalid-out")
    assert final is not None
    assert final.status == "FAILED"
    assert final.result is None
    assert final.error is not None
    assert final.error.error_code == TranscriptionErrorCode.INVALID_RESULT
    await runner.shutdown()


# =============================================================================
# PART 2: REAL PIANO MODEL EVALUATION TESTS (ACTUAL BasicPitchPianoProvider
#         + OFFICIAL APACHE-2.0 nmp.onnx — ZERO MOCKS!)
# =============================================================================


@pytest.fixture(scope="module")
def real_piano_context() -> Generator[dict[str, Any], None, None]:
    assert _ONNX_ARTIFACT_PATH.exists(), (
        "Official nmp.onnx artifact must be present at .model_artifacts/basic_pitch/icassp_2022/"
    )
    tmp_root = Path(tempfile.mkdtemp(prefix="mis-phase053-real-eval-"))
    storage = _InMemoryAudioStorage()
    settings = _make_settings(tmp_root)
    provider = BasicPitchPianoProvider(settings=settings, storage=storage)
    asyncio.run(provider.initialize())

    all_items = build_benchmark_dataset()
    pieces_by_id = {p.item_id: p for p in all_items if p.split == "test"}
    yield {"provider": provider, "storage": storage, "pieces": pieces_by_id, "tmp_root": tmp_root}
    asyncio.run(provider.shutdown())
    shutil.rmtree(tmp_root, ignore_errors=True)


async def _run_real_piece(
    ctx: dict[str, Any],
    piece_id: str,
    *,
    options: dict[str, Any] | None = None,
) -> tuple[TranscriptionResult, PianoBenchmarkItem, Any]:
    provider: BasicPitchPianoProvider = ctx["provider"]
    storage: _InMemoryAudioStorage = ctx["storage"]
    piece: PianoBenchmarkItem = ctx["pieces"][piece_id]

    wav_bytes, dur_sec = _piece_to_wav_bytes(piece)
    ws_id = "ws-eval-piano"
    orig_key = f"workspaces/{ws_id}/original/{piece_id}.wav"
    proc_key = f"workspaces/{ws_id}/derived/{piece_id}/preprocessed/v1.wav"
    sha = storage.put_bytes("mis-media", orig_key, wav_bytes)
    storage.put_bytes("mis-media", proc_key, wav_bytes)

    req = _build_request(
        job_id=f"eval-{piece_id}",
        bucket="mis-media",
        orig_key=orig_key,
        orig_sha=sha,
        proc_key=proc_key,
        proc_sha=sha,
        byte_size=len(wav_bytes),
        duration_sec=dur_sec,
        options=options,
    )
    result = await provider.transcribe(req)

    preds = [
        PredictedNote(
            midi_pitch=n.midi_pitch,
            onset_sec=(
                n.onset_seconds if n.onset_seconds is not None else n.onset_ms / 1000.0
            ),
            offset_sec=(
                n.offset_seconds if n.offset_seconds is not None else n.offset_ms / 1000.0
            ),
            confidence=n.confidence,
        )
        for n in result.tracks[0].notes
    ]
    metrics = evaluate_transcription(list(piece.notes), preds, duration_sec=dur_sec)
    return result, piece, metrics


async def test_eval_01_valid_piano_audio_and_full_provenance_contract(
    real_piano_context: dict[str, Any],
) -> None:
    result, _piece, metrics = await _run_real_piece(real_piano_context, "test_chord")
    # Strict contract & provenance verification
    assert result.result_schema_version == "1.0.0"
    assert result.provider_id == "spotify_basic_pitch"
    assert result.model_id == "basic-pitch-piano-v1"
    assert result.model_version == "1.0.0"
    assert result.processing_metadata.is_mock_output is False
    assert result.processing_metadata.device == "cpu"
    assert result.processing_metadata.preprocessing_profile_id == "piano_transcription_v1"
    assert result.processing_metadata.preprocessing_profile_version == "1.0.0"
    assert result.processing_metadata.source_audio_sha256 is not None
    assert result.processing_metadata.processed_audio_sha256 is not None
    assert result.processing_metadata.peak_ram_mb is not None
    assert result.processing_metadata.peak_ram_mb > 0
    assert result.processing_metadata.real_time_factor is not None
    assert result.processing_metadata.real_time_factor > 0
    assert result.processing_metadata.created_at is not None
    assert result.tracks[0].pedal_events == []

    notes = result.tracks[0].notes
    assert len(notes) >= 14
    prev_sort_key: tuple[float, int, float] | None = None
    for n in notes:
        assert n.note_id is not None and n.note_id.startswith("n_")
        assert n.onset_seconds is not None and n.offset_seconds is not None
        assert n.duration_seconds is not None and n.duration_seconds > 0
        assert n.onset_ms < n.offset_ms
        assert 21 <= n.midi_pitch <= 108
        assert n.velocity is None  # Basic Pitch must NEVER fabricate velocity!
        assert n.confidence is not None and 0.0 <= n.confidence <= 1.0
        assert n.source_segment_id == "seg_0000"
        cur_key = (n.onset_ms, n.midi_pitch, n.offset_ms)
        if prev_sort_key is not None:
            assert cur_key >= prev_sort_key
        prev_sort_key = cur_key

    assert metrics.onset_f1 >= 0.90
    assert metrics.note_f1 >= 0.85


async def test_eval_02_single_note(real_piano_context: dict[str, Any]) -> None:
    _res, _piece, m = await _run_real_piece(real_piano_context, "test_single_note")
    assert m.onset_f1 >= 0.95
    assert m.pitch_accuracy >= 0.95
    assert m.octave_error_count == 0


async def test_eval_03_chord(real_piano_context: dict[str, Any]) -> None:
    _res, _piece, m = await _run_real_piece(real_piano_context, "test_chord")
    assert m.onset_f1 >= 0.90
    assert m.note_f1 >= 0.85
    assert m.octave_error_count == 0


async def test_eval_04_arpeggio(real_piano_context: dict[str, Any]) -> None:
    _res, _piece, m = await _run_real_piece(real_piano_context, "test_arpeggio")
    assert m.onset_f1 >= 0.95
    assert m.note_f1 >= 0.80


async def test_eval_05_polyphonic_passage(real_piano_context: dict[str, Any]) -> None:
    _res, _piece, m = await _run_real_piece(real_piano_context, "test_polyphonic_passage")
    assert m.onset_f1 >= 0.85
    assert m.note_f1 >= 0.75
    assert m.frame_f1 >= 0.88


async def test_eval_06_high_register(real_piano_context: dict[str, Any]) -> None:
    res, _piece, m = await _run_real_piece(real_piano_context, "test_high_register")
    assert m.onset_f1 >= 0.95
    assert m.pitch_accuracy >= 0.95
    assert all(n.midi_pitch >= 84 for n in res.tracks[0].notes)


async def test_eval_07_low_register(real_piano_context: dict[str, Any]) -> None:
    res, _piece, m = await _run_real_piece(real_piano_context, "test_low_register")
    assert m.onset_f1 >= 0.95
    assert m.note_f1 >= 0.80
    assert m.octave_error_count == 0
    assert all(n.midi_pitch <= 52 for n in res.tracks[0].notes)


async def test_eval_08_soft_dynamics(real_piano_context: dict[str, Any]) -> None:
    _res, _piece, m = await _run_real_piece(real_piano_context, "test_soft_dynamics")
    assert m.onset_f1 >= 0.95
    assert m.note_f1 >= 0.90


async def test_eval_09_strong_dynamics(real_piano_context: dict[str, Any]) -> None:
    _res, _piece, m = await _run_real_piece(real_piano_context, "test_strong_dynamics")
    assert m.onset_f1 >= 0.95
    assert m.pitch_accuracy >= 0.95


async def test_eval_10_fast_passage(real_piano_context: dict[str, Any]) -> None:
    _res, _piece, m = await _run_real_piece(real_piano_context, "test_fast_passage")
    assert m.onset_f1 >= 0.95
    assert m.note_f1 >= 0.85


async def test_eval_11_slow_passage(real_piano_context: dict[str, Any]) -> None:
    _res, _piece, m = await _run_real_piece(real_piano_context, "test_slow_passage")
    assert m.onset_f1 >= 0.80
    assert m.frame_f1 >= 0.90


async def test_eval_12_long_sustained_notes(real_piano_context: dict[str, Any]) -> None:
    res, _piece, m = await _run_real_piece(
        real_piano_context, "test_long_sustained_segment_boundary"
    )
    assert m.frame_f1 >= 0.90
    max_dur = max(n.duration_seconds or 0.0 for n in res.tracks[0].notes)
    assert max_dur >= 2.0


async def test_eval_13_segment_boundary_notes_with_real_overlap_merging(
    real_piano_context: dict[str, Any],
) -> None:
    res, _piece, m = await _run_real_piece(
        real_piano_context,
        "test_long_sustained_segment_boundary",
        options={"segment_duration_sec": 5.0, "segment_overlap_sec": 1.0},
    )
    assert res.processing_metadata.segment_count == 3
    seg_ids = {n.source_segment_id for n in res.tracks[0].notes}
    assert len(seg_ids) >= 2
    assert m.onset_f1 >= 0.88
    assert m.note_f1 >= 0.75
    assert m.frame_f1 >= 0.92


async def test_eval_14_empty_silence_zero_false_positives(
    real_piano_context: dict[str, Any],
) -> None:
    res, _piece, m = await _run_real_piece(real_piano_context, "test_empty_silence")
    assert len(res.tracks[0].notes) == 0
    assert "EMPTY_TRANSCRIPTION" in res.warnings
    assert m.pred_count == 0


async def test_eval_15_noisy_recording_20db_snr(real_piano_context: dict[str, Any]) -> None:
    _res, _piece, m = await _run_real_piece(real_piano_context, "test_noisy_recording")
    assert m.onset_f1 >= 0.90
    assert m.note_f1 >= 0.90


async def test_eval_16_non_22050_stereo_fallback_ffmpeg_resampling(
    real_piano_context: dict[str, Any],
) -> None:
    """Verifies BasicPitchPianoProvider safely resamples stereo 44.1 kHz original WAV via FFmpeg."""
    provider: BasicPitchPianoProvider = real_piano_context["provider"]
    storage: _InMemoryAudioStorage = real_piano_context["storage"]

    notes = [
        GroundTruthNote(60, 0.2, 1.1, 88),
        GroundTruthNote(64, 0.2, 1.1, 86),
        GroundTruthNote(67, 0.2, 1.1, 84),
    ]
    mono_44k = synthesize_piano_audio(notes, duration_sec=1.6, sample_rate=44100)
    stereo = np.stack([mono_44k, mono_44k], axis=1)
    pcm16 = np.clip(np.round(stereo * 32767.0), -32768, 32767).astype("<i2")
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / "stereo44k.wav"
        with wave.open(str(p), "wb") as wf:
            wf.setnchannels(2)
            wf.setsampwidth(2)
            wf.setframerate(44100)
            wf.writeframes(pcm16.tobytes())
        wav_bytes = p.read_bytes()

    ws_id = "ws-resample"
    orig_key = f"workspaces/{ws_id}/original/stereo44k.wav"
    sha = storage.put_bytes("mis-media", orig_key, wav_bytes)
    req = TranscriptionRequest(
        job_id="eval-stereo-resample",
        correlation_id="corr-stereo-resample",
        request_id="req-stereo-resample",
        model_id="basic-pitch-piano-v1",
        model_version="1.0.0",
        instrument=InstrumentType.PIANO,
        audio_source=AudioSourceReference(
            media_asset_id="asset-stereo",
            storage_bucket="mis-media",
            storage_key=orig_key,
            expected_sha256=sha,
            byte_size=len(wav_bytes),
            audio_format=AudioFormat.WAV,
            duration_ms=1600.0,
            sample_rate_hz=44100,
            channels=2,
        ),
    )
    res = await provider.transcribe(req)
    detected_pitches = {n.midi_pitch for n in res.tracks[0].notes}
    assert {60, 64, 67}.issubset(detected_pitches)
    assert res.processing_metadata.is_mock_output is False
