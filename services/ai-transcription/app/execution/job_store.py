from __future__ import annotations

import asyncio
import time
from abc import ABC, abstractmethod
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict
from redis.asyncio import Redis

from app.schemas.contracts import (
    JobExecutionStatus,
    JobStatusResponse,
    TranscriptionError,
)
from app.schemas.result import TranscriptionResult

ClaimOutcome = Literal[
    "CLAIMED_NEW",
    "CLAIMED_RECOVERY",
    "CLAIMED_RETRY",
    "ALREADY_ACTIVE",
    "ALREADY_TERMINAL",
]


class StoredJobState(BaseModel):
    """Ephemeral execution state persisted in shared Redis (PostgreSQL stays authoritative)."""

    model_config = ConfigDict(extra="forbid")

    job_id: str
    correlation_id: str
    request_id: str
    provider_id: str
    model_id: str
    model_version: str
    status: JobExecutionStatus
    attempt: int = 1
    lease_owner: str | None = None
    lease_expires_at: datetime | None = None
    heartbeat_at: datetime | None = None
    accepted_at: datetime
    started_at: datetime | None = None
    completed_at: datetime | None = None
    result: TranscriptionResult | None = None
    error: TranscriptionError | None = None

    def to_status_response(self) -> JobStatusResponse:
        return JobStatusResponse(
            job_id=self.job_id,
            correlation_id=self.correlation_id,
            status=self.status,
            provider_id=self.provider_id,
            model_id=self.model_id,
            model_version=self.model_version,
            fencing_generation=self.attempt,
            lease_owner=self.lease_owner,
            lease_expires_at=self.lease_expires_at,
            heartbeat_at=self.heartbeat_at,
            accepted_at=self.accepted_at,
            started_at=self.started_at,
            completed_at=self.completed_at,
            result=self.result,
            error=self.error,
        )


@dataclass(frozen=True)
class ClaimDecision:
    outcome: ClaimOutcome
    state: StoredJobState
    lease_token: str | None


class ExecutionStateStore(ABC):
    """Atomic job claim, lease heartbeat, and fenced-commit store for multi-replica Python AI."""

    @abstractmethod
    async def atomic_claim_job(
        self,
        *,
        job_id: str,
        initial_state: StoredJobState,
        lease_token: str,
        lease_seconds: int,
        ttl_seconds: int,
    ) -> ClaimDecision:
        """Atomically claims a job or recovers an expired lease;
        prevents concurrent duplicate claims while a lease is live.
        """

    @abstractmethod
    async def update_running_state(
        self,
        *,
        job_id: str,
        lease_token: str,
        updated_state: StoredJobState,
        lease_seconds: int,
        ttl_seconds: int,
    ) -> bool:
        """Fenced state update + lease heartbeat renewal; returns False if lease was lost."""

    @abstractmethod
    async def fenced_finalize_job(
        self,
        *,
        job_id: str,
        lease_token: str,
        final_state: StoredJobState,
        ttl_seconds: int,
    ) -> bool:
        """Fenced terminal commit: requires active lease match & blocks overwriting SUCCEEDED."""

    @abstractmethod
    async def get_job(self, job_id: str) -> StoredJobState | None:
        """Reads current ephemeral execution state across restarts or replicas."""

    @abstractmethod
    async def close(self) -> None:
        """Closes any underlying client handles cleanly."""


class InMemoryExecutionStateStore(ExecutionStateStore):
    """Single-process atomic job store for unit tests when Redis is not configured."""

    def __init__(self) -> None:
        self._jobs: dict[str, StoredJobState] = {}
        self._locks: dict[str, tuple[str, float]] = {}
        self._mu = asyncio.Lock()

    async def atomic_claim_job(
        self,
        *,
        job_id: str,
        initial_state: StoredJobState,
        lease_token: str,
        lease_seconds: int,
        ttl_seconds: int,
    ) -> ClaimDecision:
        _ = ttl_seconds
        now = time.time()
        async with self._mu:
            cur = self._jobs.get(job_id)
            lock_entry = self._locks.get(job_id)
            lock_alive = lock_entry is not None and lock_entry[1] > now

            if cur is None:
                self._locks[job_id] = (lease_token, now + lease_seconds)
                self._jobs[job_id] = initial_state
                return ClaimDecision("CLAIMED_NEW", initial_state, lease_token)

            if cur.status == JobExecutionStatus.SUCCEEDED:
                return ClaimDecision("ALREADY_TERMINAL", cur, None)

            if (
                cur.status == JobExecutionStatus.FAILED
                and cur.error is not None
                and not cur.error.retryable
            ):
                return ClaimDecision("ALREADY_TERMINAL", cur, None)

            if cur.status in (JobExecutionStatus.QUEUED, JobExecutionStatus.RUNNING) and lock_alive:
                return ClaimDecision("ALREADY_ACTIVE", cur, None)

            outcome: ClaimOutcome = (
                "CLAIMED_RECOVERY"
                if cur.status in (JobExecutionStatus.QUEUED, JobExecutionStatus.RUNNING)
                else "CLAIMED_RETRY"
            )
            claimed = initial_state.model_copy(
                update={
                    "attempt": max(cur.attempt + 1, initial_state.attempt),
                    "accepted_at": cur.accepted_at,
                }
            )
            self._locks[job_id] = (lease_token, now + lease_seconds)
            self._jobs[job_id] = claimed
            return ClaimDecision(outcome, claimed, lease_token)

    async def update_running_state(
        self,
        *,
        job_id: str,
        lease_token: str,
        updated_state: StoredJobState,
        lease_seconds: int,
        ttl_seconds: int,
    ) -> bool:
        _ = ttl_seconds
        now = time.time()
        async with self._mu:
            lock_entry = self._locks.get(job_id)
            if lock_entry is None or lock_entry[0] != lease_token or lock_entry[1] <= now:
                return False
            self._locks[job_id] = (lease_token, now + lease_seconds)
            self._jobs[job_id] = updated_state
            return True

    async def fenced_finalize_job(
        self,
        *,
        job_id: str,
        lease_token: str,
        final_state: StoredJobState,
        ttl_seconds: int,
    ) -> bool:
        _ = ttl_seconds
        now = time.time()
        async with self._mu:
            cur = self._jobs.get(job_id)
            if cur is not None:
                if cur.status == JobExecutionStatus.SUCCEEDED:
                    return False
                if final_state.attempt < cur.attempt:
                    return False
            lock_entry = self._locks.get(job_id)
            if lock_entry is None or lock_entry[0] != lease_token or lock_entry[1] <= now:
                return False
            self._jobs[job_id] = final_state
            self._locks.pop(job_id, None)
            return True

    async def get_job(self, job_id: str) -> StoredJobState | None:
        async with self._mu:
            cur = self._jobs.get(job_id)
            if cur is None:
                return None
            if cur.status in (JobExecutionStatus.QUEUED, JobExecutionStatus.RUNNING):
                lock_entry = self._locks.get(job_id)
                if lock_entry is None or lock_entry[1] <= time.time():
                    return cur.model_copy(update={"lease_owner": None, "lease_expires_at": None})
            return cur

    async def close(self) -> None:
        return None


_LUA_ATOMIC_CLAIM = """
local job_key = KEYS[1]
local lock_key = KEYS[2]
local init_json = ARGV[1]
local lease_token = ARGV[2]
local lease_sec = tonumber(ARGV[3])
local state_ttl = tonumber(ARGV[4])

local cur_raw = redis.call('GET', job_key)
local cur_lock = redis.call('GET', lock_key)

if not cur_raw then
  redis.call('SET', lock_key, lease_token, 'EX', lease_sec)
  redis.call('SET', job_key, init_json, 'EX', state_ttl)
  return {'CLAIMED_NEW', init_json}
end

local cur = cjson.decode(cur_raw)
if cur['status'] == 'SUCCEEDED' then
  return {'ALREADY_TERMINAL', cur_raw}
end

if cur['status'] == 'FAILED' and cur['error'] ~= cjson.null and cur['error'] ~= nil then
  if cur['error']['retryable'] == false then
    return {'ALREADY_TERMINAL', cur_raw}
  end
end

if (cur['status'] == 'QUEUED' or cur['status'] == 'RUNNING') and cur_lock then
  return {'ALREADY_ACTIVE', cur_raw}
end

local outcome = 'CLAIMED_RETRY'
if cur['status'] == 'QUEUED' or cur['status'] == 'RUNNING' then
  outcome = 'CLAIMED_RECOVERY'
end

local nxt = cjson.decode(init_json)
local prev_attempt = tonumber(cur['attempt']) or 1
local req_attempt = tonumber(nxt['attempt']) or 1
if prev_attempt + 1 > req_attempt then
  nxt['attempt'] = prev_attempt + 1
else
  nxt['attempt'] = req_attempt
end
nxt['accepted_at'] = cur['accepted_at']
local nxt_raw = cjson.encode(nxt)

redis.call('SET', lock_key, lease_token, 'EX', lease_sec)
redis.call('SET', job_key, nxt_raw, 'EX', state_ttl)
return {outcome, nxt_raw}
"""

_LUA_FENCED_UPDATE = """
local job_key = KEYS[1]
local lock_key = KEYS[2]
local lease_token = ARGV[1]
local next_json = ARGV[2]
local lease_sec = tonumber(ARGV[3])
local state_ttl = tonumber(ARGV[4])

if redis.call('GET', lock_key) ~= lease_token then
  return 0
end
redis.call('EXPIRE', lock_key, lease_sec)
redis.call('SET', job_key, next_json, 'EX', state_ttl)
return 1
"""

_LUA_FENCED_FINALIZE = """
local job_key = KEYS[1]
local lock_key = KEYS[2]
local lease_token = ARGV[1]
local final_json = ARGV[2]
local state_ttl = tonumber(ARGV[3])

local cur_raw = redis.call('GET', job_key)
local fin = cjson.decode(final_json)
local fin_attempt = tonumber(fin['attempt']) or 1
if cur_raw then
  local cur = cjson.decode(cur_raw)
  if cur['status'] == 'SUCCEEDED' then
    return 0
  end
  local cur_attempt = tonumber(cur['attempt']) or 1
  if fin_attempt < cur_attempt then
    return 0
  end
end

if redis.call('GET', lock_key) ~= lease_token then
  return 0
end

redis.call('SET', job_key, final_json, 'EX', state_ttl)
redis.call('DEL', lock_key)
return 1
"""


class RedisExecutionStateStore(ExecutionStateStore):
    """Multi-replica durable ephemeral execution store backed by Redis Lua atomic scripts."""

    def __init__(
        self,
        redis_client: Redis,
        *,
        key_prefix: str = "mis:ai:",
        owns_client: bool = False,
    ) -> None:
        self._client = redis_client
        self._prefix = key_prefix
        self._owns_client = owns_client

    def _job_key(self, job_id: str) -> str:
        return f"{self._prefix}job:{job_id}"

    def _lock_key(self, job_id: str) -> str:
        return f"{self._prefix}lock:{job_id}"

    async def atomic_claim_job(
        self,
        *,
        job_id: str,
        initial_state: StoredJobState,
        lease_token: str,
        lease_seconds: int,
        ttl_seconds: int,
    ) -> ClaimDecision:
        raw_res: Any = await self._client.eval(  # type: ignore[misc]
            _LUA_ATOMIC_CLAIM,
            2,
            self._job_key(job_id),
            self._lock_key(job_id),
            initial_state.model_dump_json(),
            lease_token,
            str(lease_seconds),
            str(ttl_seconds),
        )
        outcome: ClaimOutcome = raw_res[0]
        state = StoredJobState.model_validate_json(raw_res[1])
        claimed_token = (
            lease_token if outcome in ("CLAIMED_NEW", "CLAIMED_RECOVERY", "CLAIMED_RETRY") else None
        )
        return ClaimDecision(outcome=outcome, state=state, lease_token=claimed_token)

    async def update_running_state(
        self,
        *,
        job_id: str,
        lease_token: str,
        updated_state: StoredJobState,
        lease_seconds: int,
        ttl_seconds: int,
    ) -> bool:
        updated: Any = await self._client.eval(  # type: ignore[misc]
            _LUA_FENCED_UPDATE,
            2,
            self._job_key(job_id),
            self._lock_key(job_id),
            lease_token,
            updated_state.model_dump_json(),
            str(lease_seconds),
            str(ttl_seconds),
        )
        return int(updated) == 1

    async def fenced_finalize_job(
        self,
        *,
        job_id: str,
        lease_token: str,
        final_state: StoredJobState,
        ttl_seconds: int,
    ) -> bool:
        committed: Any = await self._client.eval(  # type: ignore[misc]
            _LUA_FENCED_FINALIZE,
            2,
            self._job_key(job_id),
            self._lock_key(job_id),
            lease_token,
            final_state.model_dump_json(),
            str(ttl_seconds),
        )
        return int(committed) == 1

    async def get_job(self, job_id: str) -> StoredJobState | None:
        raw = await self._client.get(self._job_key(job_id))
        if raw is None:
            return None
        state = StoredJobState.model_validate_json(raw)
        if state.status in (JobExecutionStatus.QUEUED, JobExecutionStatus.RUNNING):
            pttl_ms = await self._client.pttl(self._lock_key(job_id))
            if pttl_ms <= 0:
                return state.model_copy(update={"lease_owner": None, "lease_expires_at": None})
        return state

    async def close(self) -> None:
        if self._owns_client:
            await self._client.aclose()
