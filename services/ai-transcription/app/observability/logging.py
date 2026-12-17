from __future__ import annotations

import json
import logging
import re
from datetime import UTC, datetime
from typing import Any

_SENSITIVE_KEY_PATTERN = re.compile(
    r"(token|secret|password|signature|authorization|cookie|presigned|audio_bytes|raw_audio|api_key)",
    re.IGNORECASE,
)

_W3C_TRACEPARENT_PATTERN = re.compile(r"^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$")


def redact_sensitive_fields(payload: dict[str, Any]) -> dict[str, Any]:
    """Recursively redacts sensitive keys before structured log serialization."""
    redacted: dict[str, Any] = {}
    for key, value in payload.items():
        if _SENSITIVE_KEY_PATTERN.search(key):
            redacted[key] = "[REDACTED]"
        elif isinstance(value, dict):
            redacted[key] = redact_sensitive_fields(value)
        else:
            redacted[key] = value
    return redacted


def sanitize_traceparent(header_value: str | None) -> str | None:
    """Validates an incoming W3C traceparent header for OpenTelemetry propagation."""
    if not header_value:
        return None
    cleaned = header_value.strip().lower()
    return cleaned if _W3C_TRACEPARENT_PATTERN.match(cleaned) else None


class StructuredEventLogger:
    """Emits single-line JSON structured logs with consistent correlation fields and redaction."""

    def __init__(self, logger_name: str = "mis.ai_transcription") -> None:
        self._logger = logging.getLogger(logger_name)
        if not self._logger.handlers:
            handler = logging.StreamHandler()
            handler.setFormatter(logging.Formatter("%(message)s"))
            self._logger.addHandler(handler)
            self._logger.setLevel(logging.INFO)
            self._logger.propagate = False

    def log_event(
        self,
        *,
        level: int = logging.INFO,
        event: str,
        request_id: str | None = None,
        correlation_id: str | None = None,
        transcription_job_id: str | None = None,
        provider_id: str | None = None,
        model_id: str | None = None,
        model_version: str | None = None,
        execution_status: str | None = None,
        duration_ms: float | None = None,
        error_code: str | None = None,
        traceparent: str | None = None,
        extra: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        record: dict[str, Any] = {
            "timestamp": datetime.now(UTC).isoformat(),
            "level": logging.getLevelName(level).lower(),
            "service": "mis-ai-transcription",
            "event": event,
            "request_id": request_id,
            "correlation_id": correlation_id,
            "transcription_job_id": transcription_job_id,
            "provider_id": provider_id,
            "model_id": model_id,
            "model_version": model_version,
            "execution_status": execution_status,
            "duration_ms": round(duration_ms, 3) if duration_ms is not None else None,
            "error_code": error_code,
            "traceparent": sanitize_traceparent(traceparent),
        }
        if extra:
            record["metadata"] = redact_sensitive_fields(extra)
        self._logger.log(level, json.dumps(record, default=str))
        return record
