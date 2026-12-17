from __future__ import annotations

import asyncio
import hmac
import os
import shutil
import time
import uuid
import wave
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np
import onnxruntime as ort
import psutil

from app.config import AIServiceSettings
from app.preprocessing.schemas import PreprocessingPipelineException
from app.preprocessing.storage import PreprocessingStoragePort, S3SigV4StorageClient
from app.providers.base import TranscriptionProviderException
from app.providers.basic_pitch_decoder import (
    BASIC_PITCH_PIANO_TUNED_CONFIG,
    BASIC_PITCH_SAMPLE_RATE,
    BasicPitchDecodingConfig,
    DecodedPianoNote,
    decode_basic_pitch_notes,
    run_basic_pitch_onnx_frames,
)
from app.providers.future_piano_adapter import ExternalPianoModelAdapter
from app.providers.segment_merger import (
    SegmentMergeConfig,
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

# Official Apache-2.0 Spotify Basic Pitch ICASSP 2022 ONNX model checksum
BASIC_PITCH_ONNX_OFFICIAL_SHA256 = (
    "2c3c1d144bfa61ad236e92e169c13535c880469a12a047d4e73451f2c059a0ec"
)
_FORBIDDEN_PICKLE_SUFFIXES = frozenset({".pkl", ".pickle", ".pth", ".pt", ".joblib", ".dill"})


def _extract_workspace_id_from_key(storage_key: str) -> str:
    parts = storage_key.split("/")
    if len(parts) < 4 or parts[0] != "workspaces" or not parts[1]:
        raise ValueError("Invalid canonical workspaces/<workspace_id>/... storage key.")
    return parts[1]


@dataclass(frozen=True)
class _RawPianoInferenceOutput:
    notes: list[DecodedPianoNote]
    audio_duration_sec: float
    sample_rate_hz: int
    channels: int
    source_audio_sha256: str
    processed_audio_sha256: str | None
    preprocessing_profile_id: str | None
    preprocessing_profile_version: str | None
    inference_duration_ms: float
    peak_ram_mb: float
    real_time_factor: float
    segment_count: int
    inference_parameters: dict[str, Any]
    warnings: list[str]


class BasicPitchPianoProvider(ExternalPianoModelAdapter):
    """Real Piano Transcription Provider backed by Apache-2.0 Spotify Basic Pitch ONNX (`nmp.onnx`).

    Security & Reliability Properties:
    - Strictly refuses pickle-based weight formats; permits only verified `.onnx` graphs.
    - Cryptographically verifies SHA-256 of `nmp.onnx` before creating an ONNX InferenceSession.
    - Enforces bounded ONNX CPU thread count and available host RAM checks before inference.
    - Reads authorized audio exclusively via private object storage with SHA-256 verification and
      strict workspace prefix containment (prefers Phase 05.2 verified derived PCM WAV).
    - Uses non-shell `ffmpeg -protocol_whitelist file` inside an isolated `0o700` temp directory
      (unconditionally cleaned in `finally:`) whenever input audio requires resampling to 22.05 kHz.
    - Supports overlap-based segmented transcription with boundary note stitching & deduplication.
    - Explicitly leaves `velocity=None` (Basic Pitch does not estimate calibrated piano hammer
      velocity) and marks `is_mock_output=False`.
    """

    def __init__(
        self,
        *,
        settings: AIServiceSettings,
        storage: PreprocessingStoragePort,
        artifact_location: str | None = None,
        artifact_sha256: str | None = None,
        decoding_config: BasicPitchDecodingConfig | None = None,
        provider_id: str = "spotify_basic_pitch",
        model_id: str = "basic-pitch-piano-v1",
        model_version: str = "1.0.0",
        is_default: bool = True,
        status: ModelStatus = ModelStatus.AVAILABLE,
    ) -> None:
        self._settings = settings
        self._storage = storage
        self._decoding_config = decoding_config or BASIC_PITCH_PIANO_TUNED_CONFIG
        self._session: ort.InferenceSession | None = None

        eff_location = artifact_location or settings.basic_pitch_artifact_location
        eff_sha256 = artifact_sha256 or settings.basic_pitch_artifact_sha256

        metadata = ModelMetadata(
            provider_id=provider_id,
            model_id=model_id,
            model_version=model_version,
            display_name="Spotify Basic Pitch ONNX — Piano-Tuned v1 (Apache-2.0)",
            instrument_support=(InstrumentType.PIANO,),
            capabilities=ProviderCapabilities(
                supported_instruments=(InstrumentType.PIANO,),
                monophonic=True,
                polyphonic=True,
                note_onset_detection=True,
                note_offset_detection=True,
                pitch_estimation=True,
                velocity_estimation=False,  # Honest: Basic Pitch does not produce piano velocity
                sustain_pedal_support=False,  # Honest: no sustain pedal head
                multi_channel_audio=True,
                min_sample_rate_hz=8000,
                max_sample_rate_hz=192000,
                max_duration_sec=1800.0,
                max_file_size_bytes=104_857_600,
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
                    velocity_estimation=False,
                    sustain_pedal_detection=False,
                    hand_separation=False,
                ),
            ),
            runtime_requirements=RuntimeRequirements(
                cpu_cores=float(settings.onnx_intra_op_threads),
                memory_mb=512,
                gpu_required=False,
                gpu_memory_mb=None,
                python_version=">=3.11,<3.13",
            ),
            artifact_location=eff_location,
            model_config_params={
                "license": "Apache-2.0",
                "architecture": "Harmonic-CQT 2D CNN (ICASSP 2022)",
                "decoding": self._decoding_config.to_dict(),
                "segment_duration_sec": settings.transcription_segment_duration_sec,
                "segment_overlap_sec": settings.transcription_segment_overlap_sec,
            },
            artifact_sha256=eff_sha256,
            framework="onnxruntime",
            framework_version=ort.__version__,
            precision_mode="fp32",
            status=status,
            is_default=is_default,
            is_test_provider=False,
        )
        super().__init__(metadata=metadata, artifacts_root=settings.model_artifacts_dir)

    def _check_memory_headroom(self, required_mb: int) -> None:
        avail_mb = psutil.virtual_memory().available / (1024 * 1024)
        if avail_mb < required_mb:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.INSUFFICIENT_RESOURCES,
                    message=(
                        f"Insufficient available RAM ({avail_mb:.1f} MB < required "
                        f"{required_mb} MB) to execute piano transcription safely."
                    ),
                    retryable=True,
                    provider_id=self._metadata.provider_id,
                    model_id=self._metadata.model_id,
                    model_version=self._metadata.model_version,
                )
            )

    async def _load_weights(self, verified_artifact_path: Path) -> None:
        suffix = verified_artifact_path.suffix.lower()
        if suffix in _FORBIDDEN_PICKLE_SUFFIXES or suffix != ".onnx":
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.MODEL_INIT_FAILED,
                    message=(
                        f"Refusing to load non-ONNX artifact '{verified_artifact_path.name}'; "
                        "pickle/PyTorch serialized artifacts are strictly prohibited."
                    ),
                    retryable=False,
                    provider_id=self._metadata.provider_id,
                    model_id=self._metadata.model_id,
                    model_version=self._metadata.model_version,
                )
            )

        self._check_memory_headroom(self._settings.min_available_ram_mb)

        def _create_session() -> ort.InferenceSession:
            sess_opts = ort.SessionOptions()
            sess_opts.intra_op_num_threads = self._settings.onnx_intra_op_threads
            sess_opts.inter_op_num_threads = 1
            sess_opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
            return ort.InferenceSession(
                str(verified_artifact_path),
                sess_options=sess_opts,
                providers=["CPUExecutionProvider"],
            )

        self._session = await asyncio.to_thread(_create_session)

    async def health_check(self) -> ModelHealthStatus:
        start = time.perf_counter()
        artifact_ok = False
        details = "Model artifact missing"
        if self._metadata.artifact_location is not None:
            candidate = (self._artifacts_root / self._metadata.artifact_location).resolve()
            try:
                candidate.relative_to(self._artifacts_root.resolve())
                artifact_ok = candidate.is_file()
                if artifact_ok:
                    details = (
                        "ONNX session initialized and ready"
                        if self._initialized and self._session is not None
                        else "ONNX artifact verified present (lazy init pending)"
                    )
            except ValueError:
                artifact_ok = False
                details = "Artifact path escapes model_artifacts_dir"

        healthy = artifact_ok and self._metadata.status == ModelStatus.AVAILABLE
        latency_ms = (time.perf_counter() - start) * 1000.0
        return ModelHealthStatus(
            provider_id=self._metadata.provider_id,
            model_id=self._metadata.model_id,
            model_version=self._metadata.model_version,
            healthy=healthy,
            initialized=self._initialized and self._session is not None,
            status=self._metadata.status if healthy else ModelStatus.FAILED,
            checked_at=datetime.now(UTC),
            latency_ms=latency_ms,
            details=details,
        )

    async def _decode_to_22050_mono_float32(
        self, local_audio_path: Path, job_dir: Path
    ) -> tuple[np.ndarray, float]:
        """Reads PCM16 22050Hz mono WAV directly, or safely resamples via hardened FFmpeg."""
        try:
            with wave.open(str(local_audio_path), "rb") as wf:
                sr = wf.getframerate()
                ch = wf.getnchannels()
                sw = wf.getsampwidth()
                n_frames = wf.getnframes()
                if sr == BASIC_PITCH_SAMPLE_RATE and ch == 1 and sw == 2 and n_frames > 0:
                    raw = wf.readframes(n_frames)
                    samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
                    if samples.size > 0:
                        return samples, samples.size / float(BASIC_PITCH_SAMPLE_RATE)
        except (wave.Error, EOFError, OSError):
            pass  # Fall through to hardened FFmpeg decode/resample

        resampled_path = job_dir / "model_input_22050.wav"
        proc = await asyncio.create_subprocess_exec(
            "ffmpeg",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-protocol_whitelist",
            "file",
            "-threads",
            str(self._settings.ffmpeg_threads),
            "-y",
            "-i",
            str(local_audio_path),
            "-map",
            "0:a:0",
            "-vn",
            "-sn",
            "-dn",
            "-acodec",
            "pcm_s16le",
            "-ar",
            str(BASIC_PITCH_SAMPLE_RATE),
            "-ac",
            "1",
            "-f",
            "wav",
            str(resampled_path),
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            _out, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=30.0)
        except TimeoutError as exc:
            proc.kill()
            await proc.wait()
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.INFERENCE_TIMEOUT,
                    message="Audio decoding for piano inference timed out.",
                    retryable=True,
                    provider_id=self._metadata.provider_id,
                    model_id=self._metadata.model_id,
                    model_version=self._metadata.model_version,
                )
            ) from exc

        if proc.returncode != 0 or not resampled_path.is_file():
            err_msg = stderr_b.decode("utf-8", errors="replace").strip()[:250]
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.INVALID_AUDIO_INPUT,
                    message=f"Corrupted or unreadable audio artifact: {err_msg or 'decode failed'}",
                    retryable=False,
                    provider_id=self._metadata.provider_id,
                    model_id=self._metadata.model_id,
                    model_version=self._metadata.model_version,
                )
            )

        try:
            with wave.open(str(resampled_path), "rb") as wf:
                n_frames = wf.getnframes()
                raw = wf.readframes(n_frames)
                samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
                if samples.size == 0:
                    raise ValueError("Empty PCM audio")
                return samples, samples.size / float(BASIC_PITCH_SAMPLE_RATE)
        except Exception as exc:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.INVALID_AUDIO_INPUT,
                    message=f"Decoded audio artifact is corrupted or empty: {exc}",
                    retryable=False,
                    provider_id=self._metadata.provider_id,
                    model_id=self._metadata.model_id,
                    model_version=self._metadata.model_version,
                )
            ) from exc

    async def _run_inference(self, request: TranscriptionRequest) -> _RawPianoInferenceOutput:
        if self._session is None:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.PROVIDER_UNAVAILABLE,
                    message="BasicPitchPianoProvider ONNX session is not initialized.",
                    retryable=True,
                    provider_id=self._metadata.provider_id,
                    model_id=self._metadata.model_id,
                    model_version=self._metadata.model_version,
                )
            )

        # Memory guard (supports controlled test-only threshold override in test env)
        req_ram_mb = self._settings.min_available_ram_mb
        if self._settings.app_env == "test":
            override_ram = request.options.get("min_required_ram_mb")
            if isinstance(override_ram, (int, float)) and override_ram > 0:
                req_ram_mb = int(override_ram)
            sim_delay_ms = request.options.get("simulate_delay_ms")
            if isinstance(sim_delay_ms, (int, float)) and sim_delay_ms > 0:
                await asyncio.sleep(min(float(sim_delay_ms) / 1000.0, 30.0))
        self._check_memory_headroom(req_ram_mb)

        audio_ref = request.audio_source
        try:
            workspace_id = _extract_workspace_id_from_key(audio_ref.storage_key)
        except ValueError as exc:
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.INVALID_AUDIO_INPUT,
                    message=str(exc),
                    retryable=False,
                    provider_id=self._metadata.provider_id,
                    model_id=self._metadata.model_id,
                    model_version=self._metadata.model_version,
                )
            ) from exc

        if (
            audio_ref.processed_storage_key is not None
            and audio_ref.processed_storage_bucket is not None
            and audio_ref.processed_sha256 is not None
        ):
            use_processed = True
            target_bucket = audio_ref.processed_storage_bucket
            target_key = audio_ref.processed_storage_key
            expected_sha = audio_ref.processed_sha256
        else:
            use_processed = False
            target_bucket = audio_ref.storage_bucket
            target_key = audio_ref.storage_key
            expected_sha = audio_ref.expected_sha256

        if use_processed and not target_key.startswith(f"workspaces/{workspace_id}/derived/"):
            raise TranscriptionProviderException(
                TranscriptionError(
                    error_code=TranscriptionErrorCode.INVALID_AUDIO_INPUT,
                    message="Cross-workspace processed_storage_key rejected.",
                    retryable=False,
                    provider_id=self._metadata.provider_id,
                    model_id=self._metadata.model_id,
                    model_version=self._metadata.model_version,
                )
            )

        tmp_root = self._settings.preprocessing_tmp_dir
        tmp_root.mkdir(parents=True, exist_ok=True)
        safe_id = "".join(c if c.isalnum() or c in "-_" else "_" for c in request.job_id)[:48]
        job_dir = tmp_root / f"infer-{safe_id}-{uuid.uuid4().hex[:8]}"
        job_dir.mkdir(mode=0o700, parents=False, exist_ok=False)

        try:
            local_path = job_dir / "input_audio.bin"
            try:
                if isinstance(self._storage, S3SigV4StorageClient):
                    dl = await self._storage.download_audio_verified(
                        workspace_id=workspace_id,
                        bucket=target_bucket,
                        key=target_key,
                        dest_path=local_path,
                        max_bytes=self._metadata.capabilities.max_file_size_bytes,
                    )
                else:
                    dl = await self._storage.download_original_verified(
                        workspace_id=workspace_id,
                        bucket=target_bucket,
                        key=target_key,
                        dest_path=local_path,
                        max_bytes=self._metadata.capabilities.max_file_size_bytes,
                    )
            except PreprocessingPipelineException as prep_exc:
                raise TranscriptionProviderException(
                    TranscriptionError(
                        error_code=(
                            TranscriptionErrorCode.PROVIDER_UNAVAILABLE
                            if prep_exc.error.retryable
                            else TranscriptionErrorCode.INVALID_AUDIO_INPUT
                        ),
                        message=prep_exc.error.message,
                        retryable=prep_exc.error.retryable,
                        provider_id=self._metadata.provider_id,
                        model_id=self._metadata.model_id,
                        model_version=self._metadata.model_version,
                    )
                ) from prep_exc

            if not hmac.compare_digest(dl.sha256_hex.lower(), expected_sha.lower()):
                raise TranscriptionProviderException(
                    TranscriptionError(
                        error_code=TranscriptionErrorCode.INVALID_AUDIO_INPUT,
                        message=(
                            "Downloaded audio artifact SHA-256 mismatch; refusing corrupted input."
                        ),
                        retryable=False,
                        provider_id=self._metadata.provider_id,
                        model_id=self._metadata.model_id,
                        model_version=self._metadata.model_version,
                    )
                )

            samples, actual_duration_sec = await self._decode_to_22050_mono_float32(
                dl.local_path, job_dir
            )

            seg_dur = float(
                request.options.get(
                    "segment_duration_sec", self._settings.transcription_segment_duration_sec
                )
            )
            seg_overlap = float(
                request.options.get(
                    "segment_overlap_sec", self._settings.transcription_segment_overlap_sec
                )
            )
            seg_dur = max(2.0, min(seg_dur, 600.0))
            seg_overlap = max(0.0, min(seg_overlap, seg_dur * 0.4))

            session = self._session
            decoding_cfg = self._decoding_config

            def _execute_onnx_sync() -> tuple[list[DecodedPianoNote], int, float]:
                proc = psutil.Process(os.getpid())
                peak_mb = proc.memory_info().rss / (1024 * 1024)
                windows = plan_overlapping_segments(
                    actual_duration_sec,
                    segment_duration_sec=seg_dur,
                    overlap_sec=seg_overlap,
                )
                seg_outputs: list[tuple[Any, list[DecodedPianoNote]]] = []
                for win in windows:
                    s_idx = int(round(win.start_sec * BASIC_PITCH_SAMPLE_RATE))
                    e_idx = int(round(win.end_sec * BASIC_PITCH_SAMPLE_RATE))
                    chunk = samples[s_idx:e_idx]
                    chunk_dur = max(0.01, chunk.size / float(BASIC_PITCH_SAMPLE_RATE))
                    chunk_rms = (
                        float(np.sqrt(np.mean(chunk.astype(np.float64) ** 2)))
                        if chunk.size > 0
                        else 0.0
                    )
                    n_probs, o_probs, _ = run_basic_pitch_onnx_frames(session, chunk)
                    peak_mb = max(peak_mb, proc.memory_info().rss / (1024 * 1024))
                    local_notes = decode_basic_pitch_notes(
                        n_probs,
                        o_probs,
                        audio_duration_sec=chunk_dur,
                        audio_rms=chunk_rms,
                        config=decoding_cfg,
                        source_segment_id=win.segment_id,
                    )
                    seg_outputs.append((win, local_notes))

                merged = merge_segmented_notes(
                    seg_outputs,
                    audio_duration_sec=actual_duration_sec,
                    config=SegmentMergeConfig(
                        segment_duration_sec=seg_dur,
                        overlap_sec=seg_overlap,
                    ),
                )
                return merged, len(windows), round(peak_mb, 2)

            t0 = time.perf_counter()
            merged_notes, seg_count, peak_ram_mb = await asyncio.to_thread(_execute_onnx_sync)
            infer_ms = round((time.perf_counter() - t0) * 1000.0, 3)
            rtf = round((infer_ms / 1000.0) / max(0.01, actual_duration_sec), 5)

            warnings: list[str] = []
            if not merged_notes:
                warnings.append("EMPTY_TRANSCRIPTION")
            warnings.append(
                "VELOCITY_UNAVAILABLE: Spotify Basic Pitch does not estimate piano hammer velocity."
            )

            return _RawPianoInferenceOutput(
                notes=merged_notes,
                audio_duration_sec=actual_duration_sec,
                sample_rate_hz=BASIC_PITCH_SAMPLE_RATE,
                channels=1,
                source_audio_sha256=audio_ref.expected_sha256,
                processed_audio_sha256=audio_ref.processed_sha256 if use_processed else None,
                preprocessing_profile_id=audio_ref.preprocessing_profile_id,
                preprocessing_profile_version=audio_ref.preprocessing_profile_version,
                inference_duration_ms=infer_ms,
                peak_ram_mb=peak_ram_mb,
                real_time_factor=rtf,
                segment_count=seg_count,
                inference_parameters={
                    **decoding_cfg.to_dict(),
                    "segment_duration_sec": seg_dur,
                    "segment_overlap_sec": seg_overlap,
                    "onnx_intra_op_threads": self._settings.onnx_intra_op_threads,
                },
                warnings=warnings,
            )
        finally:
            shutil.rmtree(job_dir, ignore_errors=True)

    def _normalize_output(
        self, request: TranscriptionRequest, raw_output: Any
    ) -> TranscriptionResult:
        out: _RawPianoInferenceOutput = raw_output
        duration_ms = round(out.audio_duration_sec * 1000.0, 3)

        note_events: list[NoteEvent] = []
        for idx, n in enumerate(out.notes, start=1):
            onset_ms = round(n.onset_sec * 1000.0, 3)
            offset_ms = round(min(out.audio_duration_sec, n.offset_sec) * 1000.0, 3)
            if offset_ms <= onset_ms:
                continue
            onset_sec = round(onset_ms / 1000.0, 4)
            offset_sec = round(offset_ms / 1000.0, 4)
            dur_sec = round(offset_sec - onset_sec, 4)
            if dur_sec <= 0.0:
                continue
            note_events.append(
                NoteEvent(
                    note_id=f"n_{idx:05d}",
                    onset_ms=onset_ms,
                    offset_ms=offset_ms,
                    onset_seconds=onset_sec,
                    offset_seconds=offset_sec,
                    duration_seconds=dur_sec,
                    midi_pitch=n.midi_pitch,
                    velocity=None,  # Never fabricate velocity when model doesn't support it
                    confidence=n.confidence,
                    source_segment_id=n.source_segment_id,
                    hand=None,
                    staff=None,
                )
            )

        return TranscriptionResult(
            job_id=request.job_id,
            correlation_id=request.correlation_id,
            provider_id=self._metadata.provider_id,
            model_id=self._metadata.model_id,
            model_version=self._metadata.model_version,
            audio_duration_ms=max(1.0, duration_ms),
            sample_rate_hz=out.sample_rate_hz,
            channels=out.channels,
            instrument=InstrumentType.PIANO,
            tracks=[
                TranscriptionTrack(
                    track_index=0,
                    name="Piano",
                    instrument=InstrumentType.PIANO,
                    notes=note_events,
                    pedal_events=[],
                )
            ],
            processing_metadata=ProcessingMetadata(
                inference_duration_ms=out.inference_duration_ms,
                queue_wait_ms=0.0,
                device="cpu",
                audio_sha256=out.processed_audio_sha256 or out.source_audio_sha256,
                is_mock_output=False,
                preprocessing_profile_id=out.preprocessing_profile_id,
                preprocessing_profile_version=out.preprocessing_profile_version,
                source_audio_sha256=out.source_audio_sha256,
                processed_audio_sha256=out.processed_audio_sha256,
                inference_parameters=out.inference_parameters,
                peak_ram_mb=out.peak_ram_mb,
                real_time_factor=out.real_time_factor,
                segment_count=out.segment_count,
                created_at=datetime.now(UTC),
            ),
            warnings=out.warnings,
        )

    async def shutdown(self) -> None:
        self._session = None
        self._initialized = False
