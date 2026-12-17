from __future__ import annotations

from app.preprocessing.schemas import (
    PreprocessingError,
    PreprocessingErrorCode,
    PreprocessingPipelineException,
    PreprocessingProfile,
)


class PreprocessingProfileRegistry:
    """Explicit registry of versioned, reproducible audio preprocessing profiles.

    Strictly decoupled from ML model providers so piano transcription models can be
    swapped or benchmarked independently against standardized preprocessed PCM inputs.
    """

    def __init__(self) -> None:
        self._profiles: dict[tuple[str, str], PreprocessingProfile] = {}

    def register(self, profile: PreprocessingProfile) -> None:
        key = (profile.profile_id, profile.profile_version)
        if key in self._profiles:
            raise ValueError(
                f"Duplicate preprocessing profile {profile.profile_id}@{profile.profile_version}"
            )
        self._profiles[key] = profile

    def list_profiles(self) -> list[PreprocessingProfile]:
        return list(self._profiles.values())

    def resolve(
        self,
        profile_id: str | None = None,
        profile_version: str | None = None,
    ) -> PreprocessingProfile:
        if profile_id is None:
            defaults = [p for p in self._profiles.values() if p.is_default]
            if defaults:
                return defaults[0]
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.PROFILE_NOT_FOUND,
                    message="No default audio preprocessing profile is registered.",
                    retryable=False,
                )
            )

        if profile_version is not None:
            found = self._profiles.get((profile_id, profile_version))
            if found is not None:
                return found
            raise PreprocessingPipelineException(
                PreprocessingError(
                    error_code=PreprocessingErrorCode.PROFILE_NOT_FOUND,
                    message=f"Preprocessing profile '{profile_id}@{profile_version}' not found.",
                    retryable=False,
                )
            )

        matches = [p for p in self._profiles.values() if p.profile_id == profile_id]
        if matches:
            matches.sort(key=lambda p: p.profile_version, reverse=True)
            return matches[0]

        raise PreprocessingPipelineException(
            PreprocessingError(
                error_code=PreprocessingErrorCode.PROFILE_NOT_FOUND,
                message=f"Preprocessing profile '{profile_id}' not found.",
                retryable=False,
            )
        )


def build_default_profile_registry() -> PreprocessingProfileRegistry:
    registry = PreprocessingProfileRegistry()
    registry.register(
        PreprocessingProfile(
            profile_id="piano_transcription_v1",
            profile_version="1.0.0",
            display_name="Piano Transcription Standard Mono (22.05 kHz PCM16)",
            description=(
                "Deterministic 22.05 kHz 16-bit PCM mono WAV normalization for piano "
                "transcription. Preserves all musical silence and dynamics without denoise."
            ),
            target_sample_rate_hz=22050,
            target_channels=1,
            max_segment_duration_sec=300.0,
            segment_overlap_sec=0.0,
            max_file_size_bytes=104_857_600,
            max_duration_sec=1800.0,
            min_sample_rate_hz=8000,
            max_sample_rate_hz=192000,
            is_default=True,
        )
    )
    registry.register(
        PreprocessingProfile(
            profile_id="piano_high_res_v1",
            profile_version="1.0.0",
            display_name="Piano High-Resolution Mono (44.1 kHz PCM16)",
            description=(
                "Deterministic 44.1 kHz 16-bit PCM mono WAV normalization for high-resolution "
                "onset/pedal piano models. Preserves silence and full harmonic bandwidth."
            ),
            target_sample_rate_hz=44100,
            target_channels=1,
            max_segment_duration_sec=300.0,
            segment_overlap_sec=0.0,
            max_file_size_bytes=104_857_600,
            max_duration_sec=1800.0,
            min_sample_rate_hz=8000,
            max_sample_rate_hz=192000,
            is_default=False,
        )
    )
    registry.register(
        PreprocessingProfile(
            profile_id="piano_stereo_v1",
            profile_version="1.0.0",
            display_name="Piano Stereo Preservation (44.1 kHz 2ch PCM16)",
            description=(
                "Deterministic 44.1 kHz 16-bit PCM stereo WAV normalization preserving stereo "
                "microphone spatial cues without silence trimming or denoise."
            ),
            target_sample_rate_hz=44100,
            target_channels=2,
            max_segment_duration_sec=300.0,
            segment_overlap_sec=0.0,
            max_file_size_bytes=104_857_600,
            max_duration_sec=1800.0,
            min_sample_rate_hz=8000,
            max_sample_rate_hz=192000,
            is_default=False,
        )
    )
    return registry
