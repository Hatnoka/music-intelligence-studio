from __future__ import annotations

import hashlib
import math
import shutil
import struct
import wave
from pathlib import Path

import pytest
from pydantic import SecretStr, ValidationError

from app.config import AIServiceSettings
from app.preprocessing.processor import HardenedAudioPreprocessor
from app.preprocessing.profiles import build_default_profile_registry
from app.preprocessing.schemas import (
    PreprocessingError,
    PreprocessingErrorCode,
    PreprocessingPipelineException,
    PreprocessingRequest,
)
from app.preprocessing.storage import (
    DownloadedObjectInfo,
    PreprocessingStoragePort,
    S3SigV4StorageClient,
    UploadedObjectInfo,
    compute_file_sha256,
)
from app.preprocessing.validator import assert_safe_local_file


def _make_wav_bytes(
    *,
    duration_sec: float = 0.5,
    sample_rate: int = 44100,
    channels: int = 1,
    amplitude: int = 14000,
    freq_hz: float = 440.0,
) -> bytes:
    import io

    n_frames = int(sample_rate * duration_sec)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        frames = bytearray()
        for i in range(n_frames):
            val = int(round(math.sin(2.0 * math.pi * freq_hz * i / sample_rate) * amplitude))
            clamped = max(-32768, min(32767, val))
            for _ in range(channels):
                frames.extend(struct.pack("<h", clamped))
        wf.writeframes(bytes(frames))
    return buf.getvalue()


class _LocalDictStorage(PreprocessingStoragePort):
    """Deterministic in-memory object store enforcing workspace prefix & SHA-256 verification."""

    def __init__(self) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}

    def put_raw(self, bucket: str, key: str, data: bytes) -> str:
        self.objects[(bucket, key)] = data
        return hashlib.sha256(data).hexdigest()

    async def download_original_verified(
        self,
        *,
        workspace_id: str,
        bucket: str,
        key: str,
        dest_path: Path,
        max_bytes: int,
    ) -> DownloadedObjectInfo:
        if not key.startswith(f"workspaces/{workspace_id}/original/"):
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.CROSS_WORKSPACE_ACCESS_DENIED,
                    message="Cross-workspace read denied.",
                    retryable=False,
                )
            )
        data = self.objects.get((bucket, key))
        if data is None:
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.OBJECT_STORAGE_UNAVAILABLE,
                    message="Object not found.",
                    retryable=False,
                )
            )
        if len(data) > max_bytes:
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.FILE_TOO_LARGE,
                    message="Exceeds max_bytes.",
                    retryable=False,
                )
            )
        dest_path.write_bytes(data)
        return DownloadedObjectInfo(
            local_path=dest_path,
            byte_size=len(data),
            sha256_hex=hashlib.sha256(data).hexdigest(),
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
        _ = content_type
        if not key.startswith(f"workspaces/{workspace_id}/derived/"):
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.CROSS_WORKSPACE_ACCESS_DENIED,
                    message="Cross-workspace write denied.",
                    retryable=False,
                )
            )
        data = source_path.read_bytes()
        sha, size = compute_file_sha256(source_path)
        self.objects[(bucket, key)] = data
        return UploadedObjectInfo(bucket=bucket, key=key, byte_size=size, sha256_hex=sha)

    async def close(self) -> None:
        return None


async def test_ffmpeg_preprocessing_mono_stereo_segmentation_clipping_silence_and_cleanup(
    tmp_path: Path,
) -> None:
    tmp_root = tmp_path / "prep_work"
    settings = AIServiceSettings(
        app_env="test",
        preprocessing_tmp_dir=tmp_root,
    )
    storage = _LocalDictStorage()
    preprocessor = HardenedAudioPreprocessor(
        settings=settings,
        profile_registry=build_default_profile_registry(),
        storage=storage,
    )

    ws_id = "ws_test_052"
    bucket = "mis-media-private-dev"

    # 1. Valid stereo 44.1kHz -> piano_transcription_v1 (22.05kHz mono) + segmentation
    stereo_bytes = _make_wav_bytes(duration_sec=1.6, sample_rate=44100, channels=2, amplitude=14000)
    orig_key = f"workspaces/{ws_id}/original/asset1/object.bin"
    orig_sha = storage.put_raw(bucket, orig_key, stereo_bytes)

    req_mono = PreprocessingRequest(
        job_id="job-mono-seg",
        workspace_id=ws_id,
        media_asset_id="asset1",
        correlation_id="corr-1",
        request_id="req-1",
        profile_id="piano_transcription_v1",
        profile_version="1.0.0",
        storage_bucket=bucket,
        source_storage_key=orig_key,
        output_storage_prefix=f"workspaces/{ws_id}/derived/asset1/preprocessed/job-mono-seg",
        expected_original_sha256=orig_sha,
        original_filename="sonata.wav",
        declared_mime_type="audio/wav",
        max_segment_duration_sec=0.7,
    )
    res_mono = await preprocessor.preprocess(req_mono)
    assert res_mono.sample_rate_hz == 22050
    assert res_mono.channels == 1
    assert res_mono.codec_name == "pcm_s16le"
    assert res_mono.bit_depth == 16
    assert res_mono.original_sha256 == orig_sha
    assert res_mono.processing_parameters["trim_silence"] is False
    assert res_mono.processing_parameters["apply_denoise"] is False
    assert "ffmpeg" in res_mono.ffmpeg_version.lower()
    assert len(res_mono.segments) >= 2
    # Original object completely immutable
    assert hashlib.sha256(storage.objects[(bucket, orig_key)]).hexdigest() == orig_sha
    # Processed & segment SHA-256s match stored bytes
    norm_stored = storage.objects[(bucket, res_mono.processed_storage_key)]
    assert hashlib.sha256(norm_stored).hexdigest() == res_mono.processed_sha256
    for seg in res_mono.segments:
        seg_stored = storage.objects[(bucket, seg.storage_key)]
        assert hashlib.sha256(seg_stored).hexdigest() == seg.sha256_hex
    # Temp directory cleaned up completely
    assert list(tmp_root.iterdir()) == []

    # 2. Stereo preservation profile (piano_stereo_v1 -> 44.1kHz 2ch)
    req_stereo = req_mono.model_copy(
        update={
            "job_id": "job-stereo",
            "profile_id": "piano_stereo_v1",
            "output_storage_prefix": f"workspaces/{ws_id}/derived/asset1/preprocessed/job-stereo",
            "max_segment_duration_sec": 300.0,
        }
    )
    res_stereo = await preprocessor.preprocess(req_stereo)
    assert res_stereo.channels == 2
    assert res_stereo.sample_rate_hz == 44100
    assert len(res_stereo.segments) == 0

    # 3. Audio clipping detection (full-scale clipped signal)
    clipped_bytes = _make_wav_bytes(
        duration_sec=0.4, sample_rate=22050, channels=1, amplitude=35000
    )
    clip_key = f"workspaces/{ws_id}/original/asset_clip/object.bin"
    clip_sha = storage.put_raw(bucket, clip_key, clipped_bytes)
    res_clip = await preprocessor.preprocess(
        PreprocessingRequest(
            job_id="job-clip",
            workspace_id=ws_id,
            media_asset_id="asset_clip",
            correlation_id="corr-clip",
            request_id="req-clip",
            storage_bucket=bucket,
            source_storage_key=clip_key,
            output_storage_prefix=f"workspaces/{ws_id}/derived/asset_clip/preprocessed/job-clip",
            expected_original_sha256=clip_sha,
            original_filename="clipped.wav",
            declared_mime_type="audio/wav",
        )
    )
    assert res_clip.signal_analysis.clipping_detected is True
    assert res_clip.signal_analysis.clipped_sample_count > 0
    assert "AUDIO_CLIPPING_DETECTED" in res_clip.warnings

    # 4. Audio silence analysis (digital silence preserved, NEVER trimmed)
    silent_bytes = _make_wav_bytes(duration_sec=0.6, sample_rate=22050, channels=1, amplitude=0)
    sil_key = f"workspaces/{ws_id}/original/asset_sil/object.bin"
    sil_sha = storage.put_raw(bucket, sil_key, silent_bytes)
    res_sil = await preprocessor.preprocess(
        PreprocessingRequest(
            job_id="job-sil",
            workspace_id=ws_id,
            media_asset_id="asset_sil",
            correlation_id="corr-sil",
            request_id="req-sil",
            storage_bucket=bucket,
            source_storage_key=sil_key,
            output_storage_prefix=f"workspaces/{ws_id}/derived/asset_sil/preprocessed/job-sil",
            expected_original_sha256=sil_sha,
            original_filename="silence.wav",
            declared_mime_type="audio/wav",
        )
    )
    assert res_sil.signal_analysis.is_mostly_silent is True
    assert res_sil.signal_analysis.silence_ratio >= 0.99
    assert res_sil.duration_ms >= 550  # Musical silence preserved, NOT trimmed!
    assert "AUDIO_MOSTLY_SILENT" in res_sil.warnings


async def test_audio_validation_rejections_security_boundaries_and_storage_outage(
    tmp_path: Path,
) -> None:
    tmp_root = tmp_path / "prep_err"
    settings = AIServiceSettings(app_env="test", preprocessing_tmp_dir=tmp_root)
    storage = _LocalDictStorage()
    preprocessor = HardenedAudioPreprocessor(
        settings=settings,
        profile_registry=build_default_profile_registry(),
        storage=storage,
    )
    ws_id = "ws_sec_052"
    bucket = "mis-media-private-dev"

    # A. Empty file -> EMPTY_AUDIO_FILE
    empty_key = f"workspaces/{ws_id}/original/empty/object.bin"
    empty_sha = storage.put_raw(bucket, empty_key, b"")
    with pytest.raises(PreprocessingPipelineException) as exc_empty:
        await preprocessor.preprocess(
            PreprocessingRequest(
                job_id="j-empty",
                workspace_id=ws_id,
                media_asset_id="empty",
                correlation_id="c1",
                request_id="r1",
                storage_bucket=bucket,
                source_storage_key=empty_key,
                output_storage_prefix=f"workspaces/{ws_id}/derived/empty/out",
                expected_original_sha256=empty_sha,
                original_filename="empty.wav",
                declared_mime_type="audio/wav",
            )
        )
    assert exc_empty.value.error.error_code == PreprocessingErrorCode.EMPTY_AUDIO_FILE
    assert list(tmp_root.iterdir()) == []

    # B. Spoofed MIME (HTML payload claiming audio/wav) -> MIME_SPOOFING_DETECTED
    spoof_key = f"workspaces/{ws_id}/original/spoof/object.bin"
    spoof_sha = storage.put_raw(bucket, spoof_key, b"<html><script>alert(1)</script></html>")
    with pytest.raises(PreprocessingPipelineException) as exc_spoof:
        await preprocessor.preprocess(
            PreprocessingRequest(
                job_id="j-spoof",
                workspace_id=ws_id,
                media_asset_id="spoof",
                correlation_id="c2",
                request_id="r2",
                storage_bucket=bucket,
                source_storage_key=spoof_key,
                output_storage_prefix=f"workspaces/{ws_id}/derived/spoof/out",
                expected_original_sha256=spoof_sha,
                original_filename="fake.wav",
                declared_mime_type="audio/wav",
            )
        )
    assert exc_spoof.value.error.error_code == PreprocessingErrorCode.MIME_SPOOFING_DETECTED

    # C. Corrupted truncated WAV -> CORRUPTED_AUDIO
    valid_wav = _make_wav_bytes(duration_sec=2.0, sample_rate=44100, channels=1)
    truncated_wav = valid_wav[:180]
    corrupt_key = f"workspaces/{ws_id}/original/corrupt/object.bin"
    corrupt_sha = storage.put_raw(bucket, corrupt_key, truncated_wav)
    with pytest.raises(PreprocessingPipelineException) as exc_corrupt:
        await preprocessor.preprocess(
            PreprocessingRequest(
                job_id="j-corrupt",
                workspace_id=ws_id,
                media_asset_id="corrupt",
                correlation_id="c3",
                request_id="r3",
                storage_bucket=bucket,
                source_storage_key=corrupt_key,
                output_storage_prefix=f"workspaces/{ws_id}/derived/corrupt/out",
                expected_original_sha256=corrupt_sha,
                original_filename="broken.wav",
                declared_mime_type="audio/wav",
            )
        )
    assert exc_corrupt.value.error.error_code == PreprocessingErrorCode.CORRUPTED_AUDIO

    # D. Unsupported sample rate (4000 Hz < 8000 Hz) -> UNSUPPORTED_SAMPLE_RATE
    low_sr_wav = _make_wav_bytes(duration_sec=0.4, sample_rate=4000, channels=1)
    lowsr_key = f"workspaces/{ws_id}/original/lowsr/object.bin"
    lowsr_sha = storage.put_raw(bucket, lowsr_key, low_sr_wav)
    with pytest.raises(PreprocessingPipelineException) as exc_sr:
        await preprocessor.preprocess(
            PreprocessingRequest(
                job_id="j-lowsr",
                workspace_id=ws_id,
                media_asset_id="lowsr",
                correlation_id="c4",
                request_id="r4",
                storage_bucket=bucket,
                source_storage_key=lowsr_key,
                output_storage_prefix=f"workspaces/{ws_id}/derived/lowsr/out",
                expected_original_sha256=lowsr_sha,
                original_filename="lowsr.wav",
                declared_mime_type="audio/wav",
            )
        )
    assert exc_sr.value.error.error_code == PreprocessingErrorCode.UNSUPPORTED_SAMPLE_RATE

    # E. Cross-workspace storage key rejected at request validation boundary
    with pytest.raises(ValidationError):
        PreprocessingRequest(
            job_id="j-cross",
            workspace_id="ws_A",
            media_asset_id="asset1",
            correlation_id="c5",
            request_id="r5",
            storage_bucket=bucket,
            source_storage_key="workspaces/ws_B/original/asset1/object.bin",
            output_storage_prefix="workspaces/ws_A/derived/asset1/out",
            expected_original_sha256="a" * 64,
        )

    # F. Path traversal escape blocked by assert_safe_local_file
    outside = tmp_path / "escape.wav"
    outside.write_bytes(b"RIFF")
    inside_root = tmp_path / "jail"
    inside_root.mkdir()
    with pytest.raises(PreprocessingPipelineException) as exc_path:
        assert_safe_local_file(outside, inside_root)
    assert exc_path.value.error.error_code == PreprocessingErrorCode.PATH_SECURITY_VIOLATION

    # G. Production config requires S3 credentials (fail-closed)
    with pytest.raises(ValidationError):
        AIServiceSettings(
            app_env="production",
            internal_auth_secret=SecretStr("x" * 36),
            redis_url=SecretStr("redis://:pass@127.0.0.1:6379/0"),
            enable_mock_provider=False,
            s3_access_key_id=None,
            s3_secret_access_key=None,
        )

    # H. Unreachable object storage returns retryable OBJECT_STORAGE_UNAVAILABLE
    dead_s3 = S3SigV4StorageClient(
        endpoint="http://127.0.0.1:19995",
        region="us-east-1",
        access_key_id="test",
        secret_access_key="test",
        timeout_sec=1.0,
    )
    try:
        dest = tmp_path / "dl.bin"
        with pytest.raises(PreprocessingPipelineException) as exc_s3:
            await dead_s3.download_original_verified(
                workspace_id=ws_id,
                bucket=bucket,
                key=empty_key,
                dest_path=dest,
                max_bytes=1024,
            )
        assert exc_s3.value.error.error_code == PreprocessingErrorCode.OBJECT_STORAGE_UNAVAILABLE
        assert exc_s3.value.error.retryable is True
    finally:
        await dead_s3.close()
        shutil.rmtree(tmp_root, ignore_errors=True)
