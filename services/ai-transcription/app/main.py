from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from redis.asyncio import Redis

from app.api.routes import build_internal_router
from app.config import AIServiceSettings
from app.execution.job_runner import AsyncTranscriptionJobRunner
from app.execution.job_store import (
    ExecutionStateStore,
    InMemoryExecutionStateStore,
    RedisExecutionStateStore,
)
from app.observability.logging import StructuredEventLogger
from app.observability.metrics import MetricsCollector
from app.preprocessing.processor import HardenedAudioPreprocessor
from app.preprocessing.profiles import (
    PreprocessingProfileRegistry,
    build_default_profile_registry,
)
from app.preprocessing.runner import (
    AsyncAudioPreprocessingRunner,
    InMemoryPreprocessingStateStore,
    PreprocessingStateStore,
    RedisPreprocessingStateStore,
)
from app.preprocessing.storage import PreprocessingStoragePort, S3SigV4StorageClient
from app.providers.basic_pitch_piano import BasicPitchPianoProvider
from app.providers.mock_piano import DeterministicMockPianoProvider
from app.providers.registry import ModelRegistry
from app.security.internal_auth import InternalAuthVerifier, MaxBodySizeMiddleware
from app.security.nonce_store import InMemoryNonceStore, NonceStore, RedisNonceStore


def create_app(
    *,
    settings: AIServiceSettings | None = None,
    registry: ModelRegistry | None = None,
    metrics: MetricsCollector | None = None,
    logger: StructuredEventLogger | None = None,
    nonce_store: NonceStore | None = None,
    state_store: ExecutionStateStore | None = None,
    preprocessing_state_store: PreprocessingStateStore | None = None,
    preprocessing_storage: PreprocessingStoragePort | None = None,
    profile_registry: PreprocessingProfileRegistry | None = None,
) -> FastAPI:
    """Factory creating the internal-only Python AI Transcription FastAPI application."""
    cfg = settings or AIServiceSettings()
    reg = registry or ModelRegistry()
    met = metrics or MetricsCollector()
    log = logger or StructuredEventLogger()

    shared_redis: Redis | None = None
    if cfg.redis_url is not None and (nonce_store is None or state_store is None):
        shared_redis = Redis.from_url(
            cfg.redis_url.get_secret_value(),
            decode_responses=True,
            socket_connect_timeout=2.0,
            socket_timeout=2.0,
        )

    effective_nonce_store: NonceStore = (
        nonce_store
        if nonce_store is not None
        else (RedisNonceStore(shared_redis) if shared_redis is not None else InMemoryNonceStore())
    )
    effective_state_store: ExecutionStateStore = (
        state_store
        if state_store is not None
        else (
            RedisExecutionStateStore(shared_redis)
            if shared_redis is not None
            else InMemoryExecutionStateStore()
        )
    )

    effective_prep_state_store: PreprocessingStateStore = (
        preprocessing_state_store
        if preprocessing_state_store is not None
        else (
            RedisPreprocessingStateStore(shared_redis)
            if shared_redis is not None
            else InMemoryPreprocessingStateStore()
        )
    )
    effective_profiles = profile_registry or build_default_profile_registry()
    effective_storage: PreprocessingStoragePort = preprocessing_storage or S3SigV4StorageClient(
        endpoint=cfg.s3_endpoint,
        region=cfg.s3_region,
        access_key_id=cfg.effective_s3_access_key_id,
        secret_access_key=cfg.effective_s3_secret_access_key,
        force_path_style=cfg.s3_force_path_style,
        timeout_sec=cfg.s3_timeout_sec,
    )
    preprocessor = HardenedAudioPreprocessor(
        settings=cfg,
        profile_registry=effective_profiles,
        storage=effective_storage,
    )
    preprocessing_runner = AsyncAudioPreprocessingRunner(
        settings=cfg,
        profile_registry=effective_profiles,
        preprocessor=preprocessor,
        metrics=met,
        logger=log,
        state_store=effective_prep_state_store,
    )

    if registry is None and cfg.enable_basic_pitch_provider:
        bp_provider = BasicPitchPianoProvider(
            settings=cfg,
            storage=effective_storage,
            is_default=True,
        )
        bp_meta = reg.register(bp_provider)
        met.set_provider_availability(
            bp_meta.provider_id, bp_meta.model_id, bp_meta.model_version, True
        )

    if registry is None and cfg.enable_mock_provider:
        mock_provider = DeterministicMockPianoProvider(
            is_default=not cfg.enable_basic_pitch_provider
        )
        meta = reg.register(mock_provider)
        met.set_provider_availability(meta.provider_id, meta.model_id, meta.model_version, True)

    runner = AsyncTranscriptionJobRunner(
        settings=cfg,
        registry=reg,
        metrics=met,
        logger=log,
        state_store=effective_state_store,
    )
    auth_verifier = InternalAuthVerifier(cfg, nonce_store=effective_nonce_store)

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        log.log_event(
            event="ai_service.started",
            extra={
                "app_env": cfg.app_env,
                "worker_instance_id": cfg.worker_instance_id,
                "registered_models": len(reg.list_models()),
                "max_concurrent_jobs": cfg.max_concurrent_jobs,
                "shared_redis_enabled": shared_redis is not None,
            },
        )
        try:
            yield
        finally:
            await runner.shutdown()
            await preprocessing_runner.shutdown()
            await effective_storage.close()
            await effective_nonce_store.close()
            if shared_redis is not None:
                await shared_redis.aclose()
            log.log_event(event="ai_service.stopped")

    app = FastAPI(
        title="Music Intelligence Studio — Internal AI Transcription Service",
        version=cfg.service_version,
        docs_url=None if cfg.app_env == "production" else "/internal/docs",
        redoc_url=None,
        openapi_url=None if cfg.app_env == "production" else "/internal/openapi.json",
        lifespan=lifespan,
    )

    app.add_middleware(MaxBodySizeMiddleware, max_body_bytes=cfg.max_request_body_bytes)
    app.include_router(
        build_internal_router(
            auth_verifier=auth_verifier,
            registry=reg,
            runner=runner,
            metrics=met,
            profile_registry=effective_profiles,
            preprocessing_runner=preprocessing_runner,
        )
    )

    app.state.settings = cfg
    app.state.registry = reg
    app.state.runner = runner
    app.state.preprocessing_runner = preprocessing_runner
    app.state.profile_registry = effective_profiles
    app.state.metrics = met
    app.state.logger = log
    app.state.nonce_store = effective_nonce_store
    app.state.state_store = effective_state_store
    app.state.preprocessing_state_store = effective_prep_state_store
    return app


app = create_app()
