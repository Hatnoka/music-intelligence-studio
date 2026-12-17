from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from scipy.optimize import linear_sum_assignment

from benchmarks.piano_synth import GroundTruthNote

# Explicitly published MIREX-standard matching tolerances
ONSET_TOLERANCE_SEC = 0.050  # ±50 ms
OFFSET_MIN_TOLERANCE_SEC = 0.050  # ±50 ms minimum
OFFSET_RATIO_TOLERANCE = 0.20  # or 20% of reference duration (whichever is larger)
FRAME_HOP_SEC = 0.010  # 10 ms frame evaluation grid


@dataclass(frozen=True)
class PredictedNote:
    midi_pitch: int
    onset_sec: float
    offset_sec: float
    confidence: float | None = None


@dataclass(frozen=True)
class EvaluationMetrics:
    ref_count: int
    pred_count: int
    # Note-level (pitch + onset + offset)
    note_tp: int
    note_precision: float
    note_recall: float
    note_f1: float
    # Onset-level (pitch + onset within ±50ms)
    onset_tp: int
    onset_precision: float
    onset_recall: float
    onset_f1: float
    # Offset / duration accuracy on onset-matched notes
    offset_match_rate: float
    mean_abs_onset_err_ms: float | None
    mean_abs_offset_err_ms: float | None
    mean_duration_iou: float | None
    # Pitch accuracy (ignoring octave errors check)
    pitch_accuracy: float
    octave_error_count: int
    # Frame-level (10ms grid, 88 piano keys)
    frame_precision: float
    frame_recall: float
    frame_f1: float


def _prf(tp: int, pred: int, ref: int) -> tuple[float, float, float]:
    if ref == 0 and pred == 0:
        return 1.0, 1.0, 1.0
    precision = tp / pred if pred > 0 else 0.0
    recall = tp / ref if ref > 0 else 0.0
    f1 = (2.0 * precision * recall / (precision + recall)) if (precision + recall) > 0 else 0.0
    return round(precision, 4), round(recall, 4), round(f1, 4)


def _match_notes_bipartite(
    refs: list[GroundTruthNote],
    preds: list[PredictedNote],
    *,
    require_offset: bool,
) -> list[tuple[int, int]]:
    """Optimal 1-to-1 bipartite matching per MIREX note transcription protocol."""
    if not refs or not preds:
        return []

    n_ref = len(refs)
    n_pred = len(preds)
    big_cost = 1e6
    cost = np.full((n_ref, n_pred), big_cost, dtype=np.float64)

    for i, r in enumerate(refs):
        offset_tol = max(OFFSET_MIN_TOLERANCE_SEC, OFFSET_RATIO_TOLERANCE * r.duration_sec)
        for j, p in enumerate(preds):
            if r.midi_pitch != p.midi_pitch:
                continue
            onset_err = abs(r.onset_sec - p.onset_sec)
            if onset_err > ONSET_TOLERANCE_SEC:
                continue
            offset_err = abs(r.offset_sec - p.offset_sec)
            if require_offset and offset_err > offset_tol:
                continue
            cost[i, j] = onset_err + (0.25 * offset_err if require_offset else 0.0)

    row_ind, col_ind = linear_sum_assignment(cost)
    matches: list[tuple[int, int]] = []
    for r_idx, c_idx in zip(row_ind, col_ind, strict=True):
        if cost[r_idx, c_idx] < big_cost * 0.5:
            matches.append((int(r_idx), int(c_idx)))
    return matches


def _compute_frame_metrics(
    refs: list[GroundTruthNote],
    preds: list[PredictedNote],
    duration_sec: float,
) -> tuple[float, float, float]:
    n_frames = max(1, int(round(duration_sec / FRAME_HOP_SEC)))
    ref_roll = np.zeros((n_frames, 88), dtype=bool)
    pred_roll = np.zeros((n_frames, 88), dtype=bool)

    for r in refs:
        if 21 <= r.midi_pitch <= 108:
            s = max(0, int(round(r.onset_sec / FRAME_HOP_SEC)))
            e = min(n_frames, max(s + 1, int(round(r.offset_sec / FRAME_HOP_SEC))))
            ref_roll[s:e, r.midi_pitch - 21] = True

    for p in preds:
        if 21 <= p.midi_pitch <= 108:
            s = max(0, int(round(p.onset_sec / FRAME_HOP_SEC)))
            e = min(n_frames, max(s + 1, int(round(p.offset_sec / FRAME_HOP_SEC))))
            pred_roll[s:e, p.midi_pitch - 21] = True

    tp = int(np.sum(ref_roll & pred_roll))
    pred_pos = int(np.sum(pred_roll))
    ref_pos = int(np.sum(ref_roll))
    return _prf(tp, pred_pos, ref_pos)


def evaluate_transcription(
    refs: list[GroundTruthNote],
    preds: list[PredictedNote],
    *,
    duration_sec: float,
) -> EvaluationMetrics:
    onset_matches = _match_notes_bipartite(refs, preds, require_offset=False)
    note_matches = _match_notes_bipartite(refs, preds, require_offset=True)

    n_p, n_r, n_f1 = _prf(len(note_matches), len(preds), len(refs))
    o_p, o_r, o_f1 = _prf(len(onset_matches), len(preds), len(refs))

    onset_errs: list[float] = []
    offset_errs: list[float] = []
    ious: list[float] = []
    offset_within_tol = 0

    matched_pred_indices = {j for _, j in onset_matches}
    matched_ref_indices = {i for i, _ in onset_matches}

    for i, j in onset_matches:
        r = refs[i]
        p = preds[j]
        onset_errs.append(abs(r.onset_sec - p.onset_sec) * 1000.0)
        off_err_sec = abs(r.offset_sec - p.offset_sec)
        offset_errs.append(off_err_sec * 1000.0)
        if off_err_sec <= max(OFFSET_MIN_TOLERANCE_SEC, OFFSET_RATIO_TOLERANCE * r.duration_sec):
            offset_within_tol += 1
        inter = max(0.0, min(r.offset_sec, p.offset_sec) - max(r.onset_sec, p.onset_sec))
        union = max(1e-6, max(r.offset_sec, p.offset_sec) - min(r.onset_sec, p.onset_sec))
        ious.append(inter / union)

    # Count octave errors among unmatched predictions that hit a reference onset ±12 semitones away
    octave_errors = 0
    for j, p in enumerate(preds):
        if j in matched_pred_indices:
            continue
        for i, r in enumerate(refs):
            if i in matched_ref_indices:
                continue
            if abs(r.onset_sec - p.onset_sec) <= ONSET_TOLERANCE_SEC and abs(
                r.midi_pitch - p.midi_pitch
            ) in (12, 24):
                octave_errors += 1
                break

    if onset_matches:
        offset_match_rate = round(offset_within_tol / len(onset_matches), 4)
    else:
        offset_match_rate = 1.0 if not refs and not preds else 0.0
    pitch_acc = o_r if refs else (1.0 if not preds else 0.0)
    f_p, f_r, f_f1 = _compute_frame_metrics(refs, preds, duration_sec)

    return EvaluationMetrics(
        ref_count=len(refs),
        pred_count=len(preds),
        note_tp=len(note_matches),
        note_precision=n_p,
        note_recall=n_r,
        note_f1=n_f1,
        onset_tp=len(onset_matches),
        onset_precision=o_p,
        onset_recall=o_r,
        onset_f1=o_f1,
        offset_match_rate=offset_match_rate,
        mean_abs_onset_err_ms=round(float(np.mean(onset_errs)), 2) if onset_errs else None,
        mean_abs_offset_err_ms=round(float(np.mean(offset_errs)), 2) if offset_errs else None,
        mean_duration_iou=round(float(np.mean(ious)), 4) if ious else None,
        pitch_accuracy=round(pitch_acc, 4),
        octave_error_count=octave_errors,
        frame_precision=f_p,
        frame_recall=f_r,
        frame_f1=f_f1,
    )
