from __future__ import annotations

import math
from datetime import datetime
from typing import Any, Final, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.schemas.capabilities import InstrumentType

CANONICAL_RESULT_SCHEMA_VERSION: Final[Literal["1.0.0"]] = "1.0.0"
CANONICAL_TIME_UNIT: Final[Literal["milliseconds"]] = "milliseconds"


def _ensure_finite(value: float, field_name: str) -> float:
    if not math.isfinite(value):
        raise ValueError(f"{field_name} must be a finite number (NaN/Infinity rejected).")
    return value


class NoteEvent(BaseModel):
    """Provider-independent musical note event using milliseconds as canonical time unit.

    `velocity` and `confidence` are explicitly nullable (`None`) when a provider does not
    produce them — providers MUST NEVER fabricate synthetic velocity or confidence values.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    note_id: str | None = Field(
        default=None,
        min_length=1,
        max_length=64,
        description="Deterministic stable note identifier within a transcription result.",
    )
    onset_ms: float = Field(ge=0.0, description="Note onset time in milliseconds (>= 0).")
    offset_ms: float = Field(gt=0.0, description="Note offset time in milliseconds (> onset_ms).")
    onset_seconds: float | None = Field(default=None, ge=0.0)
    offset_seconds: float | None = Field(default=None, gt=0.0)
    duration_seconds: float | None = Field(default=None, gt=0.0)
    midi_pitch: int = Field(ge=0, le=127, description="Standard MIDI note number (0-127).")
    velocity: int | None = Field(
        default=None,
        ge=1,
        le=127,
        description="MIDI velocity (1-127) when estimated by provider; None if unavailable.",
    )
    confidence: float | None = Field(
        default=None,
        ge=0.0,
        le=1.0,
        description="Model confidence score (0.0-1.0) when available; None if unavailable.",
    )
    source_segment_id: str | None = Field(
        default=None,
        min_length=1,
        max_length=128,
        description="Segment provenance identifier when produced via segmented inference.",
    )
    hand: Literal["left", "right"] | None = Field(
        default=None,
        description="Piano hand assignment when hand separation is supported; None otherwise.",
    )
    staff: int | None = Field(default=None, ge=1, le=2)

    @field_validator("onset_ms", "offset_ms")
    @classmethod
    def _check_finite_times(cls, v: float, info: object) -> float:
        return _ensure_finite(v, str(getattr(info, "field_name", "timestamp")))

    @field_validator("onset_seconds", "offset_seconds", "duration_seconds")
    @classmethod
    def _check_finite_optional_seconds(cls, v: float | None, info: object) -> float | None:
        if v is not None:
            _ensure_finite(v, str(getattr(info, "field_name", "timestamp_seconds")))
        return v

    @field_validator("confidence")
    @classmethod
    def _check_finite_confidence(cls, v: float | None) -> float | None:
        if v is not None:
            _ensure_finite(v, "confidence")
        return v

    @model_validator(mode="after")
    def _validate_temporal_order(self) -> NoteEvent:
        if self.offset_ms <= self.onset_ms:
            raise ValueError(
                f"offset_ms ({self.offset_ms}) must be strictly greater than "
                f"onset_ms ({self.onset_ms})."
            )
        return self

    @property
    def duration_ms(self) -> float:
        return self.offset_ms - self.onset_ms


class PedalEvent(BaseModel):
    """Canonical piano pedal control event in milliseconds."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    pedal_type: Literal["sustain", "soft", "sostenuto"] = "sustain"
    onset_ms: float = Field(ge=0.0)
    offset_ms: float = Field(gt=0.0)
    value: int = Field(default=127, ge=0, le=127)

    @field_validator("onset_ms", "offset_ms")
    @classmethod
    def _check_finite(cls, v: float, info: object) -> float:
        return _ensure_finite(v, str(getattr(info, "field_name", "timestamp")))

    @model_validator(mode="after")
    def _validate_range(self) -> PedalEvent:
        if self.offset_ms <= self.onset_ms:
            raise ValueError("Pedal offset_ms must be strictly greater than onset_ms.")
        return self


class TranscriptionTrack(BaseModel):
    """Logical instrument track compatible with future Music IR Track mapping."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    track_index: int = Field(ge=0, le=127)
    name: str = Field(min_length=1, max_length=120)
    instrument: InstrumentType
    notes: list[NoteEvent] = Field(default_factory=list)
    pedal_events: list[PedalEvent] = Field(default_factory=list)


class ProcessingMetadata(BaseModel):
    """Reproducible inference execution telemetry returned with every transcription result."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    inference_duration_ms: float = Field(ge=0.0)
    queue_wait_ms: float = Field(default=0.0, ge=0.0)
    device: Literal["cpu", "cuda", "mps", "mock"]
    audio_sha256: str = Field(pattern=r"^[a-fA-F0-9]{64}$")
    is_mock_output: bool = False
    preprocessing_profile_id: str | None = Field(default=None, max_length=64)
    preprocessing_profile_version: str | None = Field(default=None, max_length=32)
    source_audio_sha256: str | None = Field(default=None, pattern=r"^[a-fA-F0-9]{64}$")
    processed_audio_sha256: str | None = Field(default=None, pattern=r"^[a-fA-F0-9]{64}$")
    inference_parameters: dict[str, Any] = Field(default_factory=dict)
    peak_ram_mb: float | None = Field(default=None, ge=0.0)
    real_time_factor: float | None = Field(default=None, ge=0.0)
    segment_count: int = Field(default=0, ge=0)
    created_at: datetime | None = None

    @field_validator("inference_duration_ms", "queue_wait_ms")
    @classmethod
    def _check_finite(cls, v: float, info: object) -> float:
        return _ensure_finite(v, str(getattr(info, "field_name", "duration")))

    @field_validator("peak_ram_mb", "real_time_factor")
    @classmethod
    def _check_finite_optional_metrics(cls, v: float | None, info: object) -> float | None:
        if v is not None:
            _ensure_finite(v, str(getattr(info, "field_name", "metric")))
        return v


class TranscriptionResult(BaseModel):
    """Canonical, provider-independent transcription result contract (v1.0.0).

    All timestamps are expressed in milliseconds (`time_unit == 'milliseconds'`).
    Designed for deterministic downstream normalization into Music IR without coupling
    the NestJS API or future editor to any ML provider.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    result_schema_version: Literal["1.0.0"] = CANONICAL_RESULT_SCHEMA_VERSION
    time_unit: Literal["milliseconds"] = CANONICAL_TIME_UNIT
    job_id: str = Field(min_length=1, max_length=128)
    correlation_id: str = Field(min_length=1, max_length=128)
    provider_id: str = Field(min_length=1, max_length=64)
    model_id: str = Field(min_length=1, max_length=64)
    model_version: str = Field(min_length=1, max_length=64)
    audio_duration_ms: float = Field(gt=0.0)
    sample_rate_hz: int = Field(ge=8000, le=384000)
    channels: int = Field(ge=1, le=16)
    instrument: InstrumentType
    tracks: list[TranscriptionTrack] = Field(min_length=1)
    processing_metadata: ProcessingMetadata
    warnings: list[str] = Field(default_factory=list)

    @field_validator("audio_duration_ms")
    @classmethod
    def _check_finite_audio_duration(cls, v: float) -> float:
        return _ensure_finite(v, "audio_duration_ms")

    @model_validator(mode="after")
    def _validate_tracks_and_bounds(self) -> TranscriptionResult:
        seen_indices: set[int] = set()
        # Allow a tiny floating-point rounding tolerance (50ms) past reported container duration
        max_timestamp_ms = self.audio_duration_ms + 50.0
        max_offset_ms = self.audio_duration_ms + 150.0
        for track in self.tracks:
            if track.track_index in seen_indices:
                raise ValueError(f"Duplicate track_index detected: {track.track_index}.")
            seen_indices.add(track.track_index)
            prev_onset = -1.0
            for note in track.notes:
                if note.onset_ms > max_timestamp_ms:
                    raise ValueError(
                        f"Note onset_ms ({note.onset_ms}) exceeds "
                        f"audio_duration_ms ({self.audio_duration_ms})."
                    )
                if note.offset_ms > max_offset_ms:
                    raise ValueError(
                        f"Note offset_ms ({note.offset_ms}) exceeds "
                        f"audio_duration_ms ({self.audio_duration_ms}) + tolerance."
                    )
                if note.onset_ms + 1e-6 < prev_onset:
                    raise ValueError("Note events must be sorted deterministically by onset_ms.")
                prev_onset = note.onset_ms
        return self
