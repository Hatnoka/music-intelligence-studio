from __future__ import annotations

import time
from abc import ABC, abstractmethod
from threading import Lock

from redis.asyncio import Redis
from redis.exceptions import RedisError


class NonceStoreUnavailableError(Exception):
    """Raised when the shared nonce replay store cannot be reached."""


class NonceStore(ABC):
    """Abstract atomic nonce replay guard supporting single-node test and multi-replica Redis."""

    @abstractmethod
    async def check_and_record(self, nonce_key: str, ttl_seconds: int) -> bool:
        """Returns True if nonce is fresh and recorded; False if replayed."""

    @abstractmethod
    async def close(self) -> None:
        """Close underlying connections cleanly."""


class InMemoryNonceStore(NonceStore):
    """Bounded in-memory nonce cache for local dev/unit tests when Redis is not configured."""

    def __init__(self, max_entries: int = 10_000) -> None:
        self._seen: dict[str, float] = {}
        self._max_entries = max_entries
        self._lock = Lock()

    async def check_and_record(self, nonce_key: str, ttl_seconds: int) -> bool:
        now = time.time()
        with self._lock:
            if len(self._seen) >= self._max_entries:
                expired = [k for k, exp in self._seen.items() if exp <= now]
                for k in expired:
                    del self._seen[k]
                if len(self._seen) >= self._max_entries:
                    self._seen.clear()

            existing_exp = self._seen.get(nonce_key)
            if existing_exp is not None and existing_exp > now:
                return False
            self._seen[nonce_key] = now + ttl_seconds
            return True

    async def close(self) -> None:
        with self._lock:
            self._seen.clear()


class RedisNonceStore(NonceStore):
    """Multi-replica atomic nonce replay guard backed by Redis `SET key 1 NX EX ttl`."""

    def __init__(
        self,
        redis_client: Redis,
        *,
        key_prefix: str = "mis:ai:nonce:",
        owns_client: bool = False,
    ) -> None:
        self._client = redis_client
        self._prefix = key_prefix
        self._owns_client = owns_client

    async def check_and_record(self, nonce_key: str, ttl_seconds: int) -> bool:
        try:
            recorded = await self._client.set(
                f"{self._prefix}{nonce_key}",
                "1",
                nx=True,
                ex=ttl_seconds,
            )
            return bool(recorded)
        except (RedisError, OSError, TimeoutError) as exc:
            raise NonceStoreUnavailableError(
                f"Shared Redis nonce store unavailable: {type(exc).__name__}"
            ) from exc

    async def close(self) -> None:
        if self._owns_client:
            await self._client.aclose()
