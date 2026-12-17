from __future__ import annotations

import hashlib
import hmac
import time

from fastapi import HTTPException, Request, status
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.responses import JSONResponse, Response
from starlette.types import ASGIApp

from app.config import AIServiceSettings
from app.security.nonce_store import InMemoryNonceStore, NonceStore, NonceStoreUnavailableError

HEADER_SERVICE_ID = "x-mis-service-id"
HEADER_TIMESTAMP = "x-mis-timestamp"
HEADER_NONCE = "x-mis-nonce"
HEADER_SIGNATURE = "x-mis-signature"


def compute_internal_hmac_signature(
    *,
    secret: str,
    method: str,
    path: str,
    timestamp: str,
    nonce: str,
    body: bytes,
) -> str:
    """Computes canonical HMAC-SHA256 signature for NestJS <-> Python internal service calls."""
    body_sha256 = hashlib.sha256(body).hexdigest()
    canonical = f"{method.upper()}\n{path}\n{timestamp}\n{nonce}\n{body_sha256}".encode()
    return hmac.new(secret.encode("utf-8"), canonical, hashlib.sha256).hexdigest()


class InternalAuthVerifier:
    """Validates HMAC-SHA256 internal requests with secret rotation, skew & shared nonce checks."""

    def __init__(
        self,
        settings: AIServiceSettings,
        nonce_store: NonceStore | None = None,
    ) -> None:
        self._settings = settings
        self._nonce_store: NonceStore = nonce_store or InMemoryNonceStore()

    def _verify_signature_with_rotation(
        self,
        *,
        method: str,
        path: str,
        timestamp: str,
        nonce: str,
        body: bytes,
        provided_sig: str,
    ) -> bool:
        secrets: list[str] = []
        if self._settings.internal_auth_secret is not None:
            secrets.append(self._settings.internal_auth_secret.get_secret_value())
        if self._settings.internal_auth_secondary_secret is not None:
            sec = self._settings.internal_auth_secondary_secret.get_secret_value()
            if sec:
                secrets.append(sec)

        matched = False
        for candidate_secret in secrets:
            expected_sig = compute_internal_hmac_signature(
                secret=candidate_secret,
                method=method,
                path=path,
                timestamp=timestamp,
                nonce=nonce,
                body=body,
            )
            if hmac.compare_digest(expected_sig, provided_sig):
                matched = True
        return matched

    async def verify_request(self, request: Request) -> str:
        if self._settings.internal_auth_secret is None:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail={
                    "error_code": "INTERNAL_AUTH_NOT_CONFIGURED",
                    "message": "Internal authentication secret is not configured.",
                },
            )

        service_id = request.headers.get(HEADER_SERVICE_ID, "").strip()
        ts_raw = request.headers.get(HEADER_TIMESTAMP, "").strip()
        nonce = request.headers.get(HEADER_NONCE, "").strip()
        provided_sig = request.headers.get(HEADER_SIGNATURE, "").strip().lower()

        if not service_id or not ts_raw or not nonce or not provided_sig:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail={
                    "error_code": "INTERNAL_AUTH_MISSING",
                    "message": "Missing required internal service authentication headers.",
                },
            )

        if service_id not in self._settings.allowed_caller_service_set:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail={
                    "error_code": "INTERNAL_CALLER_FORBIDDEN",
                    "message": "Caller service is not allowlisted.",
                },
            )

        try:
            ts_int = int(ts_raw)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail={
                    "error_code": "INTERNAL_AUTH_INVALID_TIMESTAMP",
                    "message": "Invalid timestamp header.",
                },
            ) from exc

        now_ts = int(time.time())
        if abs(now_ts - ts_int) > self._settings.internal_auth_max_skew_seconds:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail={
                    "error_code": "INTERNAL_AUTH_TIMESTAMP_EXPIRED",
                    "message": "Request timestamp outside allowed replay skew window.",
                },
            )

        if len(nonce) < 8 or len(nonce) > 128:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail={
                    "error_code": "INTERNAL_AUTH_INVALID_NONCE",
                    "message": "Invalid nonce format.",
                },
            )

        raw_body = await request.body()
        if not self._verify_signature_with_rotation(
            method=request.method,
            path=request.url.path,
            timestamp=ts_raw,
            nonce=nonce,
            body=raw_body,
            provided_sig=provided_sig,
        ):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail={
                    "error_code": "INTERNAL_AUTH_INVALID_SIGNATURE",
                    "message": "Invalid internal service signature.",
                },
            )

        try:
            is_fresh = await self._nonce_store.check_and_record(
                f"{service_id}:{nonce}", self._settings.internal_auth_max_skew_seconds
            )
        except NonceStoreUnavailableError as exc:
            if self._settings.fail_closed_on_redis_error or self._settings.app_env in (
                "staging",
                "production",
            ):
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail={
                        "error_code": "NONCE_STORE_UNAVAILABLE",
                        "message": (
                            "Shared nonce replay protection store is unavailable; failing closed."
                        ),
                    },
                ) from exc
            is_fresh = True

        if not is_fresh:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail={
                    "error_code": "INTERNAL_AUTH_NONCE_REPLAY",
                    "message": "Duplicate request nonce rejected.",
                },
            )

        return service_id


class MaxBodySizeMiddleware(BaseHTTPMiddleware):
    """Rejects oversized internal API requests before JSON deserialization."""

    def __init__(self, app: ASGIApp, max_body_bytes: int) -> None:
        super().__init__(app)
        self._max_body_bytes = max_body_bytes

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        content_length = request.headers.get("content-length")
        if content_length is not None:
            try:
                if int(content_length) > self._max_body_bytes:
                    return JSONResponse(
                        status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                        content={
                            "error_code": "PAYLOAD_TOO_LARGE",
                            "message": (
                                f"Request body exceeds maximum allowed size "
                                f"({self._max_body_bytes} bytes)."
                            ),
                        },
                    )
            except ValueError:
                return JSONResponse(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    content={
                        "error_code": "INVALID_CONTENT_LENGTH",
                        "message": "Invalid Content-Length header.",
                    },
                )

        body = await request.body()
        if len(body) > self._max_body_bytes:
            return JSONResponse(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                content={
                    "error_code": "PAYLOAD_TOO_LARGE",
                    "message": (
                        f"Request body exceeds maximum allowed size ({self._max_body_bytes} bytes)."
                    ),
                },
            )
        return await call_next(request)
