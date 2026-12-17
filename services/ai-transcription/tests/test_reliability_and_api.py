from __future__ import annotations

import asyncio
import json
import time
import uuid

from fastapi.testclient import TestClient
from pydantic import SecretStr

from app.config import AIServiceSettings
from app.execution.job_runner import AsyncTranscriptionJobRunner
from app.main import create_app
from app.observability.logging import StructuredEventLogger, redact_sensitive_fields
from app.observability.metrics import MetricsCollector
from app.providers.mock_piano import DeterministicMockPianoProvider, MockBehaviorConfig
from app.providers.registry import ModelRegistry
from app.schemas.contracts import (
    JobExecutionStatus,
    ModelStatus,
    TranscriptionErrorCode,
    TranscriptionRequest,
)
from app.security.internal_auth import (
    HEADER_NONCE,
    HEADER_SERVICE_ID,
    HEADER_SIGNATURE,
    HEADER_TIMESTAMP,
    compute_internal_hmac_signature,
)

TEST_HMAC_SECRET = "test-internal-hmac-secret-at-least-32-bytes"


def _signed_headers(
    method: str,
    path: str,
    body: bytes = b"",
    *,
    secret: str = TEST_HMAC_SECRET,
    service_id: str = "mis-api",
    timestamp: str | None = None,
    nonce: str | None = None,
) -> dict[str, str]:
    ts = timestamp or str(int(time.time()))
    n = nonce or uuid.uuid4().hex
    sig = compute_internal_hmac_signature(
        secret=secret,
        method=method,
        path=path,
        timestamp=ts,
        nonce=n,
        body=body,
    )
    return {
        "content-type": "application/json",
        HEADER_SERVICE_ID: service_id,
        HEADER_TIMESTAMP: ts,
        HEADER_NONCE: n,
        HEADER_SIGNATURE: sig,
        "x-request-id": "req-api-test-1",
        "x-correlation-id": "corr-api-test-1",
        "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    }


def _job_payload(
    job_id: str, *, correlation_id: str = "corr-1", storage_key: str | None = None
) -> dict[str, object]:
    return {
        "contract_version": "1.0",
        "job_id": job_id,
        "correlation_id": correlation_id,
        "request_id": "req-1",
        "instrument": "piano",
        "audio_source": {
            "media_asset_id": "asset-123",
            "storage_bucket": "mis-media-private-dev",
            "storage_key": storage_key or "workspaces/ws-1/original/asset-123/object.bin",
            "expected_sha256": "d" * 64,
            "byte_size": 44144,
            "audio_format": "wav",
            "duration_ms": 1000.0,
            "sample_rate_hz": 44100,
            "channels": 1,
        },
        "timeout_sec": 5.0,
        "options": {},
    }


async def test_duplicate_job_idempotency_and_correlation_propagation() -> None:
    settings = AIServiceSettings(app_env="test", max_concurrent_jobs=2)
    registry = ModelRegistry()
    registry.register(DeterministicMockPianoProvider(behavior=MockBehaviorConfig(delay_ms=40)))
    metrics = MetricsCollector()
    runner = AsyncTranscriptionJobRunner(
        settings=settings,
        registry=registry,
        metrics=metrics,
        logger=StructuredEventLogger("mis.test.idem"),
    )

    req = TranscriptionRequest.model_validate(
        _job_payload("job-dup-1", correlation_id="corr-xyz-999")
    )
    first = await runner.submit_job(req)
    second = await runner.submit_job(req)

    assert first.idempotent_replay is False
    assert second.idempotent_replay is True
    assert second.correlation_id == "corr-xyz-999"

    final = await runner.wait_for_job("job-dup-1", timeout=5.0)
    assert final is not None
    assert final.status == JobExecutionStatus.SUCCEEDED
    assert final.correlation_id == "corr-xyz-999"
    assert final.result is not None
    assert final.result.correlation_id == "corr-xyz-999"

    snap = metrics.snapshot()
    assert snap["inference_count"] == 1  # Executed strictly ONCE despite duplicate submit
    assert snap["success_count"] == 1
    await runner.shutdown(grace_period_sec=1.0)


async def test_worker_graceful_shutdown_during_processing_and_init_failure_recovery() -> None:
    settings = AIServiceSettings(app_env="test", max_concurrent_jobs=2)

    # 1. Shutdown during active slow inference -> cleanly cancelled & marked retryable
    reg1 = ModelRegistry()
    reg1.register(DeterministicMockPianoProvider(behavior=MockBehaviorConfig(delay_ms=2000)))
    runner1 = AsyncTranscriptionJobRunner(
        settings=settings,
        registry=reg1,
        metrics=MetricsCollector(),
        logger=StructuredEventLogger("mis.test.shutdown"),
    )
    await runner1.submit_job(TranscriptionRequest.model_validate(_job_payload("job-slow-1")))
    await asyncio.sleep(0.05)
    await runner1.shutdown(grace_period_sec=0.05)

    cancelled = await runner1.get_job_status("job-slow-1")
    assert cancelled is not None
    assert cancelled.status == JobExecutionStatus.CANCELLED
    assert cancelled.error is not None
    assert cancelled.error.error_code == TranscriptionErrorCode.JOB_CANCELLED
    assert cancelled.error.retryable is True

    # 2. Model initialization failure -> marks FAILED, then recovers once cleared
    reg2 = ModelRegistry()
    flaky = DeterministicMockPianoProvider(behavior=MockBehaviorConfig(simulate_init_failure=True))
    reg2.register(flaky)
    runner2 = AsyncTranscriptionJobRunner(
        settings=settings,
        registry=reg2,
        metrics=MetricsCollector(),
        logger=StructuredEventLogger("mis.test.initfail"),
    )

    await runner2.submit_job(TranscriptionRequest.model_validate(_job_payload("job-init-fail")))
    failed = await runner2.wait_for_job("job-init-fail", timeout=5.0)
    assert failed is not None
    assert failed.status == JobExecutionStatus.FAILED
    assert failed.error is not None
    assert failed.error.error_code == TranscriptionErrorCode.MODEL_INIT_FAILED
    assert reg2.list_models()[0].status == ModelStatus.FAILED

    # Recover provider & mark AVAILABLE -> next job initializes and succeeds!
    flaky.behavior.simulate_init_failure = False
    reg2.set_status("mock_deterministic", "mock-piano-v1", "1.0.0", ModelStatus.AVAILABLE)
    await runner2.submit_job(
        TranscriptionRequest.model_validate(_job_payload("job-init-recovered"))
    )
    recovered = await runner2.wait_for_job("job-init-recovered", timeout=5.0)
    assert recovered is not None
    assert recovered.status == JobExecutionStatus.SUCCEEDED
    await runner2.shutdown(grace_period_sec=1.0)


def test_internal_api_hmac_auth_replay_payload_bounds_and_redaction() -> None:
    settings = AIServiceSettings(
        app_env="test",
        internal_auth_secret=SecretStr(TEST_HMAC_SECRET),
        enable_mock_provider=True,
        max_request_body_bytes=4096,
    )
    app = create_app(settings=settings)

    with TestClient(app) as client:
        # 1. Health endpoints accessible without auth
        assert client.get("/health/live").status_code == 200
        assert client.get("/health/ready").json()["healthy_models"] == 1

        # 2. Missing auth headers -> 401
        assert client.get("/internal/v1/models").status_code == 401

        # 3. Wrong HMAC secret -> 401
        bad_headers = _signed_headers("GET", "/internal/v1/models", secret="wrong-secret-value")
        assert client.get("/internal/v1/models", headers=bad_headers).status_code == 401

        # 4. Non-allowlisted service ID -> 403
        bad_caller = _signed_headers("GET", "/internal/v1/models", service_id="untrusted-svc")
        assert client.get("/internal/v1/models", headers=bad_caller).status_code == 403

        # 5. Expired timestamp -> 401
        expired = _signed_headers(
            "GET", "/internal/v1/models", timestamp=str(int(time.time()) - 999)
        )
        assert client.get("/internal/v1/models", headers=expired).status_code == 401

        # 6. Nonce replay rejected on second call -> 401
        replay_headers = _signed_headers("GET", "/internal/v1/models", nonce="fixed-nonce-12345678")
        assert client.get("/internal/v1/models", headers=replay_headers).status_code == 200
        assert client.get("/internal/v1/models", headers=replay_headers).status_code == 401

        # 7. Oversized body rejected -> 413
        big_body = b"x" * 5000
        big_headers = _signed_headers("POST", "/internal/v1/transcriptions/jobs", big_body)
        assert (
            client.post(
                "/internal/v1/transcriptions/jobs", content=big_body, headers=big_headers
            ).status_code
            == 413
        )

        # 8. Unsafe storage_key (path traversal / arbitrary URL) rejected -> 422
        unsafe_body = json.dumps(
            _job_payload("job-unsafe", storage_key="https://evil.example/a.wav")
        ).encode()
        unsafe_headers = _signed_headers("POST", "/internal/v1/transcriptions/jobs", unsafe_body)
        assert (
            client.post(
                "/internal/v1/transcriptions/jobs", content=unsafe_body, headers=unsafe_headers
            ).status_code
            == 422
        )

        # 9. Valid signed submission -> 202 Accepted -> poll GET -> SUCCEEDED + metrics updated
        valid_body = json.dumps(_job_payload("job-http-1", correlation_id="corr-http-1")).encode()
        post_headers = _signed_headers("POST", "/internal/v1/transcriptions/jobs", valid_body)
        post_res = client.post(
            "/internal/v1/transcriptions/jobs", content=valid_body, headers=post_headers
        )
        assert post_res.status_code == 202
        assert post_res.json()["job_id"] == "job-http-1"

        # Poll briefly until background task finishes
        final_body = None
        for _ in range(30):
            get_path = "/internal/v1/transcriptions/jobs/job-http-1"
            get_res = client.get(get_path, headers=_signed_headers("GET", get_path))
            assert get_res.status_code == 200
            final_body = get_res.json()
            if final_body["status"] == "SUCCEEDED":
                break
            time.sleep(0.05)

        assert final_body is not None
        assert final_body["status"] == "SUCCEEDED"
        assert final_body["result"]["correlation_id"] == "corr-http-1"
        assert len(final_body["result"]["tracks"][0]["notes"]) == 4

        metrics_res = client.get(
            "/internal/v1/metrics",
            headers=_signed_headers("GET", "/internal/v1/metrics"),
        )
        assert metrics_res.status_code == 200
        assert metrics_res.json()["inference_count"] >= 1

    # 10. Structured log redaction never leaks secrets/tokens/presigned URLs
    redacted = redact_sensitive_fields(
        {
            "safe": "ok",
            "x_mis_signature": "super-secret-sig",
            "presigned_url": "https://s3.internal/secret?X-Amz-Signature=123",
            "nested": {"auth_token": "tok_123", "duration_ms": 120},
        }
    )
    assert redacted["safe"] == "ok"
    assert redacted["x_mis_signature"] == "[REDACTED]"
    assert redacted["presigned_url"] == "[REDACTED]"
    assert redacted["nested"]["auth_token"] == "[REDACTED]"
    assert redacted["nested"]["duration_ms"] == 120
