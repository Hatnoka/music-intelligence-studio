from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.schemas.capabilities import InstrumentType
from app.schemas.result import (
    NoteEvent,
    ProcessingMetadata,
    TranscriptionResult,
    TranscriptionTrack,
)


def _valid_result_dict() -> dict[str, object]:
    return {
        "result_schema_version": "1.0.0",
        "time_unit": "milliseconds",
        "job_id": "job-val-1",
        "correlation_id": "corr-val-1",
        "provider_id": "mock_deterministic",
        "model_id": "mock-piano-v1",
        "model_version": "1.0.0",
        "audio_duration_ms": 2000.0,
        "sample_rate_hz": 44100,
        "channels": 1,
        "instrument": "piano",
        "tracks": [
            {
                "track_index": 0,
                "name": "Piano",
                "instrument": "piano",
                "notes": [
                    {
                        "onset_ms": 0.0,
                        "offset_ms": 500.0,
                        "midi_pitch": 60,
                        "velocity": 85,
                        "confidence": None,
                        "hand": None,
                        "staff": None,
                    }
                ],
                "pedal_events": [],
            }
        ],
        "processing_metadata": {
            "inference_duration_ms": 12.5,
            "queue_wait_ms": 1.2,
            "device": "mock",
            "audio_sha256": "b" * 64,
            "is_mock_output": True,
        },
        "warnings": [],
    }


def test_valid_piano_notes_and_explicit_none_confidence_and_velocity() -> None:
    payload = _valid_result_dict()
    result = TranscriptionResult.model_validate(payload)
    assert result.instrument == InstrumentType.PIANO
    note = result.tracks[0].notes[0]
    assert note.midi_pitch == 60
    assert note.confidence is None  # Explicitly unavailable, not invented
    assert note.duration_ms == 500.0

    # Also allow velocity=None when provider does not estimate velocity
    no_vel = NoteEvent(
        onset_ms=10.0, offset_ms=100.0, midi_pitch=64, velocity=None, confidence=None
    )
    assert no_vel.velocity is None
    assert no_vel.confidence is None


@pytest.mark.parametrize("bad_pitch", [-1, 128, 999])
def test_invalid_midi_pitch_rejected(bad_pitch: int) -> None:
    with pytest.raises(ValidationError):
        NoteEvent(onset_ms=0.0, offset_ms=100.0, midi_pitch=bad_pitch)


def test_negative_onset_and_offset_before_onset_rejected() -> None:
    with pytest.raises(ValidationError):
        NoteEvent(onset_ms=-1.0, offset_ms=100.0, midi_pitch=60)

    with pytest.raises(ValidationError):
        NoteEvent(onset_ms=200.0, offset_ms=150.0, midi_pitch=60)

    with pytest.raises(ValidationError):
        NoteEvent(onset_ms=200.0, offset_ms=200.0, midi_pitch=60)


@pytest.mark.parametrize("bad_float", [float("nan"), float("inf"), float("-inf")])
def test_nan_and_infinity_rejected(bad_float: float) -> None:
    with pytest.raises(ValidationError):
        NoteEvent(onset_ms=bad_float, offset_ms=100.0, midi_pitch=60)

    with pytest.raises(ValidationError):
        NoteEvent(onset_ms=0.0, offset_ms=100.0, midi_pitch=60, confidence=bad_float)

    with pytest.raises(ValidationError):
        ProcessingMetadata(
            inference_duration_ms=bad_float,
            queue_wait_ms=0.0,
            device="cpu",
            audio_sha256="c" * 64,
        )


def test_missing_required_fields_and_unsupported_instrument_rejected() -> None:
    missing = _valid_result_dict()
    del missing["job_id"]
    with pytest.raises(ValidationError):
        TranscriptionResult.model_validate(missing)

    bad_inst = _valid_result_dict()
    bad_inst["instrument"] = "theremin_invalid"
    with pytest.raises(ValidationError):
        TranscriptionResult.model_validate(bad_inst)

    # Empty tracks rejected
    no_tracks = _valid_result_dict()
    no_tracks["tracks"] = []
    with pytest.raises(ValidationError):
        TranscriptionResult.model_validate(no_tracks)

    # Duplicate track_index rejected
    dup_tracks = _valid_result_dict()
    dup_tracks["tracks"] = [
        TranscriptionTrack(track_index=0, name="T1", instrument=InstrumentType.PIANO),
        TranscriptionTrack(track_index=0, name="T2", instrument=InstrumentType.PIANO),
    ]
    with pytest.raises(ValidationError):
        TranscriptionResult.model_validate(dup_tracks)
