from __future__ import annotations

import hashlib
import hmac
from pathlib import Path

from app.providers.base import TranscriptionProviderException
from app.schemas.contracts import TranscriptionError, TranscriptionErrorCode

_HASH_CHUNK_BYTES = 1024 * 1024  # 1 MiB streaming chunks


def resolve_safe_artifact_path(artifacts_root: Path, relative_location: str) -> Path:
    """Resolves a configured model artifact path strictly inside `artifacts_root`.

    Prevents path traversal (`..`), absolute paths, null bytes, and symlink escapes
    so untrusted files outside the controlled artifact directory can never be loaded.
    """
    if (
        not relative_location
        or "\x00" in relative_location
        or relative_location.startswith("/")
        or relative_location.startswith("\\")
        or "://" in relative_location
    ):
        raise TranscriptionProviderException(
            TranscriptionError(
                error_code=TranscriptionErrorCode.MODEL_INIT_FAILED,
                message=(
                    "Invalid model artifact location: must be a relative path under artifacts_root."
                ),
                retryable=False,
            )
        )

    root_resolved = artifacts_root.resolve()
    candidate = (root_resolved / relative_location).resolve()

    try:
        candidate.relative_to(root_resolved)
    except ValueError as exc:
        raise TranscriptionProviderException(
            TranscriptionError(
                error_code=TranscriptionErrorCode.MODEL_INIT_FAILED,
                message="Model artifact path escapes configured model_artifacts_dir.",
                retryable=False,
            )
        ) from exc

    if not candidate.is_file():
        raise TranscriptionProviderException(
            TranscriptionError(
                error_code=TranscriptionErrorCode.MODEL_INIT_FAILED,
                message="Configured model artifact file was not found.",
                retryable=False,
            )
        )
    return candidate


def compute_file_sha256(file_path: Path) -> str:
    """Computes SHA-256 of a local file using bounded 1 MiB streaming reads."""
    digest = hashlib.sha256()
    with file_path.open("rb") as fh:
        while True:
            chunk = fh.read(_HASH_CHUNK_BYTES)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def verify_artifact_sha256(
    artifacts_root: Path,
    relative_location: str,
    expected_sha256: str,
    *,
    provider_id: str | None = None,
    model_id: str | None = None,
    model_version: str | None = None,
) -> Path:
    """Resolves and cryptographically verifies a model artifact's SHA-256 before loading."""
    path = resolve_safe_artifact_path(artifacts_root, relative_location)
    actual_sha256 = compute_file_sha256(path)
    if not hmac.compare_digest(actual_sha256.lower(), expected_sha256.lower()):
        raise TranscriptionProviderException(
            TranscriptionError(
                error_code=TranscriptionErrorCode.ARTIFACT_CHECKSUM_MISMATCH,
                message=(
                    "Model artifact SHA-256 verification failed; "
                    "refusing to load untrusted weights."
                ),
                retryable=False,
                provider_id=provider_id,
                model_id=model_id,
                model_version=model_version,
            )
        )
    return path
