from __future__ import annotations

import hashlib
import hmac
from abc import ABC, abstractmethod
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import quote, urlparse

import httpx

from app.preprocessing.schemas import (
    PreprocessingError,
    PreprocessingErrorCode,
    PreprocessingPipelineException,
)


@dataclass(frozen=True)
class DownloadedObjectInfo:
    local_path: Path
    byte_size: int
    sha256_hex: str


@dataclass(frozen=True)
class UploadedObjectInfo:
    bucket: str
    key: str
    byte_size: int
    sha256_hex: str


def _validate_workspace_storage_key(
    workspace_id: str, key: str, *, category: str | tuple[str, ...]
) -> None:
    categories = (category,) if isinstance(category, str) else category
    allowed_prefixes = tuple(f"workspaces/{workspace_id}/{cat}/" for cat in categories)
    lower = key.lower()
    if (
        ".." in key
        or "\\" in key
        or "://" in lower
        or "\x00" in key
        or not any(key.startswith(pref) for pref in allowed_prefixes)
    ):
        raise PreprocessingPipelineException(
            PreprocessingError(
                error_code=PreprocessingErrorCode.CROSS_WORKSPACE_ACCESS_DENIED,
                message=(
                    f"Storage key access denied: key must stay strictly under "
                    f"{list(allowed_prefixes)}."
                ),
                retryable=False,
            )
        )


def compute_file_sha256(file_path: Path, chunk_size: int = 65536) -> tuple[str, int]:
    """Computes streaming SHA-256 checksum and byte size with bounded memory."""
    digest = hashlib.sha256()
    total = 0
    with file_path.open("rb") as fh:
        while True:
            chunk = fh.read(chunk_size)
            if not chunk:
                break
            digest.update(chunk)
            total += len(chunk)
    return digest.hexdigest(), total


class PreprocessingStoragePort(ABC):
    """Abstract private S3-compatible object storage port for audio preprocessing."""

    @abstractmethod
    async def download_original_verified(
        self,
        *,
        workspace_id: str,
        bucket: str,
        key: str,
        dest_path: Path,
        max_bytes: int,
    ) -> DownloadedObjectInfo:
        """Streams original object from private storage to dest_path, enforcing max_bytes."""

    @abstractmethod
    async def upload_derived_verified(
        self,
        *,
        workspace_id: str,
        bucket: str,
        key: str,
        source_path: Path,
        content_type: str = "audio/wav",
    ) -> UploadedObjectInfo:
        """Uploads derived artifact with explicit SHA-256 verification (never trusts ETag)."""

    @abstractmethod
    async def close(self) -> None:
        """Releases underlying network connections."""


def _sigv4_sign(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _sigv4_signing_key(secret_key: str, date_stamp: str, region: str, service: str) -> bytes:
    k_date = _sigv4_sign(("AWS4" + secret_key).encode("utf-8"), date_stamp)
    k_region = _sigv4_sign(k_date, region)
    k_service = _sigv4_sign(k_region, service)
    return _sigv4_sign(k_service, "aws4_request")


class S3SigV4StorageClient(PreprocessingStoragePort):
    """Minimal, zero-extra-dependency AWS Signature V4 S3-compatible private storage client.

    Compatible with RustFS, MinIO, AWS S3, and Cloudflare R2.
    - Enforces strict workspace prefix isolation on reads (original/) and writes (derived/).
    - Never trusts ETag as SHA-256; computes real streaming SHA-256 on both download & upload.
    - Verifies uploaded artifacts with HEAD byte-size & content SHA-256 headers.
    """

    def __init__(
        self,
        *,
        endpoint: str,
        region: str,
        access_key_id: str,
        secret_access_key: str,
        force_path_style: bool = True,
        timeout_sec: float = 30.0,
    ) -> None:
        self._endpoint = endpoint.rstrip("/")
        self._region = region
        self._access_key_id = access_key_id
        self._secret_access_key = secret_access_key
        self._force_path_style = force_path_style
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(connect=5.0, read=timeout_sec, write=timeout_sec, pool=5.0),
            follow_redirects=False,
        )

    def _build_url_and_canonical_uri(self, bucket: str, key: str) -> tuple[str, str, str]:
        parsed = urlparse(self._endpoint)
        host = parsed.netloc
        encoded_key = quote(key, safe="/-_.~")
        if self._force_path_style:
            canonical_uri = f"/{quote(bucket, safe='-_.~')}/{encoded_key}"
            url = f"{self._endpoint}{canonical_uri}"
            return url, host, canonical_uri

        vh_host = f"{bucket}.{host}"
        canonical_uri = f"/{encoded_key}"
        url = f"{parsed.scheme}://{vh_host}{canonical_uri}"
        return url, vh_host, canonical_uri

    def _sign_headers(
        self,
        *,
        method: str,
        host: str,
        canonical_uri: str,
        payload_sha256: str,
        extra_headers: dict[str, str] | None = None,
    ) -> dict[str, str]:
        now = datetime.now(UTC)
        amz_date = now.strftime("%Y%m%dT%H%M%SZ")
        date_stamp = now.strftime("%Y%m%d")

        headers: dict[str, str] = {
            "host": host,
            "x-amz-content-sha256": payload_sha256,
            "x-amz-date": amz_date,
        }
        if extra_headers:
            for k, v in extra_headers.items():
                headers[k.lower()] = v.strip()

        sorted_keys = sorted(headers.keys())
        canonical_headers = "".join(f"{k}:{headers[k]}\n" for k in sorted_keys)
        signed_headers = ";".join(sorted_keys)

        canonical_request = "\n".join(
            [
                method.upper(),
                canonical_uri,
                "",
                canonical_headers,
                signed_headers,
                payload_sha256,
            ]
        )
        credential_scope = f"{date_stamp}/{self._region}/s3/aws4_request"
        string_to_sign = "\n".join(
            [
                "AWS4-HMAC-SHA256",
                amz_date,
                credential_scope,
                hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
            ]
        )
        signing_key = _sigv4_signing_key(self._secret_access_key, date_stamp, self._region, "s3")
        signature = hmac.new(
            signing_key, string_to_sign.encode("utf-8"), hashlib.sha256
        ).hexdigest()

        out_headers = {k: v for k, v in headers.items() if k != "host"}
        out_headers["authorization"] = (
            f"AWS4-HMAC-SHA256 Credential={self._access_key_id}/{credential_scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        )
        return out_headers

    async def download_audio_verified(
        self,
        *,
        workspace_id: str,
        bucket: str,
        key: str,
        dest_path: Path,
        max_bytes: int,
    ) -> DownloadedObjectInfo:
        """Read-only verified download restricted strictly to workspace original/ or derived/."""
        return await self._download_verified_with_categories(
            workspace_id=workspace_id,
            bucket=bucket,
            key=key,
            dest_path=dest_path,
            max_bytes=max_bytes,
            categories=("original", "derived"),
        )

    async def download_original_verified(
        self,
        *,
        workspace_id: str,
        bucket: str,
        key: str,
        dest_path: Path,
        max_bytes: int,
    ) -> DownloadedObjectInfo:
        return await self._download_verified_with_categories(
            workspace_id=workspace_id,
            bucket=bucket,
            key=key,
            dest_path=dest_path,
            max_bytes=max_bytes,
            categories=("original",),
        )

    async def _download_verified_with_categories(
        self,
        *,
        workspace_id: str,
        bucket: str,
        key: str,
        dest_path: Path,
        max_bytes: int,
        categories: tuple[str, ...],
    ) -> DownloadedObjectInfo:
        _validate_workspace_storage_key(workspace_id, key, category=categories)
        url, host, canonical_uri = self._build_url_and_canonical_uri(bucket, key)
        empty_sha = hashlib.sha256(b"").hexdigest()
        headers = self._sign_headers(
            method="GET",
            host=host,
            canonical_uri=canonical_uri,
            payload_sha256=empty_sha,
        )

        digest = hashlib.sha256()
        total_bytes = 0
        try:
            async with self._client.stream("GET", url, headers=headers) as resp:
                if resp.status_code == 404:
                    raise PreprocessingPipelineException(
                        PreprocessingError(
                            error_code=PreprocessingErrorCode.OBJECT_STORAGE_UNAVAILABLE,
                            message="Source audio object not found in private storage.",
                            retryable=False,
                        )
                    )
                if resp.status_code >= 500 or resp.status_code == 429:
                    raise PreprocessingPipelineException(
                        PreprocessingError(
                            error_code=PreprocessingErrorCode.OBJECT_STORAGE_UNAVAILABLE,
                            message=f"Object storage returned transient HTTP {resp.status_code}.",
                            retryable=True,
                        )
                    )
                if resp.status_code >= 400:
                    raise PreprocessingPipelineException(
                        PreprocessingError(
                            error_code=PreprocessingErrorCode.OBJECT_STORAGE_UNAVAILABLE,
                            message=f"Object storage denied GET with HTTP {resp.status_code}.",
                            retryable=False,
                        )
                    )

                with dest_path.open("wb") as fh:
                    async for chunk in resp.aiter_bytes(chunk_size=65536):
                        total_bytes += len(chunk)
                        if total_bytes > max_bytes:
                            raise PreprocessingPipelineException(
                                PreprocessingError(
                                    error_code=PreprocessingErrorCode.FILE_TOO_LARGE,
                                    message=(
                                        f"Source audio exceeds maximum allowed size of "
                                        f"{max_bytes} bytes."
                                    ),
                                    retryable=False,
                                )
                            )
                        digest.update(chunk)
                        fh.write(chunk)
        except PreprocessingPipelineException:
            if dest_path.exists():
                dest_path.unlink(missing_ok=True)
            raise
        except httpx.HTTPError as exc:
            if dest_path.exists():
                dest_path.unlink(missing_ok=True)
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.OBJECT_STORAGE_UNAVAILABLE,
                    message=(
                        f"Private object storage unreachable during download: {type(exc).__name__}"
                    ),
                    retryable=True,
                )
            ) from exc

        return DownloadedObjectInfo(
            local_path=dest_path,
            byte_size=total_bytes,
            sha256_hex=digest.hexdigest(),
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
        _validate_workspace_storage_key(workspace_id, key, category="derived")
        sha256_hex, byte_size = compute_file_sha256(source_path)
        if byte_size <= 0:
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.ARTIFACT_INTEGRITY_FAILED,
                    message="Refusing to upload empty processed audio artifact.",
                    retryable=False,
                )
            )

        url, host, canonical_uri = self._build_url_and_canonical_uri(bucket, key)
        put_headers = self._sign_headers(
            method="PUT",
            host=host,
            canonical_uri=canonical_uri,
            payload_sha256=sha256_hex,
            extra_headers={
                "content-type": content_type,
                "content-length": str(byte_size),
            },
        )

        async def _file_chunks() -> object:  # pragma: no cover - streamed directly
            with source_path.open("rb") as fh:
                while True:
                    block = fh.read(65536)
                    if not block:
                        break
                    yield block

        try:
            # Read bytes via async generator so large normalized WAVs don't spike RAM
            resp = await self._client.put(
                url,
                headers=put_headers,
                content=_file_chunks(),  # type: ignore[arg-type]
            )
            if resp.status_code >= 500 or resp.status_code == 429:
                raise PreprocessingPipelineException(
                    PreprocessingError(
                        error_code=PreprocessingErrorCode.OBJECT_STORAGE_UNAVAILABLE,
                        message=(
                            f"Object storage PUT failed transiently with HTTP {resp.status_code}."
                        ),
                        retryable=True,
                    )
                )
            if resp.status_code >= 300:
                raise PreprocessingPipelineException(
                    PreprocessingError(
                        error_code=PreprocessingErrorCode.OBJECT_STORAGE_UNAVAILABLE,
                        message=f"Object storage rejected PUT with HTTP {resp.status_code}.",
                        retryable=False,
                    )
                )

            # Verify object existence & exact byte size via HEAD (never trusting ETag as SHA-256)
            empty_sha = hashlib.sha256(b"").hexdigest()
            head_headers = self._sign_headers(
                method="HEAD",
                host=host,
                canonical_uri=canonical_uri,
                payload_sha256=empty_sha,
            )
            head_resp = await self._client.head(url, headers=head_headers)
            if head_resp.status_code != 200:
                raise PreprocessingPipelineException(
                    PreprocessingError(
                        error_code=PreprocessingErrorCode.ARTIFACT_INTEGRITY_FAILED,
                        message=(
                            f"Uploaded derived object failed post-upload HEAD verification "
                            f"(HTTP {head_resp.status_code})."
                        ),
                        retryable=True,
                    )
                )
            remote_len_raw = head_resp.headers.get("content-length")
            if remote_len_raw is not None and int(remote_len_raw) != byte_size:
                raise PreprocessingPipelineException(
                    PreprocessingError(
                        error_code=PreprocessingErrorCode.ARTIFACT_INTEGRITY_FAILED,
                        message=(
                            f"Uploaded derived object size mismatch: local={byte_size}, "
                            f"remote={remote_len_raw}."
                        ),
                        retryable=True,
                    )
                )

            # Read-back streaming SHA-256 verification (proves stored bytes == local SHA-256)
            get_headers = self._sign_headers(
                method="GET",
                host=host,
                canonical_uri=canonical_uri,
                payload_sha256=empty_sha,
            )
            verify_digest = hashlib.sha256()
            async with self._client.stream("GET", url, headers=get_headers) as verify_resp:
                if verify_resp.status_code != 200:
                    raise PreprocessingPipelineException(
                        PreprocessingError(
                            error_code=PreprocessingErrorCode.ARTIFACT_INTEGRITY_FAILED,
                            message=(
                                "Failed to read back uploaded derived object for "
                                "SHA-256 verification."
                            ),
                            retryable=True,
                        )
                    )
                async for chunk in verify_resp.aiter_bytes(chunk_size=65536):
                    verify_digest.update(chunk)
            if verify_digest.hexdigest() != sha256_hex:
                raise PreprocessingPipelineException(
                    PreprocessingError(
                        error_code=PreprocessingErrorCode.ARTIFACT_INTEGRITY_FAILED,
                        message=(
                            "Post-upload SHA-256 verification mismatch on derived audio artifact."
                        ),
                        retryable=True,
                    )
                )
        except PreprocessingPipelineException:
            raise
        except httpx.HTTPError as exc:
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.OBJECT_STORAGE_UNAVAILABLE,
                    message=(
                        f"Private object storage unreachable during upload: {type(exc).__name__}"
                    ),
                    retryable=True,
                )
            ) from exc

        return UploadedObjectInfo(
            bucket=bucket,
            key=key,
            byte_size=byte_size,
            sha256_hex=sha256_hex,
        )

    async def close(self) -> None:
        await self._client.aclose()
