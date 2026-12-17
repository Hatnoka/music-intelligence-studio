from __future__ import annotations

import asyncio
import json
import math
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Any, NoReturn

from app.preprocessing.schemas import (
    AudioValidationReport,
    PreprocessingError,
    PreprocessingErrorCode,
    PreprocessingPipelineException,
    PreprocessingProfile,
)

# Canonical container format + allowed codec rules (aligned with Phase 04.3 AudioVerifier)
_ALLOWED_CONTAINER_CODECS: tuple[tuple[tuple[str, ...], tuple[str, ...], str, str], ...] = (
    (("wav",), ("pcm_",), "audio/wav", "wav"),
    (("mp3",), ("mp3",), "audio/mpeg", "mp3"),
    (("flac",), ("flac",), "audio/flac", "flac"),
    (("mov", "mp4", "m4a", "3gp", "3g2", "mj2"), ("aac", "alac"), "audio/mp4", "m4a"),
    (("aac",), ("aac",), "audio/aac", "aac"),
    (("ogg",), ("vorbis", "opus", "flac"), "audio/ogg", "ogg"),
)

_FORMAT_TO_LEGIT_MIMES: dict[str, frozenset[str]] = {
    "wav": frozenset({"audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave"}),
    "mp3": frozenset({"audio/mpeg", "audio/mp3", "audio/x-mpeg"}),
    "flac": frozenset({"audio/flac", "audio/x-flac"}),
    "m4a": frozenset({"audio/mp4", "audio/x-m4a", "audio/m4a", "audio/aac"}),
    "aac": frozenset({"audio/aac", "audio/x-aac", "audio/aacp", "audio/mp4"}),
    "ogg": frozenset({"audio/ogg", "application/ogg", "audio/vorbis", "audio/opus"}),
}

_MAGIC_COMPATIBLE_FORMATS: dict[str, frozenset[str]] = {
    "wav": frozenset({"wav"}),
    "flac": frozenset({"flac"}),
    "ogg": frozenset({"ogg"}),
    "mp3": frozenset({"mp3"}),
    "mp3-or-aac": frozenset({"mp3", "aac"}),
    "m4a": frozenset({"m4a"}),
}


def assert_safe_local_file(file_path: Path, allowed_root: Path) -> Path:
    """Verifies file is a regular non-symlink file strictly inside allowed_root."""
    if file_path.is_symlink():
        raise PreprocessingPipelineException(
            PreprocessingError(
                error_code=PreprocessingErrorCode.PATH_SECURITY_VIOLATION,
                message="Symlink input files are strictly forbidden.",
                retryable=False,
            )
        )
    resolved_root = allowed_root.resolve()
    resolved_file = file_path.resolve()
    try:
        resolved_file.relative_to(resolved_root)
    except ValueError as exc:
        raise PreprocessingPipelineException(
            PreprocessingError(
                error_code=PreprocessingErrorCode.PATH_SECURITY_VIOLATION,
                message="Resolved file path escapes isolated preprocessing directory.",
                retryable=False,
            )
        ) from exc

    if not resolved_file.is_file():
        raise PreprocessingPipelineException(
            PreprocessingError(
                error_code=PreprocessingErrorCode.PATH_SECURITY_VIOLATION,
                message="Target audio input is not a regular file.",
                retryable=False,
            )
        )
    return resolved_file


def detect_magic_signature(header: bytes) -> str | None:
    if len(header) < 12:
        return None
    if header[0:4] == b"RIFF" and header[8:12] == b"WAVE":
        return "wav"
    if header[0:4] == b"fLaC":
        return "flac"
    if header[0:4] == b"OggS":
        return "ogg"
    if header[0:3] == b"ID3":
        return "mp3"
    if header[0] == 0xFF and (header[1] & 0xE0) == 0xE0:
        return "mp3-or-aac"
    if header[4:8] == b"ftyp":
        return "m4a"
    return None


def extract_file_extension(filename: str | None) -> str | None:
    if not filename:
        return None
    base = Path(filename).name
    if "." not in base:
        return None
    ext = base.rsplit(".", 1)[-1].strip().lower()
    return ext or None


def normalize_mime_type(mime: str | None) -> str | None:
    if not mime:
        return None
    return mime.split(";", 1)[0].strip().lower() or None


@dataclass(frozen=True)
class FfprobeMetadata:
    detected_mime_type: str
    container_format: str
    codec_name: str
    duration_ms: int
    sample_rate_hz: int
    channels: int
    bit_rate_bps: int | None
    bit_depth: int | None
    audio_stream_count: int


async def run_safe_ffprobe(
    file_path: Path,
    *,
    allowed_root: Path,
    timeout_sec: float = 15.0,
) -> dict[str, Any]:
    """Runs ffprobe with no shell interpolation and protocol_whitelist=file."""
    safe_path = assert_safe_local_file(file_path, allowed_root)
    proc = await asyncio.create_subprocess_exec(
        "ffprobe",
        "-v",
        "quiet",
        "-protocol_whitelist",
        "file",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(safe_path),
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout_b, _stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout_sec)
    except TimeoutError as exc:
        proc.kill()
        await proc.wait()
        raise PreprocessingPipelineException(
            PreprocessingError(
                error_code=PreprocessingErrorCode.PREPROCESSING_TIMEOUT,
                message=f"ffprobe exceeded timeout of {timeout_sec}s.",
                retryable=True,
            )
        ) from exc

    if proc.returncode != 0 or not stdout_b:
        raise PreprocessingPipelineException(
            PreprocessingError(
                error_code=PreprocessingErrorCode.CORRUPTED_AUDIO,
                message="ffprobe could not parse valid audio container metadata.",
                retryable=False,
            )
        )

    if len(stdout_b) > 2 * 1024 * 1024:
        raise PreprocessingPipelineException(
            PreprocessingError(
                error_code=PreprocessingErrorCode.INVALID_CONTAINER_METADATA,
                message="ffprobe metadata output exceeded safety size bound.",
                retryable=False,
            )
        )

    try:
        parsed: Any = json.loads(stdout_b.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise PreprocessingPipelineException(
            PreprocessingError(
                error_code=PreprocessingErrorCode.INVALID_CONTAINER_METADATA,
                message="ffprobe emitted invalid JSON container metadata.",
                retryable=False,
            )
        ) from exc

    if not isinstance(parsed, dict):
        raise PreprocessingPipelineException(
            PreprocessingError(
                error_code=PreprocessingErrorCode.INVALID_CONTAINER_METADATA,
                message="Unexpected ffprobe metadata structure.",
                retryable=False,
            )
        )
    return parsed


def _match_container_codec(format_name: str, codec_name: str) -> tuple[str, str] | None:
    fmt_tokens = {tok.strip().lower() for tok in format_name.split(",") if tok.strip()}
    codec_lower = codec_name.strip().lower()
    for allowed_fmts, allowed_codecs, mime_type, canonical in _ALLOWED_CONTAINER_CODECS:
        fmt_ok = any(f in fmt_tokens for f in allowed_fmts)
        codec_ok = any(
            codec_lower.startswith(c) if c.endswith("_") else codec_lower == c
            for c in allowed_codecs
        )
        if fmt_ok and codec_ok:
            return mime_type, canonical
    return None


async def validate_audio_file(
    *,
    file_path: Path,
    allowed_root: Path,
    file_size_bytes: int,
    actual_sha256: str,
    expected_sha256: str,
    profile: PreprocessingProfile,
    original_filename: str | None = None,
    declared_mime_type: str | None = None,
    max_file_size_bytes: int | None = None,
    max_duration_sec: float | None = None,
    ffprobe_timeout_sec: float = 15.0,
) -> tuple[AudioValidationReport, FfprobeMetadata]:
    """Runs complete defense-in-depth audio validation without trusting frontend MIME/extension."""
    safe_path = assert_safe_local_file(file_path, allowed_root)
    ext = extract_file_extension(original_filename)
    norm_mime = normalize_mime_type(declared_mime_type)
    eff_max_bytes = min(
        max_file_size_bytes or profile.max_file_size_bytes,
        profile.max_file_size_bytes,
    )
    eff_max_dur_sec = min(max_duration_sec or profile.max_duration_sec, profile.max_duration_sec)
    checks_passed: list[str] = []

    def _reject(
        code: PreprocessingErrorCode,
        reason: str,
        *,
        magic: str | None = None,
        detected_mime: str | None = None,
        container: str | None = None,
        codec: str | None = None,
        duration_ms: int | None = None,
        sample_rate_hz: int | None = None,
        channels: int | None = None,
        bit_rate_bps: int | None = None,
        bit_depth: int | None = None,
        stream_count: int = 0,
        sha_ok: bool = False,
    ) -> NoReturn:
        report = AudioValidationReport(
            valid=False,
            original_filename=original_filename,
            file_extension=ext,
            declared_mime_type=norm_mime,
            detected_magic_signature=magic,
            detected_mime_type=detected_mime,
            container_format=container,
            codec_name=codec,
            file_size_bytes=file_size_bytes,
            duration_ms=duration_ms,
            sample_rate_hz=sample_rate_hz,
            channels=channels,
            bit_rate_bps=bit_rate_bps,
            bit_depth=bit_depth,
            audio_stream_count=stream_count,
            original_sha256_verified=sha_ok,
            checks_passed=checks_passed,
            rejection_code=code,
            rejection_reason=reason,
        )
        raise PreprocessingPipelineException(
            PreprocessingError(
                error_code=code,
                message=reason,
                retryable=False,
                validation_report=report,
            )
        )

    # 1. File size checks (empty & oversized)
    if file_size_bytes <= 0:
        _reject(PreprocessingErrorCode.EMPTY_AUDIO_FILE, "Audio file is empty (0 bytes).")
    if file_size_bytes > eff_max_bytes:
        _reject(
            PreprocessingErrorCode.FILE_TOO_LARGE,
            f"Audio file size ({file_size_bytes} bytes) exceeds limit ({eff_max_bytes} bytes).",
        )
    checks_passed.append("file_size")

    # 2. Original SHA-256 verification (never trusts ETag)
    if actual_sha256.lower() != expected_sha256.lower():
        _reject(
            PreprocessingErrorCode.ORIGINAL_SHA256_MISMATCH,
            "Downloaded original audio SHA-256 does not match authoritative database checksum.",
            sha_ok=False,
        )
    checks_passed.append("original_sha256")

    # 3. Extension allowlist check (if filename provided)
    if ext is not None and ext not in profile.allowed_extensions:
        _reject(
            PreprocessingErrorCode.UNSUPPORTED_EXTENSION,
            (
                f"File extension '.{ext}' is not in allowed extensions "
                f"{list(profile.allowed_extensions)}."
            ),
            sha_ok=True,
        )
    checks_passed.append("file_extension")

    # 4. Magic bytes / binary signature inspection
    with safe_path.open("rb") as fh:
        header = fh.read(32)
    magic = detect_magic_signature(header)
    if magic is None:
        if norm_mime and norm_mime.startswith("audio/"):
            _reject(
                PreprocessingErrorCode.MIME_SPOOFING_DETECTED,
                (
                    f"Declared MIME type '{norm_mime}' does not match binary file signature "
                    "(non-audio or spoofed content)."
                ),
                magic=None,
                sha_ok=True,
            )
        _reject(
            PreprocessingErrorCode.UNRECOGNIZED_MAGIC_SIGNATURE,
            "Unrecognized binary audio file signature.",
            magic=None,
            sha_ok=True,
        )
    checks_passed.append("magic_signature")

    # 5. Safe ffprobe container/stream metadata extraction
    try:
        probed = await run_safe_ffprobe(
            safe_path, allowed_root=allowed_root, timeout_sec=ffprobe_timeout_sec
        )
    except PreprocessingPipelineException as exc:
        if exc.error.retryable:
            raise
        _reject(
            exc.error.error_code,
            exc.error.message,
            magic=magic,
            sha_ok=True,
        )

    streams_raw = probed.get("streams")
    streams = streams_raw if isinstance(streams_raw, list) else []
    audio_streams = [s for s in streams if isinstance(s, dict) and s.get("codec_type") == "audio"]
    if not audio_streams:
        _reject(
            PreprocessingErrorCode.INVALID_CONTAINER_METADATA,
            "Media container does not contain any valid audio stream.",
            magic=magic,
            stream_count=0,
            sha_ok=True,
        )

    primary = audio_streams[0]
    raw_fmt = probed.get("format")
    fmt_dict: dict[str, Any] = raw_fmt if isinstance(raw_fmt, dict) else {}
    raw_format_name = str(fmt_dict.get("format_name") or "")
    raw_codec_name = str(primary.get("codec_name") or "")

    matched = _match_container_codec(raw_format_name, raw_codec_name)
    if matched is None:
        _reject(
            PreprocessingErrorCode.UNSUPPORTED_AUDIO_FORMAT,
            f"Unsupported audio container/codec: {raw_format_name}/{raw_codec_name}.",
            magic=magic,
            container=raw_format_name or None,
            codec=raw_codec_name or None,
            stream_count=len(audio_streams),
            sha_ok=True,
        )
    detected_mime, canonical_format = matched

    if canonical_format not in profile.allowed_formats:
        _reject(
            PreprocessingErrorCode.UNSUPPORTED_AUDIO_FORMAT,
            (
                f"Audio format '{canonical_format}' is not permitted by profile "
                f"'{profile.profile_id}'."
            ),
            magic=magic,
            detected_mime=detected_mime,
            container=canonical_format,
            codec=raw_codec_name,
            stream_count=len(audio_streams),
            sha_ok=True,
        )
    checks_passed.append("container_and_codec")

    # 6. Cross-check magic signature & declared MIME against actual detected container
    compat_formats = _MAGIC_COMPATIBLE_FORMATS.get(magic, frozenset())
    if canonical_format not in compat_formats:
        _reject(
            PreprocessingErrorCode.MIME_SPOOFING_DETECTED,
            (
                f"Binary signature '{magic}' conflicts with detected container "
                f"'{canonical_format}'."
            ),
            magic=magic,
            detected_mime=detected_mime,
            container=canonical_format,
            codec=raw_codec_name,
            stream_count=len(audio_streams),
            sha_ok=True,
        )

    if norm_mime is not None:
        legit_mimes = _FORMAT_TO_LEGIT_MIMES.get(canonical_format, frozenset())
        if norm_mime not in legit_mimes:
            _reject(
                PreprocessingErrorCode.MIME_SPOOFING_DETECTED,
                (
                    f"Declared MIME type '{norm_mime}' conflicts with actual detected audio "
                    f"format '{canonical_format}' ({detected_mime})."
                ),
                magic=magic,
                detected_mime=detected_mime,
                container=canonical_format,
                codec=raw_codec_name,
                stream_count=len(audio_streams),
                sha_ok=True,
            )
    checks_passed.append("mime_consistency")

    # 7. Duration validation
    raw_duration = primary.get("duration") or fmt_dict.get("duration")
    try:
        duration_sec = float(raw_duration) if raw_duration is not None else 0.0
    except (TypeError, ValueError):
        duration_sec = 0.0

    if not math.isfinite(duration_sec) or duration_sec <= 0.0:
        _reject(
            PreprocessingErrorCode.INVALID_DURATION,
            "Audio file has missing, non-finite, or non-positive duration metadata.",
            magic=magic,
            detected_mime=detected_mime,
            container=canonical_format,
            codec=raw_codec_name,
            stream_count=len(audio_streams),
            sha_ok=True,
        )

    duration_ms = max(1, round(duration_sec * 1000.0))
    if duration_sec > eff_max_dur_sec:
        _reject(
            PreprocessingErrorCode.DURATION_EXCEEDS_LIMIT,
            (
                f"Audio duration ({duration_sec:.2f}s) exceeds maximum allowed limit "
                f"({eff_max_dur_sec:.2f}s)."
            ),
            magic=magic,
            detected_mime=detected_mime,
            container=canonical_format,
            codec=raw_codec_name,
            duration_ms=duration_ms,
            stream_count=len(audio_streams),
            sha_ok=True,
        )
    checks_passed.append("duration")

    # 8. Sample rate & channel validation
    try:
        sample_rate_hz = int(primary.get("sample_rate") or 0)
    except (TypeError, ValueError):
        sample_rate_hz = 0
    try:
        channels = int(primary.get("channels") or 0)
    except (TypeError, ValueError):
        channels = 0

    if not (profile.min_sample_rate_hz <= sample_rate_hz <= profile.max_sample_rate_hz):
        _reject(
            PreprocessingErrorCode.UNSUPPORTED_SAMPLE_RATE,
            (
                f"Sample rate {sample_rate_hz} Hz is outside supported range "
                f"[{profile.min_sample_rate_hz}, {profile.max_sample_rate_hz}] Hz."
            ),
            magic=magic,
            detected_mime=detected_mime,
            container=canonical_format,
            codec=raw_codec_name,
            duration_ms=duration_ms,
            sample_rate_hz=sample_rate_hz,
            channels=channels,
            stream_count=len(audio_streams),
            sha_ok=True,
        )
    checks_passed.append("sample_rate")

    if not (profile.min_channels <= channels <= profile.max_channels):
        _reject(
            PreprocessingErrorCode.UNSUPPORTED_CHANNELS,
            (
                f"Channel count {channels} is outside supported range "
                f"[{profile.min_channels}, {profile.max_channels}]."
            ),
            magic=magic,
            detected_mime=detected_mime,
            container=canonical_format,
            codec=raw_codec_name,
            duration_ms=duration_ms,
            sample_rate_hz=sample_rate_hz,
            channels=channels,
            stream_count=len(audio_streams),
            sha_ok=True,
        )
    checks_passed.append("channels")

    raw_bit_rate = primary.get("bit_rate") or fmt_dict.get("bit_rate")
    bit_rate_bps: int | None = None
    if raw_bit_rate is not None:
        try:
            parsed_br = int(raw_bit_rate)
            if parsed_br > 0:
                bit_rate_bps = parsed_br
        except (TypeError, ValueError):
            bit_rate_bps = None

    raw_bit_depth = primary.get("bits_per_sample") or primary.get("bits_per_raw_sample")
    bit_depth: int | None = None
    if raw_bit_depth is not None:
        try:
            parsed_bd = int(raw_bit_depth)
            if parsed_bd > 0:
                bit_depth = parsed_bd
        except (TypeError, ValueError):
            bit_depth = None

    # 9. WAV RIFF header & container payload integrity check (catches truncated/corrupted WAVs
    #    even when ffprobe silently falls back to EOF length)
    if canonical_format == "wav":
        with safe_path.open("rb") as fh:
            wav_head = fh.read(min(file_size_bytes, 4096))
        if len(wav_head) >= 12:
            declared_riff_size = struct.unpack("<I", wav_head[4:8])[0]
            declared_total_bytes = declared_riff_size + 8
            if declared_riff_size > 0 and file_size_bytes + 64 < declared_total_bytes:
                _reject(
                    PreprocessingErrorCode.CORRUPTED_AUDIO,
                    (
                        f"WAV RIFF header declares {declared_total_bytes} bytes, "
                        f"but actual file is truncated ({file_size_bytes} bytes)."
                    ),
                    magic=magic,
                    detected_mime=detected_mime,
                    container=canonical_format,
                    codec=raw_codec_name,
                    duration_ms=duration_ms,
                    sample_rate_hz=sample_rate_hz,
                    channels=channels,
                    bit_rate_bps=bit_rate_bps,
                    bit_depth=bit_depth,
                    stream_count=len(audio_streams),
                    sha_ok=True,
                )
        if bit_depth and bit_depth > 0:
            expected_pcm_bytes = int(duration_sec * sample_rate_hz * channels * (bit_depth / 8.0))
            if expected_pcm_bytes > 0 and file_size_bytes < int(expected_pcm_bytes * 0.5):
                _reject(
                    PreprocessingErrorCode.CORRUPTED_AUDIO,
                    (
                        f"WAV container metadata declares {duration_sec:.2f}s PCM payload "
                        f"(~{expected_pcm_bytes} bytes), but actual file is truncated "
                        f"({file_size_bytes} bytes)."
                    ),
                    magic=magic,
                    detected_mime=detected_mime,
                    container=canonical_format,
                    codec=raw_codec_name,
                    duration_ms=duration_ms,
                    sample_rate_hz=sample_rate_hz,
                    channels=channels,
                    bit_rate_bps=bit_rate_bps,
                    bit_depth=bit_depth,
                    stream_count=len(audio_streams),
                    sha_ok=True,
                )
    checks_passed.append("container_sanity")

    meta = FfprobeMetadata(
        detected_mime_type=detected_mime,
        container_format=canonical_format,
        codec_name=raw_codec_name,
        duration_ms=duration_ms,
        sample_rate_hz=sample_rate_hz,
        channels=channels,
        bit_rate_bps=bit_rate_bps,
        bit_depth=bit_depth,
        audio_stream_count=len(audio_streams),
    )
    report = AudioValidationReport(
        valid=True,
        original_filename=original_filename,
        file_extension=ext,
        declared_mime_type=norm_mime,
        detected_magic_signature=magic,
        detected_mime_type=detected_mime,
        container_format=canonical_format,
        codec_name=raw_codec_name,
        file_size_bytes=file_size_bytes,
        duration_ms=duration_ms,
        sample_rate_hz=sample_rate_hz,
        channels=channels,
        bit_rate_bps=bit_rate_bps,
        bit_depth=bit_depth,
        audio_stream_count=len(audio_streams),
        original_sha256_verified=True,
        checks_passed=checks_passed,
    )
    return report, meta
