from __future__ import annotations

import asyncio
import json
import os
import time
import uuid

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr, ValidationError
from redis.asyncio import Redis

from app.config import AIServiceSettings
from app.execution.job_runner import AsyncTranscriptionJobRunner
from app.execution.job_store import RedisExecutionStateStore
from app.main import create_app
from app.observability.logging import StructuredEventLogger
from app.observability.metrics import MetricsCollector
from app.providers.mock_piano import DeterministicMockPianoProvider, MockBehaviorConfig
from app.providers.registry import ModelRegistry
from app.schemas.contracts import JobExecutionStatus, TranscriptionRequest
from app.security.internal_auth import (
    HEADER_NONCE,
    HEADER_SERVICE_ID,
    HEADER_SIGNATURE,
    HEADER_TIMESTAMP,
    compute_internal_hmac_signature,
)
from app.security.nonce_store import RedisNonceStore

TEST_PRIMARY_SECRET = "primary-hmac-secret-at-least-32-chars-long"
TEST_SECONDARY_SECRET = "secondary-rotation-secret-at-least-32-chars"
REDIS_URL = os.environ.get(
    "AI_TEST_REDIS_URL",
    "redis://:CHANGE_ME_LOCAL_DEV_ONLY@127.0.0.1:6379/0",
)


def _signed_headers(
    method: str,
    path: str,
    body: bytes = b"",
    *,
    secret: str = TEST_PRIMARY_SECRET,
    nonce: str | None = None,
) -> dict[str, str]:
    ts = str(int(time.time()))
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
        HEADER_SERVICE_ID: "mis-api",
        HEADER_TIMESTAMP: ts,
        HEADER_NONCE: n,
        HEADER_SIGNATURE: sig,
        "x-request-id": "req-redis-test",
        "x-correlation-id": "corr-redis-test",
    }


def _job_request(job_id: str, *, delay_ms: int = 0) -> TranscriptionRequest:
    return TranscriptionRequest.model_validate(
        {
            "contract_version": "1.0",
            "job_id": job_id,
            "correlation_id": f"corr-{job_id}",
            "request_id": f"req-{job_id}",
            "instrument": "piano",
            "audio_source": {
                "media_asset_id": "asset-redis-1",
                "storage_bucket": "mis-media-private-dev",
                "storage_key": "workspaces/ws-r/original/asset-redis-1/object.bin",
                "expected_sha256": "a" * 64,
                "byte_size": 44144,
                "audio_format": "wav",
                "duration_ms": 1000.0,
                "sample_rate_hz": 44100,
                "channels": 1,
            },
            "timeout_sec": 5.0,
            "options": {"mock_delay_ms": delay_ms},
        }
    )


def test_production_config_requires_redis_and_fail_closed() -> None:
    with pytest.raises(ValidationError):
        AIServiceSettings(
            app_env="production",
            internal_auth_secret=SecretStr(TEST_PRIMARY_SECRET),
            redis_url=None,
            enable_mock_provider=False,
        )

    with pytest.raises(ValidationError):
        AIServiceSettings(
            app_env="staging",
            internal_auth_secret=SecretStr(TEST_PRIMARY_SECRET),
            redis_url=SecretStr(REDIS_URL),
            fail_closed_on_redis_error=False,
            enable_mock_provider=False,
        )


def test_redis_unavailable_fails_closed_with_503() -> None:
    settings = AIServiceSettings(
        app_env="test",
        internal_auth_secret=SecretStr(TEST_PRIMARY_SECRET),
        redis_url=SecretStr("redis://127.0.0.1:19999/0"),  # Unreachable port
        fail_closed_on_redis_error=True,
        enable_mock_provider=True,
    )
    app = create_app(settings=settings)
    with TestClient(app) as client:
        res = client.get(
            "/internal/v1/models",
            headers=_signed_headers("GET", "/internal/v1/models"),
        )
        assert res.status_code == 503
        assert res.json()["detail"]["error_code"] == "NONCE_STORE_UNAVAILABLE"


def test_secret_rotation_accepts_secondary_secret_and_rejects_unknown() -> None:
    settings = AIServiceSettings(
        app_env="test",
        internal_auth_secret=SecretStr(TEST_PRIMARY_SECRET),
        internal_auth_secondary_secret=SecretStr(TEST_SECONDARY_SECRET),
        enable_mock_provider=True,
    )
    app = create_app(settings=settings)
    with TestClient(app) as client:
        # Primary secret succeeds
        r1 = client.get(
            "/internal/v1/models",
            headers=_signed_headers("GET", "/internal/v1/models", secret=TEST_PRIMARY_SECRET),
        )
        assert r1.status_code == 200
        # Secondary rotation secret succeeds
        r2 = client.get(
            "/internal/v1/models",
            headers=_signed_headers("GET", "/internal/v1/models", secret=TEST_SECONDARY_SECRET),
        )
        assert r2.status_code == 200
        # Unrecognized secret rejected
        r3 = client.get(
            "/internal/v1/models",
            headers=_signed_headers(
                "GET", "/internal/v1/models", secret="unknown-secret-32-chars!!"
            ),
        )
        assert r3.status_code == 401


async def test_redis_nonce_replay_across_two_instances_and_concurrent_job_claim() -> None:
    redis_client: Redis = Redis.from_url(
        REDIS_URL, decode_responses=True, socket_connect_timeout=2.0, socket_timeout=2.0
    )
    try:
        await redis_client.ping()
    except Exception:
        await redis_client.aclose()
        pytest.skip("Local Redis 8 container is not reachable at AI_TEST_REDIS_URL")

    prefix = f"mis:test:{uuid.uuid4().hex[:8]}:"
    try:
        # 1. Cross-instance Redis nonce replay protection (#10)
        store_a = RedisNonceStore(redis_client, key_prefix=f"{prefix}nonce:")
        store_b = RedisNonceStore(redis_client, key_prefix=f"{prefix}nonce:")
        shared_nonce = f"mis-api:replay-{uuid.uuid4().hex}"
        assert await store_a.check_and_record(shared_nonce, 60) is True
        assert await store_b.check_and_record(shared_nonce, 60) is False

        # 2. Two Python runner instances racing on the exact same job_id (#6 & #7)
        settings_a = AIServiceSettings(
            app_env="test",
            worker_instance_id="py-inst-A",
            job_lease_seconds=4,
            job_heartbeat_interval_seconds=1.0,
        )
        settings_b = AIServiceSettings(
            app_env="test",
            worker_instance_id="py-inst-B",
            job_lease_seconds=4,
            job_heartbeat_interval_seconds=1.0,
        )

        reg_a = ModelRegistry()
        reg_a.register(DeterministicMockPianoProvider(behavior=MockBehaviorConfig(delay_ms=120)))
        reg_b = ModelRegistry()
        reg_b.register(DeterministicMockPianoProvider(behavior=MockBehaviorConfig(delay_ms=120)))

        metrics_a = MetricsCollector()
        metrics_b = MetricsCollector()

        job_store_a = RedisExecutionStateStore(redis_client, key_prefix=prefix)
        job_store_b = RedisExecutionStateStore(redis_client, key_prefix=prefix)

        runner_a = AsyncTranscriptionJobRunner(
            settings=settings_a,
            registry=reg_a,
            metrics=metrics_a,
            logger=StructuredEventLogger("mis.test.instA"),
            state_store=job_store_a,
        )
        runner_b = AsyncTranscriptionJobRunner(
            settings=settings_b,
            registry=reg_b,
            metrics=metrics_b,
            logger=StructuredEventLogger("mis.test.instB"),
            state_store=job_store_b,
        )

        race_job_id = f"job-race-{uuid.uuid4().hex[:8]}"
        req = _job_request(race_job_id, delay_ms=120)
        acc_a, acc_b = await asyncio.gather(runner_a.submit_job(req), runner_b.submit_job(req))

        # Exactly ONE instance claimed execution; the other got idempotent_replay=True!
        assert sorted([acc_a.idempotent_replay, acc_b.idempotent_replay]) == [False, True]

        await asyncio.gather(
            runner_a.wait_for_job(race_job_id, timeout=5.0),
            runner_b.wait_for_job(race_job_id, timeout=5.0),
        )
        total_inferences = (
            metrics_a.snapshot()["inference_count"] + metrics_b.snapshot()["inference_count"]
        )
        assert total_inferences == 1

        # Both instances observe the exact immutable SUCCEEDED result from shared Redis
        status_from_a = await runner_a.get_job_status(race_job_id)
        status_from_b = await runner_b.get_job_status(race_job_id)
        assert status_from_a is not None and status_from_a.status == JobExecutionStatus.SUCCEEDED
        assert status_from_b is not None and status_from_b.status == JobExecutionStatus.SUCCEEDED

        # 3. Lease expiration recovery & fenced stale-commit rejection (#4)
        exp_job_id = f"job-lease-exp-{uuid.uuid4().hex[:8]}"
        exp_req = _job_request(exp_job_id, delay_ms=0)
        initial_state = await job_store_a.atomic_claim_job(
            job_id=exp_job_id,
            initial_state=(await job_store_a.get_job(race_job_id)).model_copy(  # type: ignore[union-attr]
                update={
                    "job_id": exp_job_id,
                    "status": JobExecutionStatus.RUNNING,
                    "result": None,
                    "error": None,
                    "completed_at": None,
                    "attempt": 1,
                }
            ),
            lease_token="stale-dead-worker:token1",
            lease_seconds=2,
            ttl_seconds=300,
        )
        assert initial_state.outcome == "CLAIMED_NEW"

        # Wait for stale worker's 2s Redis lease to expire
        await asyncio.sleep(2.3)

        # Runner B recovers the abandoned job cleanly!
        rec_acc = await runner_b.submit_job(exp_req)
        assert rec_acc.idempotent_replay is False
        rec_final = await runner_b.wait_for_job(exp_job_id, timeout=5.0)
        assert rec_final is not None
        assert rec_final.status == JobExecutionStatus.SUCCEEDED
        assert metrics_b.snapshot()["lease_expiration_count"] >= 1
        assert metrics_b.snapshot()["job_recovery_count"] >= 1

        # Stale dead worker attempts a late conflicting commit -> REJECTED by Lua fence!
        stale_commit_ok = await job_store_a.fenced_finalize_job(
            job_id=exp_job_id,
            lease_token="stale-dead-worker:token1",
            final_state=initial_state.state.model_copy(
                update={"status": JobExecutionStatus.FAILED, "attempt": 1}
            ),
            ttl_seconds=300,
        )
        assert stale_commit_ok is False
        still_ok = await runner_b.get_job_status(exp_job_id)
        assert still_ok is not None and still_ok.status == JobExecutionStatus.SUCCEEDED
        assert still_ok.fencing_generation == 2

        # 4. Authoritative fencing_generation preserved on fresh claim (simulating Redis data loss)
        post_loss_job_id = f"job-post-loss-{uuid.uuid4().hex[:8]}"
        post_loss_req = TranscriptionRequest.model_validate(
            {
                **_job_request(post_loss_job_id, delay_ms=0).model_dump(mode="json"),
                "fencing_generation": 3,
            }
        )
        acc_post_loss = await runner_b.submit_job(post_loss_req)
        assert acc_post_loss.fencing_generation == 3
        done_post_loss = await runner_b.wait_for_job(post_loss_job_id, timeout=5.0)
        assert done_post_loss is not None
        assert done_post_loss.status == JobExecutionStatus.SUCCEEDED
        assert done_post_loss.fencing_generation == 3

        await runner_a.shutdown(grace_period_sec=1.0)
        await runner_b.shutdown(grace_period_sec=1.0)
    finally:
        keys = await redis_client.keys(f"{prefix}*")
        if keys:
            await redis_client.delete(*keys)
        await redis_client.aclose()


def test_http_cross_instance_replay_with_shared_redis() -> None:
    """Spins up two FastAPI apps sharing live Redis to prove cross-instance replay blocking."""
    # Quick sync probe via TestClient against two separate create_app() instances
    settings_1 = AIServiceSettings(
        app_env="test",
        worker_instance_id="http-inst-1",
        internal_auth_secret=SecretStr(TEST_PRIMARY_SECRET),
        redis_url=SecretStr(REDIS_URL),
        enable_mock_provider=True,
    )
    settings_2 = AIServiceSettings(
        app_env="test",
        worker_instance_id="http-inst-2",
        internal_auth_secret=SecretStr(TEST_PRIMARY_SECRET),
        redis_url=SecretStr(REDIS_URL),
        enable_mock_provider=True,
    )
    app1 = create_app(settings=settings_1)
    app2 = create_app(settings=settings_2)
    with TestClient(app1) as c1, TestClient(app2) as c2:
        headers = _signed_headers("GET", "/internal/v1/models", nonce=f"xinst-{uuid.uuid4().hex}")
        res1 = c1.get("/internal/v1/models", headers=headers)
        if res1.status_code == 503:
            pytest.skip("Local Redis 8 container is not reachable for cross-instance HTTP test")
        assert res1.status_code == 200

        # Exact same signed request replayed to Instance 2 -> blocked via shared Redis SET NX!
        res2 = c2.get("/internal/v1/models", headers=headers)
        assert res2.status_code == 401
        assert res2.json()["detail"]["error_code"] == "INTERNAL_AUTH_NONCE_REPLAY"
        _ = json.dumps(res2.json())
