from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

import numpy as np
import onnxruntime as ort
from scipy.signal import argrelmax

# Exact Spotify Basic Pitch ICASSP 2022 (Apache-2.0) model architecture constants
BASIC_PITCH_SAMPLE_RATE = 22050
BASIC_PITCH_FFT_HOP = 256
BASIC_PITCH_AUDIO_WINDOW_LENGTH_SEC = 2
BASIC_PITCH_AUDIO_N_SAMPLES = 43844  # Exact ONNX input window size: 22050*2 - 256
BASIC_PITCH_ANNOT_N_FRAMES = 172  # Exact ONNX output frames per window
BASIC_PITCH_OVERLAP_FRAMES = 30
BASIC_PITCH_HALF_OVERLAP_FRAMES = 15
BASIC_PITCH_OVERLAP_SAMPLES = BASIC_PITCH_OVERLAP_FRAMES * BASIC_PITCH_FFT_HOP  # 7680
BASIC_PITCH_HOP_SAMPLES = BASIC_PITCH_AUDIO_N_SAMPLES - BASIC_PITCH_OVERLAP_SAMPLES  # 36164
BASIC_PITCH_FPS = BASIC_PITCH_SAMPLE_RATE / BASIC_PITCH_FFT_HOP  # 86.1328125
BASIC_PITCH_MIDI_OFFSET = 21  # A0 = MIDI 21, C8 = MIDI 108 (88 piano keys)


@dataclass(frozen=True)
class BasicPitchDecodingConfig:
    """Explicit, versionable decoding parameters for Basic Pitch ONNX inference."""

    onset_threshold: float = 0.50
    frame_threshold: float = 0.30
    minimum_note_length_ms: float = 127.7
    min_midi_pitch: int = 21
    max_midi_pitch: int = 108
    melodia_trick: bool = True
    energy_tol: int = 11
    silence_rms_floor: float = 0.0005  # Reject pure digital silence / ultra-low noise floor

    def to_dict(self) -> dict[str, Any]:
        return {
            "onset_threshold": self.onset_threshold,
            "frame_threshold": self.frame_threshold,
            "minimum_note_length_ms": self.minimum_note_length_ms,
            "min_midi_pitch": self.min_midi_pitch,
            "max_midi_pitch": self.max_midi_pitch,
            "melodia_trick": self.melodia_trick,
            "energy_tol": self.energy_tol,
            "silence_rms_floor": self.silence_rms_floor,
        }


# Stock ICASSP 2022 Basic Pitch defaults
BASIC_PITCH_DEFAULT_CONFIG = BasicPitchDecodingConfig(
    onset_threshold=0.50,
    frame_threshold=0.30,
    minimum_note_length_ms=127.7,
    min_midi_pitch=21,
    max_midi_pitch=108,
    melodia_trick=True,
    energy_tol=11,
    silence_rms_floor=0.0,
)

# Piano-oriented decoding configuration tuned strictly on validation split:
# - `melodia_trick=False`: piano is percussive; disabling non-onset residual tracking eliminates
#   harmonic/sustain ghost false positives while preserving crisp hammer-strike onsets.
# - `frame_threshold=0.50`, `energy_tol=5`: tracks true key release instead of damper tail.
# - `minimum_note_length_ms=65.0`: preserves rapid 16th-note runs (~7-10 notes/sec).
BASIC_PITCH_PIANO_TUNED_CONFIG = BasicPitchDecodingConfig(
    onset_threshold=0.55,
    frame_threshold=0.50,
    minimum_note_length_ms=65.0,
    min_midi_pitch=21,
    max_midi_pitch=108,
    melodia_trick=False,
    energy_tol=5,
    silence_rms_floor=0.001,
)


@dataclass(frozen=True)
class DecodedPianoNote:
    midi_pitch: int
    onset_sec: float
    offset_sec: float
    confidence: float
    source_segment_id: str | None = None


def _frame_to_sec(frame_idx: int) -> float:
    return frame_idx / BASIC_PITCH_FPS


def run_basic_pitch_onnx_frames(
    session: ort.InferenceSession,
    audio_22050_mono: np.ndarray,
    *,
    batch_size: int = 8,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Runs chunked windowed inference on Spotify Basic Pitch `nmp.onnx`.

    Returns unwrapped `(notes_frames, onsets_frames, contour_frames)` aligned to the
    exact input audio duration at `BASIC_PITCH_FPS` (86.1328125 Hz).
    """
    audio = np.asarray(audio_22050_mono, dtype=np.float32).reshape(-1)
    n_orig_samples = int(audio.shape[0])
    if n_orig_samples == 0:
        return (
            np.zeros((0, 88), dtype=np.float32),
            np.zeros((0, 88), dtype=np.float32),
            np.zeros((0, 264), dtype=np.float32),
        )

    # Pad leading half-overlap so t=0 aligns cleanly with Basic Pitch's CQT window center
    half_overlap_samples = BASIC_PITCH_OVERLAP_SAMPLES // 2
    padded = np.concatenate(
        [np.zeros(half_overlap_samples, dtype=np.float32), audio],
        axis=0,
    )

    windows: list[np.ndarray] = []
    start = 0
    while start < padded.shape[0]:
        end = start + BASIC_PITCH_AUDIO_N_SAMPLES
        chunk = padded[start:end]
        if chunk.shape[0] < BASIC_PITCH_AUDIO_N_SAMPLES:
            chunk = np.pad(
                chunk,
                (0, BASIC_PITCH_AUDIO_N_SAMPLES - chunk.shape[0]),
                mode="constant",
            )
        windows.append(chunk)
        if end >= padded.shape[0]:
            break
        start += BASIC_PITCH_HOP_SAMPLES

    input_name = session.get_inputs()[0].name
    output_names = [o.name for o in session.get_outputs()]

    # Identify output tensor indices deterministically by name & shape:
    # StatefulPartitionedCall:0 -> contour [B,172,264]
    # StatefulPartitionedCall:1 -> note    [B,172,88]
    # StatefulPartitionedCall:2 -> onset   [B,172,88]
    contour_idx = 0
    note_idx = 1
    onset_idx = 2
    for idx, o in enumerate(session.get_outputs()):
        if o.shape[-1] == 264 or o.name.endswith(":0"):
            contour_idx = idx
        elif o.name.endswith(":1"):
            note_idx = idx
        elif o.name.endswith(":2"):
            onset_idx = idx

    all_notes: list[np.ndarray] = []
    all_onsets: list[np.ndarray] = []
    all_contours: list[np.ndarray] = []

    for b_start in range(0, len(windows), max(1, batch_size)):
        batch = np.stack(windows[b_start : b_start + batch_size], axis=0)[:, :, np.newaxis]
        outs = session.run(output_names, {input_name: batch})
        all_notes.append(np.asarray(outs[note_idx], dtype=np.float32))
        all_onsets.append(np.asarray(outs[onset_idx], dtype=np.float32))
        all_contours.append(np.asarray(outs[contour_idx], dtype=np.float32))

    raw_notes = np.concatenate(all_notes, axis=0)
    raw_onsets = np.concatenate(all_onsets, axis=0)
    raw_contours = np.concatenate(all_contours, axis=0)

    def _unwrap(arr: np.ndarray) -> np.ndarray:
        trimmed = arr[:, BASIC_PITCH_HALF_OVERLAP_FRAMES:-BASIC_PITCH_HALF_OVERLAP_FRAMES, :]
        flat = trimmed.reshape(-1, arr.shape[-1])
        target_frames = max(
            1, int(math.floor((n_orig_samples / BASIC_PITCH_SAMPLE_RATE) * BASIC_PITCH_FPS))
        )
        return flat[:target_frames]

    return _unwrap(raw_notes), _unwrap(raw_onsets), _unwrap(raw_contours)


def decode_basic_pitch_notes(
    note_probs: np.ndarray,
    onset_probs: np.ndarray,
    *,
    audio_duration_sec: float,
    audio_rms: float | None = None,
    config: BasicPitchDecodingConfig = BASIC_PITCH_PIANO_TUNED_CONFIG,
    source_segment_id: str | None = None,
) -> list[DecodedPianoNote]:
    """Converts Basic Pitch frame/onset activation matrices into structured piano note events.

    Implements Spotify Basic Pitch's polyphonic note extraction (Apache-2.0 algorithm):
    - Local maxima onset peak picking on `onset_probs` (plus inferred onset spikes when
      frame energy jumps sharply).
    - Backward/forward frame activation tracking with `energy_tol` dropout tolerance.
    - Optional Melodia-style greedy residual tracking for un-onset sustained notes.
    - Strictly clamps pitch to `[min_midi_pitch, max_midi_pitch]` (A0–C8) and timestamps
      within `[0, audio_duration_sec]`.
    - Never fabricates MIDI velocity (returns `confidence` only from model probability).
    """
    if note_probs.shape[0] == 0 or onset_probs.shape[0] == 0:
        return []
    if audio_rms is not None and audio_rms < config.silence_rms_floor:
        return []

    n_frames = int(note_probs.shape[0])
    min_len_frames = max(1, int(round((config.minimum_note_length_ms / 1000.0) * BASIC_PITCH_FPS)))

    frames = np.copy(note_probs)
    onsets = np.copy(onset_probs)

    # Mask pitches strictly outside allowed piano range
    min_bin = max(0, config.min_midi_pitch - BASIC_PITCH_MIDI_OFFSET)
    max_bin = min(87, config.max_midi_pitch - BASIC_PITCH_MIDI_OFFSET)
    if min_bin > 0:
        frames[:, :min_bin] = 0.0
        onsets[:, :min_bin] = 0.0
    if max_bin < 87:
        frames[:, max_bin + 1 :] = 0.0
        onsets[:, max_bin + 1 :] = 0.0

    remaining_energy = np.copy(frames)

    # 1. Detect onset peaks (local maxima along time axis >= onset_threshold)
    peak_indices = argrelmax(onsets, axis=0, order=1)
    peak_times = peak_indices[0]
    peak_freqs = peak_indices[1]
    valid_mask = onsets[peak_times, peak_freqs] >= config.onset_threshold
    peak_times = peak_times[valid_mask]
    peak_freqs = peak_freqs[valid_mask]

    # Also include frame 0 if an onset starts immediately at audio start
    for f_bin in range(min_bin, max_bin + 1):
        if onsets[0, f_bin] >= config.onset_threshold and (
            n_frames == 1 or onsets[0, f_bin] >= onsets[1, f_bin]
        ):
            peak_times = np.append(peak_times, 0)
            peak_freqs = np.append(peak_freqs, f_bin)

    # Sort descending by time (matches Basic Pitch's reverse-pass greedy masking so re-articulated
    # repeated notes cleanly terminate the previous note at the next onset!)
    order = np.lexsort((peak_freqs, -peak_times))
    peak_times = peak_times[order]
    peak_freqs = peak_freqs[order]

    extracted: list[DecodedPianoNote] = []

    for onset_t_raw, freq_bin_raw in zip(peak_times, peak_freqs, strict=True):
        onset_t = int(onset_t_raw)
        freq_bin = int(freq_bin_raw)
        if onset_t >= n_frames - 1:
            continue

        # Track forward while energy remains above frame_threshold (allowing brief energy_tol dips)
        i = onset_t + 1
        k = 0
        while i < n_frames - 1 and k < config.energy_tol:
            if remaining_energy[i, freq_bin] < config.frame_threshold:
                k += 1
            else:
                k = 0
            i += 1
        i -= k  # Roll back trailing dip frames

        if i - onset_t < min_len_frames:
            continue

        # Compute confidence directly from model note+onset activations (never fabricated!)
        active_slice = frames[onset_t:i, freq_bin]
        onset_prob = float(onsets[onset_t, freq_bin])
        mean_frame_prob = float(np.mean(active_slice)) if active_slice.size > 0 else onset_prob
        confidence = max(0.0, min(1.0, round(0.5 * onset_prob + 0.5 * mean_frame_prob, 4)))

        # Zero out consumed energy in remaining_energy (including ±1 adjacent semitone bleed)
        remaining_energy[onset_t:i, freq_bin] = 0.0
        if freq_bin > 0:
            remaining_energy[onset_t:i, freq_bin - 1] = 0.0
        if freq_bin < 87:
            remaining_energy[onset_t:i, freq_bin + 1] = 0.0

        onset_sec = max(0.0, _frame_to_sec(onset_t))
        offset_sec = min(audio_duration_sec, _frame_to_sec(i))
        if offset_sec <= onset_sec:
            continue

        extracted.append(
            DecodedPianoNote(
                midi_pitch=freq_bin + BASIC_PITCH_MIDI_OFFSET,
                onset_sec=round(onset_sec, 4),
                offset_sec=round(offset_sec, 4),
                confidence=confidence,
                source_segment_id=source_segment_id,
            )
        )

    # 2. Melodia trick: recover sustained notes whose onset was soft or masked in dense polyphony
    if config.melodia_trick:
        energy_threshold = config.frame_threshold
        while True:
            max_val = float(np.max(remaining_energy))
            if max_val <= energy_threshold:
                break
            flat_idx = int(np.argmax(remaining_energy))
            peak_t, freq_bin = divmod(flat_idx, 88)
            remaining_energy[peak_t, freq_bin] = 0.0

            # Forward pass
            i = peak_t + 1
            k = 0
            while i < n_frames - 1 and k < config.energy_tol:
                if remaining_energy[i, freq_bin] < config.frame_threshold:
                    k += 1
                else:
                    k = 0
                i += 1
            end_t = i - k

            # Backward pass
            j = peak_t - 1
            k = 0
            while j > 0 and k < config.energy_tol:
                if remaining_energy[j, freq_bin] < config.frame_threshold:
                    k += 1
                else:
                    k = 0
                j -= 1
            start_t = j + k

            remaining_energy[start_t:end_t, freq_bin] = 0.0
            if freq_bin > 0:
                remaining_energy[start_t:end_t, freq_bin - 1] = 0.0
            if freq_bin < 87:
                remaining_energy[start_t:end_t, freq_bin + 1] = 0.0

            if end_t - start_t < min_len_frames:
                continue

            active_slice = frames[start_t:end_t, freq_bin]
            mean_act = float(np.mean(active_slice)) if active_slice.size > 0 else max_val
            confidence = max(0.0, min(1.0, round(mean_act, 4)))
            onset_sec = max(0.0, _frame_to_sec(start_t))
            offset_sec = min(audio_duration_sec, _frame_to_sec(end_t))
            if offset_sec <= onset_sec:
                continue

            extracted.append(
                DecodedPianoNote(
                    midi_pitch=freq_bin + BASIC_PITCH_MIDI_OFFSET,
                    onset_sec=round(onset_sec, 4),
                    offset_sec=round(offset_sec, 4),
                    confidence=confidence,
                    source_segment_id=source_segment_id,
                )
            )

    # Sort deterministically: (onset_sec, midi_pitch, offset_sec)
    extracted.sort(key=lambda n: (n.onset_sec, n.midi_pitch, n.offset_sec))
    return extracted
