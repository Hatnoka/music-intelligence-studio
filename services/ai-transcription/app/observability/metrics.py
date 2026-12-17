from __future__ import annotations

from dataclasses import dataclass, field
from threading import Lock
from typing import Any


@dataclass
class _DurationSummary:
    count: int = 0
    total_ms: float = 0.0
    max_ms: float = 0.0

    def observe(self, duration_ms: float) -> None:
        safe_val = max(0.0, duration_ms)
        self.count += 1
        self.total_ms += safe_val
        if safe_val > self.max_ms:
            self.max_ms = safe_val

    def to_dict(self) -> dict[str, float | int]:
        avg = (self.total_ms / self.count) if self.count > 0 else 0.0
        return {
            "count": self.count,
            "total_ms": round(self.total_ms, 3),
            "avg_ms": round(avg, 3),
            "max_ms": round(self.max_ms, 3),
        }


@dataclass
class MetricsCollector:
    """In-process thread-safe metrics registry ready for OpenTelemetry / Prometheus scraping."""

    _lock: Lock = field(default_factory=Lock, repr=False)
    inference_total: int = 0
    inference_success_total: int = 0
    inference_failure_total: int = 0
    inference_timeout_total: int = 0
    duplicate_dispatch_total: int = 0
    lease_expiration_total: int = 0
    job_recovery_total: int = 0
    abandoned_job_total: int = 0
    dead_letter_total: int = 0
    queue_wait_ms: _DurationSummary = field(default_factory=_DurationSummary)
    model_load_ms: _DurationSummary = field(default_factory=_DurationSummary)
    inference_duration_ms: _DurationSummary = field(default_factory=_DurationSummary)
    provider_availability: dict[str, int] = field(default_factory=dict)

    def record_queue_wait(self, duration_ms: float) -> None:
        with self._lock:
            self.queue_wait_ms.observe(duration_ms)

    def record_model_load(self, duration_ms: float) -> None:
        with self._lock:
            self.model_load_ms.observe(duration_ms)

    def record_inference_success(self, duration_ms: float) -> None:
        with self._lock:
            self.inference_total += 1
            self.inference_success_total += 1
            self.inference_duration_ms.observe(duration_ms)

    def record_inference_failure(self, duration_ms: float, *, timed_out: bool = False) -> None:
        with self._lock:
            self.inference_total += 1
            self.inference_failure_total += 1
            if timed_out:
                self.inference_timeout_total += 1
            self.inference_duration_ms.observe(duration_ms)

    def record_duplicate_dispatch(self) -> None:
        with self._lock:
            self.duplicate_dispatch_total += 1

    def record_lease_recovery(self) -> None:
        with self._lock:
            self.lease_expiration_total += 1
            self.job_recovery_total += 1

    def record_job_retry(self) -> None:
        with self._lock:
            self.job_recovery_total += 1

    def record_abandoned_or_dead_letter(self, *, dead_letter: bool = False) -> None:
        with self._lock:
            self.abandoned_job_total += 1
            if dead_letter:
                self.dead_letter_total += 1

    def set_provider_availability(
        self, provider_id: str, model_id: str, model_version: str, available: bool
    ) -> None:
        key = f"{provider_id}/{model_id}@{model_version}"
        with self._lock:
            self.provider_availability[key] = 1 if available else 0

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            total = self.inference_total
            success_rate = (self.inference_success_total / total) if total > 0 else 1.0
            failure_rate = (self.inference_failure_total / total) if total > 0 else 0.0
            return {
                "inference_count": total,
                "success_count": self.inference_success_total,
                "failure_count": self.inference_failure_total,
                "timeout_count": self.inference_timeout_total,
                "duplicate_dispatch_count": self.duplicate_dispatch_total,
                "lease_expiration_count": self.lease_expiration_total,
                "job_recovery_count": self.job_recovery_total,
                "abandoned_job_count": self.abandoned_job_total,
                "dead_letter_count": self.dead_letter_total,
                "success_rate": round(success_rate, 6),
                "failure_rate": round(failure_rate, 6),
                "queue_wait_ms": self.queue_wait_ms.to_dict(),
                "model_load_ms": self.model_load_ms.to_dict(),
                "inference_duration_ms": self.inference_duration_ms.to_dict(),
                "provider_availability": dict(self.provider_availability),
            }
