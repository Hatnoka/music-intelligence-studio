from __future__ import annotations

import array
import asyncio
import math
import shutil
import sys
import time
import uuid
import wave
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app.config import AIServiceSettings
from app.preprocessing.profiles import PreprocessingProfileRegistry
from app.preprocessing.schemas import (
    AudioSegmentArtifact,
    PreprocessingError,
    PreprocessingErrorCode,
    PreprocessingPipelineException,
    PreprocessingProfile,
    PreprocessingRequest,
    PreprocessingResult,
    SignalAnalysisMetrics,
)
from app.preprocessing.storage import PreprocessingStoragePort, compute_file_sha256
from app.preprocessing.validator import assert_safe_local_file, validate_audio_file

_SILENCE_THRESHOLD_DBFS = -50.0
_CLIPPING_SAMPLE_ABS = 32767
_MIN_CLIPPED_SAMPLES = 3


def _build_posix_rlimit_preexec(
    *,
    cpu_limit_sec: int,
    max_file_bytes: int,
    memory_limit_mb: int,
) -> Callable[[], None] | None:
    if sys.platform == "win32":
        return None
    import resource  # pragma: no cover - Linux container runtime

    def _apply_limits() -> None:  # pragma: no cover
        resource.setrlimit(resource.RLIMIT_CPU, (cpu_limit_sec, cpu_limit_sec))
        resource.setrlimit(resource.RLIMIT_FSIZE, (max_file_bytes, max_file_bytes))
        resource.setrlimit(resource.RLIMIT_NOFILE, (128, 128))
        mem_bytes = memory_limit_mb * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (mem_bytes, mem_bytes))

    return _apply_limits


def analyze_pcm16_wav(wav_path: Path) -> tuple[SignalAnalysisMetrics, int, int, int, int]:
    """Streaming, deterministic, pure-stdlib PCM16 WAV signal analyzer.

    Computes exact Peak dBFS, RMS dBFS, clipping statistics, and 50ms-frame silence metrics
    without loading the entire waveform into RAM and without modifying any audio sample.

    Returns: (metrics, duration_ms, sample_rate_hz, channels, bit_depth)
    """
    with wave.open(str(wav_path), "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        sample_rate = wf.getframerate()
        total_frames = wf.getnframes()

        if sampwidth != 2 or channels <= 0 or sample_rate <= 0 or total_frames <= 0:
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.CORRUPTED_AUDIO,
                    message="Normalized PCM WAV is empty or has invalid PCM16 stream parameters.",
                    retryable=False,
                )
            )

        window_frames = max(1, int(sample_rate * 0.05))  # 50ms analysis windows
        total_samples = 0
        peak_abs = 0
        sum_squares = 0.0
        clipped_samples = 0

        total_windows = 0
        silent_windows = 0
        leading_silent_windows = 0
        trailing_silent_windows = 0
        seen_non_silent = False

        while True:
            raw_bytes = wf.readframes(window_frames)
            if not raw_bytes:
                break
            samples = array.array("h")
            samples.frombytes(raw_bytes)
            if sys.byteorder == "big":
                samples.byteswap()
            n = len(samples)
            if n == 0:
                continue

            win_sq = 0.0
            for s in samples:
                abs_s = -s if s < 0 else s
                if abs_s > peak_abs:
                    peak_abs = abs_s
                if abs_s >= _CLIPPING_SAMPLE_ABS:
                    clipped_samples += 1
                fs = float(s)
                win_sq += fs * fs

            sum_squares += win_sq
            total_samples += n

            win_rms = math.sqrt(win_sq / n) / 32768.0
            win_dbfs = 20.0 * math.log10(win_rms) if win_rms > 0.0 else -120.0
            is_win_silent = win_dbfs <= _SILENCE_THRESHOLD_DBFS

            total_windows += 1
            if is_win_silent:
                silent_windows += 1
                if not seen_non_silent:
                    leading_silent_windows += 1
                trailing_silent_windows += 1
            else:
                seen_non_silent = True
                trailing_silent_windows = 0

    if total_samples == 0:
        raise PreprocessingPipelineException(
            PreprocessingError(
                error_code=PreprocessingErrorCode.CORRUPTED_AUDIO,
                message="Normalized PCM WAV decoded zero samples.",
                retryable=False,
            )
        )

    duration_ms = max(1, round((total_frames / float(sample_rate)) * 1000.0))
    peak_norm = peak_abs / 32768.0
    rms_norm = math.sqrt(sum_squares / total_samples) / 32768.0

    peak_dbfs = round(20.0 * math.log10(peak_norm), 3) if peak_norm > 0.0 else None
    rms_dbfs = round(20.0 * math.log10(rms_norm), 3) if rms_norm > 0.0 else None

    clipped_ratio = round(clipped_samples / float(total_samples), 6)
    clipping_detected = clipped_samples >= _MIN_CLIPPED_SAMPLES or clipped_ratio >= 0.0005

    silence_ratio = (
        round(silent_windows / float(total_windows), 5) if total_windows > 0 else 1.0
    )
    leading_silence_ms = min(duration_ms, leading_silent_windows * 50)
    trailing_silence_ms = min(duration_ms, trailing_silent_windows * 50)
    is_mostly_silent = silence_ratio >= 0.95

    metrics = SignalAnalysisMetrics(
        peak_dbfs=peak_dbfs,
        rms_dbfs=rms_dbfs,
        clipping_detected=clipping_detected,
        clipped_sample_count=clipped_samples,
        clipped_sample_ratio=clipped_ratio,
        silence_ratio=silence_ratio,
        leading_silence_ms=leading_silence_ms,
        trailing_silence_ms=trailing_silence_ms,
        is_mostly_silent=is_mostly_silent,
    )
    return metrics, duration_ms, sample_rate, channels, sampwidth * 8


class HardenedAudioPreprocessor:
    """Safe, reproducible, versioned FFmpeg audio preprocessing pipeline.

    - Strictly isolated from TranscriptionProvider implementations.
    - Never runs FFmpeg via shell interpolation.
    - Restricts FFmpeg protocols strictly to `file` (blocks http/https/tcp/udp/concat/pipe).
    - Preserves original audio immutably in private object storage.
    - Guarantees cleanup of isolated per-job temp directories on success, error, or cancellation.
    """

    def __init__(
        self,
        *,
        settings: AIServiceSettings,
        profile_registry: PreprocessingProfileRegistry,
        storage: PreprocessingStoragePort,
    ) -> None:
        self._settings = settings
        self._profiles = profile_registry
        self._storage = storage
        self._cached_ffmpeg_version: str | None = None

    async def get_ffmpeg_version(self) -> str:
        if self._cached_ffmpeg_version is not None:
            return self._cached_ffmpeg_version
        proc = await asyncio.create_subprocess_exec(
            "ffmpeg",
            "-version",
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout_b, _ = await asyncio.wait_for(proc.communicate(), timeout=5.0)
        except TimeoutError:
            proc.kill()
            await proc.wait()
            return "unknown"
        first_line = stdout_b.decode("utf-8", errors="replace").splitlines()[0] if stdout_b else ""
        self._cached_ffmpeg_version = first_line.strip()[:120] or "unknown"
        return self._cached_ffmpeg_version

    def _prepare_isolated_job_dir(self, job_id: str) -> Path:
        root = self._settings.preprocessing_tmp_dir
        root.mkdir(parents=True, exist_ok=True)
        if root.is_symlink():
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.PATH_SECURITY_VIOLATION,
                    message="Preprocessing temporary root directory cannot be a symlink.",
                    retryable=False,
                )
            )
        safe_id = "".join(c if c.isalnum() or c in "-_" else "_" for c in job_id)[:64]
        job_dir = root / f"prep-{safe_id}-{uuid.uuid4().hex[:10]}"
        job_dir.mkdir(mode=0o700, parents=False, exist_ok=False)
        return job_dir

    async def _run_safe_ffmpeg(
        self,
        args: list[str],
        *,
        timeout_sec: float,
        max_output_bytes: int,
    ) -> None:
        cmd = [
            "ffmpeg",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-protocol_whitelist",
            "file",
            "-threads",
            str(self._settings.ffmpeg_threads),
            *args,
        ]
        preexec = _build_posix_rlimit_preexec(
            cpu_limit_sec=max(10, int(timeout_sec) + 5),
            max_file_bytes=max_output_bytes,
            memory_limit_mb=self._settings.ffmpeg_max_memory_mb,
        )
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            preexec_fn=preexec,
        )
        try:
            _stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout_sec)
        except TimeoutError as exc:
            proc.kill()
            await proc.wait()
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.PREPROCESSING_TIMEOUT,
                    message=f"FFmpeg preprocessing exceeded timeout of {timeout_sec}s.",
                    retryable=True,
                )
            ) from exc
        except asyncio.CancelledError:
            proc.kill()
            await proc.wait()
            raise

        if proc.returncode != 0:
            err_snippet = stderr_b.decode("utf-8", errors="replace").strip()[:300]
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.CORRUPTED_AUDIO,
                    message=f"FFmpeg decode/normalization failed: {err_snippet or 'non-zero exit'}",
                    retryable=False,
                )
            )

    async def preprocess(
        self,
        request: PreprocessingRequest,
        *,
        profile: PreprocessingProfile | None = None,
    ) -> PreprocessingResult:
        started_at = datetime.now(UTC)
        perf_start = time.perf_counter()
        resolved_profile = profile or self._profiles.resolve(
            request.profile_id, request.profile_version
        )
        ffmpeg_version = await self.get_ffmpeg_version()
        effective_timeout = request.timeout_sec or self._settings.preprocessing_timeout_sec
        eff_max_bytes = min(
            request.max_file_size_bytes or resolved_profile.max_file_size_bytes,
            resolved_profile.max_file_size_bytes,
        )
        eff_max_seg_sec = (
            request.max_segment_duration_sec or resolved_profile.max_segment_duration_sec
        )

        # Controlled test-only delay hook for worker crash / split-brain integration tests
        if self._settings.app_env == "test":
            sim_delay_ms = request.options.get("simulate_delay_ms")
            if isinstance(sim_delay_ms, (int, float)) and sim_delay_ms > 0:
                await asyncio.sleep(min(float(sim_delay_ms) / 1000.0, 30.0))

        job_dir = self._prepare_isolated_job_dir(request.job_id)
        try:
            raw_input_path = job_dir / "source.bin"
            normalized_path = job_dir / "normalized.wav"

            # 1. Stream original audio from private storage & compute real SHA-256 (read-only!)
            downloaded = await self._storage.download_original_verified(
                workspace_id=request.workspace_id,
                bucket=request.storage_bucket,
                key=request.source_storage_key,
                dest_path=raw_input_path,
                max_bytes=eff_max_bytes,
            )

            # 2. Full audio validation (extension, MIME, magic bytes, SHA-256, ffprobe, limits)
            validation_report, _probe_meta = await validate_audio_file(
                file_path=downloaded.local_path,
                allowed_root=job_dir,
                file_size_bytes=downloaded.byte_size,
                actual_sha256=downloaded.sha256_hex,
                expected_sha256=request.expected_original_sha256,
                profile=resolved_profile,
                original_filename=request.original_filename,
                declared_mime_type=request.declared_mime_type,
                max_file_size_bytes=request.max_file_size_bytes,
                max_duration_sec=request.max_duration_sec,
                ffprobe_timeout_sec=min(15.0, effective_timeout),
            )

            # 3. Deterministic FFmpeg decode + channel/sample-rate/PCM16 normalization
            #    Strictly NO silence trimming and NO denoise filters!
            safe_in = assert_safe_local_file(downloaded.local_path, job_dir)
            max_pcm_bytes = max(
                eff_max_bytes * 4,
                int(
                    (request.max_duration_sec or resolved_profile.max_duration_sec)
                    * resolved_profile.target_sample_rate_hz
                    * resolved_profile.target_channels
                    * 2
                )
                + 1_048_576,
            )
            await self._run_safe_ffmpeg(
                [
                    "-y",
                    "-i",
                    str(safe_in),
                    "-map",
                    "0:a:0",
                    "-vn",
                    "-sn",
                    "-dn",
                    "-max_muxing_queue_size",
                    "1024",
                    "-acodec",
                    resolved_profile.target_codec,
                    "-ar",
                    str(resolved_profile.target_sample_rate_hz),
                    "-ac",
                    str(resolved_profile.target_channels),
                    "-f",
                    resolved_profile.target_format,
                    str(normalized_path),
                ],
                timeout_sec=effective_timeout,
                max_output_bytes=max_pcm_bytes,
            )

            safe_norm = assert_safe_local_file(normalized_path, job_dir)

            # 4. Deterministic signal analysis (Peak/RMS dBFS, clipping, silence — read-only!)
            signal_metrics, norm_dur_ms, norm_sr, norm_ch, norm_bit_depth = analyze_pcm16_wav(
                safe_norm
            )

            warnings: list[str] = []
            if signal_metrics.clipping_detected:
                warnings.append("AUDIO_CLIPPING_DETECTED")
            if signal_metrics.is_mostly_silent:
                warnings.append("AUDIO_MOSTLY_SILENT")

            # 5. Upload verified normalized WAV strictly under workspaces/{wsId}/derived/...
            output_prefix = request.output_storage_prefix.rstrip("/")
            normalized_key = f"{output_prefix}/normalized.wav"
            uploaded_main = await self._storage.upload_derived_verified(
                workspace_id=request.workspace_id,
                bucket=request.storage_bucket,
                key=normalized_key,
                source_path=safe_norm,
                content_type="audio/wav",
            )

            # 6. Deterministic segmentation when audio exceeds max_segment_duration_sec
            segments: list[AudioSegmentArtifact] = []
            max_seg_ms = max(500, int(eff_max_seg_sec * 1000))
            if norm_dur_ms > max_seg_ms:
                seg_dir = job_dir / "segments"
                seg_dir.mkdir(mode=0o700, exist_ok=True)
                overlap_ms = int(resolved_profile.segment_overlap_sec * 1000)
                step_ms = max(500, max_seg_ms - overlap_ms)
                seg_idx = 0
                start_ms = 0
                while start_ms < norm_dur_ms:
                    end_ms = min(norm_dur_ms, start_ms + max_seg_ms)
                    seg_len_ms = end_ms - start_ms
                    if seg_len_ms <= 0:
                        break
                    seg_file = seg_dir / f"seg_{seg_idx:04d}.wav"
                    await self._run_safe_ffmpeg(
                        [
                            "-y",
                            "-ss",
                            f"{start_ms / 1000.0:.3f}",
                            "-t",
                            f"{seg_len_ms / 1000.0:.3f}",
                            "-i",
                            str(safe_norm),
                            "-max_muxing_queue_size",
                            "1024",
                            "-acodec",
                            "copy",
                            "-f",
                            "wav",
                            str(seg_file),
                        ],
                        timeout_sec=min(30.0, effective_timeout),
                        max_output_bytes=max_pcm_bytes,
                    )
                    safe_seg = assert_safe_local_file(seg_file, job_dir)
                    seg_sig, seg_actual_dur_ms, _, _, _ = analyze_pcm16_wav(safe_seg)
                    seg_key = f"{output_prefix}/segments/seg_{seg_idx:04d}.wav"
                    uploaded_seg = await self._storage.upload_derived_verified(
                        workspace_id=request.workspace_id,
                        bucket=request.storage_bucket,
                        key=seg_key,
                        source_path=safe_seg,
                        content_type="audio/wav",
                    )
                    segments.append(
                        AudioSegmentArtifact(
                            segment_index=seg_idx,
                            start_ms=start_ms,
                            end_ms=start_ms + seg_actual_dur_ms,
                            duration_ms=seg_actual_dur_ms,
                            storage_bucket=uploaded_seg.bucket,
                            storage_key=uploaded_seg.key,
                            sha256_hex=uploaded_seg.sha256_hex,
                            byte_size=uploaded_seg.byte_size,
                            peak_dbfs=seg_sig.peak_dbfs,
                            rms_dbfs=seg_sig.rms_dbfs,
                            clipping_detected=seg_sig.clipping_detected,
                            is_mostly_silent=seg_sig.is_mostly_silent,
                        )
                    )
                    if end_ms >= norm_dur_ms:
                        break
                    start_ms += step_ms
                    seg_idx += 1

            # Verify local hash matches uploaded verified hash
            local_norm_sha, _ = compute_file_sha256(safe_norm)
            if local_norm_sha != uploaded_main.sha256_hex:
                raise PreprocessingPipelineException(
                    PreprocessingError(
                        error_code=PreprocessingErrorCode.ARTIFACT_INTEGRITY_FAILED,
                        message="Normalized artifact SHA-256 verification mismatch.",
                        retryable=True,
                    )
                )

            completed_at = datetime.now(UTC)
            duration_elapsed_ms = round((time.perf_counter() - perf_start) * 1000.0, 3)

            processing_parameters: dict[str, Any] = {
                "profile_id": resolved_profile.profile_id,
                "profile_version": resolved_profile.profile_version,
                "target_format": resolved_profile.target_format,
                "target_codec": resolved_profile.target_codec,
                "target_bit_depth": resolved_profile.target_bit_depth,
                "target_sample_rate_hz": resolved_profile.target_sample_rate_hz,
                "target_channels": resolved_profile.target_channels,
                "trim_silence": False,
                "apply_denoise": False,
                "max_segment_duration_sec": eff_max_seg_sec,
                "segment_overlap_sec": resolved_profile.segment_overlap_sec,
                "protocol_whitelist": "file",
                "ffmpeg_threads": self._settings.ffmpeg_threads,
            }

            return PreprocessingResult(
                job_id=request.job_id,
                workspace_id=request.workspace_id,
                media_asset_id=request.media_asset_id,
                correlation_id=request.correlation_id,
                profile_id=resolved_profile.profile_id,
                profile_version=resolved_profile.profile_version,
                ffmpeg_version=ffmpeg_version,
                original_sha256=downloaded.sha256_hex,
                processed_storage_bucket=uploaded_main.bucket,
                processed_storage_key=uploaded_main.key,
                processed_sha256=uploaded_main.sha256_hex,
                processed_byte_size=uploaded_main.byte_size,
                duration_ms=norm_dur_ms,
                sample_rate_hz=norm_sr,
                channels=norm_ch,
                codec_name=resolved_profile.target_codec,
                bit_depth=norm_bit_depth,
                signal_analysis=signal_metrics,
                segments=segments,
                validation_report=validation_report,
                processing_parameters=processing_parameters,
                warnings=warnings,
                started_at=started_at,
                completed_at=completed_at,
                processing_duration_ms=duration_elapsed_ms,
            )
        finally:
            # Guaranteed isolated temporary artifact cleanup on BOTH success and failure!
            shutil.rmtree(job_dir, ignore_errors=True)
