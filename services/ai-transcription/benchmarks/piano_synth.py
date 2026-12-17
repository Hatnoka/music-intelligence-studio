from __future__ import annotations

import io
import math
import wave
from dataclasses import dataclass
from typing import Literal

import numpy as np

PianoTimbre = Literal["acoustic_grand", "bright_upright", "electric_piano"]


@dataclass(frozen=True)
class GroundTruthNote:
    midi_pitch: int
    onset_sec: float
    offset_sec: float
    velocity: int = 84

    @property
    def duration_sec(self) -> float:
        return self.offset_sec - self.onset_sec


def midi_to_hz(midi_pitch: int) -> float:
    return float(440.0 * (2.0 ** ((midi_pitch - 69) / 12.0)))


def synthesize_piano_audio(
    notes: list[GroundTruthNote],
    *,
    duration_sec: float,
    sample_rate: int = 22050,
    timbre: PianoTimbre = "acoustic_grand",
    noise_snr_db: float | None = None,
    seed: int = 42,
) -> np.ndarray:
    """Deterministic physical-acoustic piano synthesizer for commercially clean benchmarking.

    Models authentic piano acoustics from ground-truth MIDI events (NEVER using any ML model):
    - Register-dependent string inharmonicity: f_k = k * f_0 * sqrt(1 + B * k^2)
    - Velocity-dependent spectral brightness & hammer-strike felt transient
    - Register-dependent & partial-dependent exponential decay + damper release envelope
    - Distinct acoustic grand, bright upright, and electric piano (tine) harmonic profiles
    """
    n_samples = max(1, int(round(duration_sec * sample_rate)))
    audio = np.zeros(n_samples, dtype=np.float64)
    rng = np.random.default_rng(seed)
    nyquist = sample_rate * 0.48

    for note in notes:
        start_idx = max(0, int(round(note.onset_sec * sample_rate)))
        # Include short realistic damper release tail (65 ms) after key release
        release_sec = 0.065 if timbre != "electric_piano" else 0.085
        end_idx = min(n_samples, int(round((note.offset_sec + release_sec) * sample_rate)))
        if end_idx <= start_idx:
            continue

        seg_len = end_idx - start_idx
        t = np.arange(seg_len, dtype=np.float64) / sample_rate
        note_dur = max(0.02, note.offset_sec - note.onset_sec)

        f0 = midi_to_hz(note.midi_pitch)
        vel_norm = max(0.08, min(1.0, note.velocity / 127.0))
        # Velocity gain curve (perceptual dynamic scaling)
        gain = 0.10 + 0.50 * (vel_norm**1.35)

        # Register factor: 0.0 at A0 (21) -> 1.0 at C8 (108)
        reg = max(0.0, min(1.0, (note.midi_pitch - 21) / 87.0))

        # Piano string inharmonicity coefficient B (stiffer in bass/extreme treble)
        if timbre == "acoustic_grand":
            inharmonicity = 0.00008 + 0.00035 * (reg**2.2)
            base_decay = 3.8 * (1.0 - 0.72 * reg) + 0.45
            max_partials = 10 if note.midi_pitch < 72 else 6
            brightness = 0.65 + 0.55 * vel_norm
        elif timbre == "bright_upright":
            inharmonicity = 0.00014 + 0.00045 * (reg**2.0)
            base_decay = 2.9 * (1.0 - 0.70 * reg) + 0.35
            max_partials = 12 if note.midi_pitch < 72 else 7
            brightness = 0.85 + 0.60 * vel_norm
        else:  # electric_piano (Rhodes-like tine + warm fundamental)
            inharmonicity = 0.00002
            base_decay = 3.2 * (1.0 - 0.55 * reg) + 0.55
            max_partials = 6
            brightness = 0.45 + 0.50 * vel_norm

        tone = np.zeros(seg_len, dtype=np.float64)
        for k in range(1, max_partials + 1):
            fk = k * f0 * math.sqrt(1.0 + inharmonicity * (k**2))
            if fk >= nyquist:
                break
            if timbre == "electric_piano":
                partial_amp = (1.0 / (k**1.55)) * (brightness ** (k - 1))
                if k == 2:
                    partial_amp *= 0.45
            else:
                partial_amp = (1.0 / (k ** (1.20 - 0.25 * vel_norm))) * (
                    brightness ** (0.45 * (k - 1))
                )
            # Higher partials decay faster than the fundamental
            tau_k = max(0.06, base_decay / (1.0 + 0.55 * (k - 1)))
            phase = rng.uniform(0.0, 0.25)
            tone += partial_amp * np.exp(-t / tau_k) * np.sin(2.0 * math.pi * fk * t + phase)

        # Felt hammer attack transient (sharp 6-12 ms percussive strike)
        attack_ms = 0.005 if vel_norm > 0.6 else 0.010
        attack_env = 1.0 - np.exp(-t / attack_ms)
        hammer_noise_env = np.exp(-t / 0.006) * (0.04 * vel_norm)
        hammer = rng.normal(0.0, 1.0, size=seg_len) * hammer_noise_env

        # Damper release envelope after note_dur
        release_mask = t > note_dur
        damper_env = np.ones(seg_len, dtype=np.float64)
        if np.any(release_mask):
            damper_env[release_mask] = np.exp(-(t[release_mask] - note_dur) / 0.018)

        note_wave = gain * (tone * attack_env + hammer) * damper_env
        audio[start_idx:end_idx] += note_wave

    # Soft headroom normalization without distorting dynamic range across pieces
    peak = float(np.max(np.abs(audio)))
    if peak > 0.90:
        audio = audio * (0.90 / peak)

    if noise_snr_db is not None:
        sig_power = float(np.mean(audio**2))
        if sig_power > 1e-10:
            noise_power = sig_power / (10.0 ** (noise_snr_db / 10.0))
            noise_std = math.sqrt(noise_power)
        else:
            noise_std = 0.002
        audio = audio + rng.normal(0.0, noise_std, size=n_samples)
        audio = np.clip(audio, -0.99, 0.99)

    return audio.astype(np.float32)


def pcm_float_to_wav_bytes(audio: np.ndarray, sample_rate: int = 22050) -> bytes:
    clipped = np.clip(audio, -1.0, 1.0)
    int16 = (clipped * 32767.0).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(int16.tobytes())
    return buf.getvalue()
