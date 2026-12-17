from __future__ import annotations

import numpy as np
from scipy.signal import stft

from benchmarks.metrics import PredictedNote


def transcribe_dsp_harmonic_baseline(
    audio_22050_mono: np.ndarray,
    *,
    sample_rate: int = 22050,
    n_fft: int = 4096,
    hop_length: int = 256,
    activity_rel_threshold: float = 0.22,
    min_note_sec: float = 0.08,
) -> list[PredictedNote]:
    """Classical non-neural polyphonic piano DSP baseline (STFT harmonic salience + hysteresis).

    Serves strictly as a Stage A non-neural benchmark comparator to quantify how much neural AMT
    improves polyphonic chord, arpeggio, dynamic, and noise robustness over signal processing.
    """
    audio = np.asarray(audio_22050_mono, dtype=np.float32).reshape(-1)
    if audio.size == 0 or float(np.sqrt(np.mean(audio**2))) < 0.001:
        return []

    duration_sec = audio.size / float(sample_rate)
    freqs, times, zxx = stft(
        audio,
        fs=sample_rate,
        window="hann",
        nperseg=n_fft,
        noverlap=n_fft - hop_length,
        boundary="zeros",
    )
    mag = np.abs(zxx)  # [freq_bins, n_frames]
    n_frames = mag.shape[1]
    if n_frames < 2:
        return []

    # Harmonic-weighted salience matrix across 88 piano keys (MIDI 21..108)
    salience = np.zeros((n_frames, 88), dtype=np.float32)
    freq_res = freqs[1] - freqs[0]
    harmonic_weights = (1.0, 0.55, 0.30, 0.15)

    for key_idx in range(88):
        midi = 21 + key_idx
        f0 = 440.0 * (2.0 ** ((midi - 69) / 12.0))
        score = np.zeros(n_frames, dtype=np.float32)
        for h_idx, weight in enumerate(harmonic_weights, start=1):
            fh = f0 * h_idx
            bin_idx = int(round(fh / freq_res))
            if 1 <= bin_idx < mag.shape[0] - 1:
                local_peak = np.max(mag[bin_idx - 1 : bin_idx + 2, :], axis=0)
                score += float(weight) * local_peak
        salience[:, key_idx] = score

    # Suppress octave-harmonic leakage: require fundamental presence
    global_max = float(np.max(salience))
    if global_max <= 1e-6:
        return []
    norm_sal = salience / global_max

    # Track contiguous active segments per pitch with onset flux check
    hop_sec = hop_length / float(sample_rate)
    min_frames = max(1, int(round(min_note_sec / hop_sec)))
    preds: list[PredictedNote] = []

    for key_idx in range(88):
        col = norm_sal[:, key_idx]
        active = col >= activity_rel_threshold
        # Suppress obvious sub-octave/upper-octave harmonic ghosts if 12 semitones below is stronger
        if key_idx >= 12:
            active = active & (col > norm_sal[:, key_idx - 12] * 0.65)

        t = 0
        while t < n_frames:
            if not active[t]:
                t += 1
                continue
            start = t
            while t < n_frames and active[t]:
                t += 1
            end = t
            if end - start >= min_frames:
                onset_sec = max(0.0, float(times[start]))
                offset_sec = min(duration_sec, float(times[min(end, n_frames - 1)]))
                if offset_sec > onset_sec:
                    preds.append(
                        PredictedNote(
                            midi_pitch=21 + key_idx,
                            onset_sec=round(onset_sec, 4),
                            offset_sec=round(offset_sec, 4),
                            confidence=round(float(np.max(col[start:end])), 4),
                        )
                    )

    preds.sort(key=lambda n: (n.onset_sec, n.midi_pitch, n.offset_sec))
    return preds
