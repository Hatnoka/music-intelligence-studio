from __future__ import annotations

from enum import StrEnum

from pydantic import BaseModel, ConfigDict, Field, model_validator


class InstrumentType(StrEnum):
    PIANO = "piano"
    GUITAR = "guitar"
    VOCALS = "vocals"
    DRUMS = "drums"
    BASS = "bass"
    STRINGS = "strings"
    OTHER = "other"


class AudioFormat(StrEnum):
    WAV = "wav"
    MP3 = "mp3"
    FLAC = "flac"
    M4A = "m4a"
    AAC = "aac"
    OGG = "ogg"


class PianoCapabilities(BaseModel):
    """Explicit, machine-readable piano capability dimensions.

    Providers MUST declare False for any capability not demonstrably implemented and verified.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    note_detection: bool = False
    note_timing: bool = False
    note_duration: bool = False
    velocity_estimation: bool = False
    sustain_pedal_detection: bool = False
    hand_separation: bool = False


class ProviderCapabilities(BaseModel):
    """Machine-readable provider capability manifest across instruments and hardware constraints."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    supported_instruments: tuple[InstrumentType, ...] = Field(min_length=1)
    monophonic: bool
    polyphonic: bool
    note_onset_detection: bool
    note_offset_detection: bool
    pitch_estimation: bool
    velocity_estimation: bool
    sustain_pedal_support: bool
    multi_channel_audio: bool
    min_sample_rate_hz: int = Field(ge=8000, le=384000)
    max_sample_rate_hz: int = Field(ge=8000, le=384000)
    max_duration_sec: float = Field(gt=0.0, le=7200.0)
    max_file_size_bytes: int = Field(gt=0)
    supported_input_formats: tuple[AudioFormat, ...] = Field(min_length=1)
    gpu_required: bool
    gpu_supported: bool
    cpu_supported: bool
    piano: PianoCapabilities | None = None

    @model_validator(mode="after")
    def _validate_consistency(self) -> ProviderCapabilities:
        if self.min_sample_rate_hz > self.max_sample_rate_hz:
            raise ValueError("min_sample_rate_hz must be <= max_sample_rate_hz.")
        if not self.cpu_supported and not self.gpu_supported:
            raise ValueError("Provider must support at least CPU or GPU execution.")
        if self.gpu_required and not self.gpu_supported:
            raise ValueError("gpu_required=True requires gpu_supported=True.")
        if InstrumentType.PIANO in self.supported_instruments and self.piano is None:
            raise ValueError("Providers supporting piano must declare explicit PianoCapabilities.")
        if self.piano is not None:
            if self.piano.sustain_pedal_detection and not self.sustain_pedal_support:
                raise ValueError(
                    "piano.sustain_pedal_detection=True requires sustain_pedal_support=True."
                )
            if self.piano.velocity_estimation and not self.velocity_estimation:
                raise ValueError(
                    "piano.velocity_estimation=True requires velocity_estimation=True."
                )
        return self
