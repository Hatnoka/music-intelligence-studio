from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path
from typing import Any, cast

import numpy as np
import onnxruntime as ort
import psutil

# Ensure `services/ai-transcription` is on sys.path when invoked as script
_SERVICE_ROOT = Path(__file__).resolve().parents[1]
if str(_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(_SERVICE_ROOT))

from app.providers.basic_pitch_decoder import (  # noqa: E402
    BASIC_PITCH_DEFAULT_CONFIG,
    BASIC_PITCH_PIANO_TUNED_CONFIG,
    BASIC_PITCH_SAMPLE_RATE,
    BasicPitchDecodingConfig,
    decode_basic_pitch_notes,
    run_basic_pitch_onnx_frames,
)
from app.providers.segment_merger import (  # noqa: E402
    SegmentMergeConfig,
    merge_segmented_notes,
    plan_overlapping_segments,
)
from benchmarks.dataset import PianoBenchmarkItem, build_benchmark_dataset  # noqa: E402
from benchmarks.dsp_baseline import transcribe_dsp_harmonic_baseline  # noqa: E402
from benchmarks.metrics import (  # noqa: E402
    FRAME_HOP_SEC,
    OFFSET_MIN_TOLERANCE_SEC,
    OFFSET_RATIO_TOLERANCE,
    ONSET_TOLERANCE_SEC,
    PredictedNote,
    evaluate_transcription,
)
from benchmarks.piano_synth import synthesize_piano_audio  # noqa: E402


def _predict_basic_pitch(
    session: ort.InferenceSession,
    audio: np.ndarray,
    duration_sec: float,
    config: BasicPitchDecodingConfig,
    *,
    segmented: bool = False,
    segment_sec: float = 5.0,
    overlap_sec: float = 1.0,
) -> list[PredictedNote]:
    if not segmented or duration_sec <= segment_sec:
        rms = float(np.sqrt(np.mean(audio.astype(np.float64) ** 2))) if audio.size > 0 else 0.0
        notes_m, onsets_m, _ = run_basic_pitch_onnx_frames(session, audio)
        decoded = decode_basic_pitch_notes(
            notes_m,
            onsets_m,
            audio_duration_sec=duration_sec,
            audio_rms=rms,
            config=config,
        )
        return [
            PredictedNote(n.midi_pitch, n.onset_sec, n.offset_sec, n.confidence) for n in decoded
        ]

    windows = plan_overlapping_segments(
        duration_sec, segment_duration_sec=segment_sec, overlap_sec=overlap_sec
    )
    seg_outputs = []
    for win in windows:
        s_idx = int(round(win.start_sec * BASIC_PITCH_SAMPLE_RATE))
        e_idx = int(round(win.end_sec * BASIC_PITCH_SAMPLE_RATE))
        seg_audio = audio[s_idx:e_idx]
        seg_dur = max(0.01, seg_audio.size / float(BASIC_PITCH_SAMPLE_RATE))
        seg_rms = (
            float(np.sqrt(np.mean(seg_audio.astype(np.float64) ** 2)))
            if seg_audio.size > 0
            else 0.0
        )
        notes_m, onsets_m, _ = run_basic_pitch_onnx_frames(session, seg_audio)
        local_decoded = decode_basic_pitch_notes(
            notes_m,
            onsets_m,
            audio_duration_sec=seg_dur,
            audio_rms=seg_rms,
            config=config,
            source_segment_id=win.segment_id,
        )
        seg_outputs.append((win, local_decoded))

    merged = merge_segmented_notes(
        seg_outputs,
        audio_duration_sec=duration_sec,
        config=SegmentMergeConfig(segment_duration_sec=segment_sec, overlap_sec=overlap_sec),
    )
    return [PredictedNote(n.midi_pitch, n.onset_sec, n.offset_sec, n.confidence) for n in merged]


def _run_candidate(
    name: str,
    items: list[PianoBenchmarkItem],
    predict_fn: Any,
    *,
    model_load_ms: float,
) -> dict[str, Any]:
    proc = psutil.Process(os.getpid())
    peak_rss_mb = proc.memory_info().rss / (1024 * 1024)
    total_audio_sec = 0.0
    total_infer_sec = 0.0
    per_item: list[dict[str, Any]] = []

    tot_ref = 0
    tot_pred = 0
    tot_note_tp = 0
    tot_onset_tp = 0
    tot_oct_err = 0
    frame_p_list: list[float] = []
    frame_r_list: list[float] = []
    frame_f1_list: list[float] = []
    onset_err_list: list[float] = []
    offset_err_list: list[float] = []
    iou_list: list[float] = []
    offset_match_list: list[float] = []

    for item in items:
        audio = synthesize_piano_audio(
            list(item.notes),
            duration_sec=item.duration_sec,
            sample_rate=BASIC_PITCH_SAMPLE_RATE,
            timbre=item.timbre,
            noise_snr_db=item.noise_snr_db,
            seed=item.seed,
        )
        t0 = time.perf_counter()
        preds: list[PredictedNote] = predict_fn(audio, item.duration_sec)
        elapsed_sec = time.perf_counter() - t0
        rss_now_mb = proc.memory_info().rss / (1024 * 1024)
        peak_rss_mb = max(peak_rss_mb, rss_now_mb)

        m = evaluate_transcription(list(item.notes), preds, duration_sec=item.duration_sec)
        total_audio_sec += item.duration_sec
        total_infer_sec += elapsed_sec

        # Aggregate micro stats across note-bearing items (track empty silence separately too!)
        if item.category != "empty_silence":
            tot_ref += m.ref_count
            tot_pred += m.pred_count
            tot_note_tp += m.note_tp
            tot_onset_tp += m.onset_tp
            tot_oct_err += m.octave_error_count
            frame_p_list.append(m.frame_precision)
            frame_r_list.append(m.frame_recall)
            frame_f1_list.append(m.frame_f1)
            offset_match_list.append(m.offset_match_rate)
            if m.mean_abs_onset_err_ms is not None:
                onset_err_list.append(m.mean_abs_onset_err_ms)
            if m.mean_abs_offset_err_ms is not None:
                offset_err_list.append(m.mean_abs_offset_err_ms)
            if m.mean_duration_iou is not None:
                iou_list.append(m.mean_duration_iou)

        per_item.append(
            {
                "item_id": item.item_id,
                "category": item.category,
                "timbre": item.timbre,
                "duration_sec": item.duration_sec,
                "inference_ms": round(elapsed_sec * 1000.0, 2),
                "rtf": round(elapsed_sec / max(0.01, item.duration_sec), 4),
                "ref_count": m.ref_count,
                "pred_count": m.pred_count,
                "note_f1": m.note_f1,
                "onset_f1": m.onset_f1,
                "offset_match_rate": m.offset_match_rate,
                "frame_f1": m.frame_f1,
                "mean_abs_onset_err_ms": m.mean_abs_onset_err_ms,
                "mean_abs_offset_err_ms": m.mean_abs_offset_err_ms,
                "mean_duration_iou": m.mean_duration_iou,
                "octave_errors": m.octave_error_count,
            }
        )

    note_p = tot_note_tp / tot_pred if tot_pred > 0 else 0.0
    note_r = tot_note_tp / tot_ref if tot_ref > 0 else 0.0
    note_f1 = (2 * note_p * note_r / (note_p + note_r)) if (note_p + note_r) > 0 else 0.0

    onset_p = tot_onset_tp / tot_pred if tot_pred > 0 else 0.0
    onset_r = tot_onset_tp / tot_ref if tot_ref > 0 else 0.0
    onset_f1 = (2 * onset_p * onset_r / (onset_p + onset_r)) if (onset_p + onset_r) > 0 else 0.0

    empty_fps = sum(
        int(x["pred_count"]) for x in per_item if x["category"] == "empty_silence"
    )

    return {
        "candidate": name,
        "model_load_ms": round(model_load_ms, 2),
        "total_audio_sec": round(total_audio_sec, 2),
        "total_inference_ms": round(total_infer_sec * 1000.0, 2),
        "real_time_factor": round(total_infer_sec / max(0.01, total_audio_sec), 4),
        "peak_ram_rss_mb": round(peak_rss_mb, 2),
        "peak_vram_mb": None,
        "aggregate_micro": {
            "ref_notes": tot_ref,
            "pred_notes": tot_pred,
            "note_precision": round(note_p, 4),
            "note_recall": round(note_r, 4),
            "note_f1": round(note_f1, 4),
            "onset_precision": round(onset_p, 4),
            "onset_recall": round(onset_r, 4),
            "onset_f1": round(onset_f1, 4),
            "pitch_accuracy": round(onset_r, 4),
            "offset_match_rate": round(float(np.mean(offset_match_list)), 4)
            if offset_match_list
            else 0.0,
            "mean_abs_onset_err_ms": round(float(np.mean(onset_err_list)), 2)
            if onset_err_list
            else None,
            "mean_abs_offset_err_ms": round(float(np.mean(offset_err_list)), 2)
            if offset_err_list
            else None,
            "mean_duration_iou": round(float(np.mean(iou_list)), 4) if iou_list else None,
            "octave_errors": tot_oct_err,
            "frame_precision": round(float(np.mean(frame_p_list)), 4) if frame_p_list else 0.0,
            "frame_recall": round(float(np.mean(frame_r_list)), 4) if frame_r_list else 0.0,
            "frame_f1": round(float(np.mean(frame_f1_list)), 4) if frame_f1_list else 0.0,
            "empty_silence_false_positives": empty_fps,
        },
        "per_item": per_item,
    }


def main() -> None:
    onnx_path = _SERVICE_ROOT / ".model_artifacts" / "basic_pitch" / "icassp_2022" / "nmp.onnx"
    if not onnx_path.is_file():
        raise FileNotFoundError(
            f"Basic Pitch ONNX artifact not found at {onnx_path}. "
            "Download Apache-2.0 nmp.onnx first."
        )

    dataset = build_benchmark_dataset()
    val_items = [x for x in dataset if x.split == "validation"]
    test_items = [x for x in dataset if x.split == "test"]

    # Measure cold ONNX session load time on CPU with deterministic bounded threads
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 4
    opts.inter_op_num_threads = 1
    opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL

    t_load0 = time.perf_counter()
    session = ort.InferenceSession(
        str(onnx_path),
        sess_options=opts,
        providers=["CPUExecutionProvider"],
    )
    ort_load_ms = (time.perf_counter() - t_load0) * 1000.0

    # Validation split check (tuning)
    val_bp_default = _run_candidate(
        "basic-pitch-icassp2022-default (val)",
        val_items,
        lambda a, d: _predict_basic_pitch(session, a, d, BASIC_PITCH_DEFAULT_CONFIG),
        model_load_ms=ort_load_ms,
    )
    val_bp_tuned = _run_candidate(
        "basic-pitch-piano-v1 (val)",
        val_items,
        lambda a, d: _predict_basic_pitch(session, a, d, BASIC_PITCH_PIANO_TUNED_CONFIG),
        model_load_ms=ort_load_ms,
    )

    # Held-out test split evaluation (all 4 configurations head-to-head!)
    test_dsp = _run_candidate(
        "dsp-harmonic-poly-v1",
        test_items,
        lambda a, _d: transcribe_dsp_harmonic_baseline(a, sample_rate=BASIC_PITCH_SAMPLE_RATE),
        model_load_ms=0.0,
    )
    test_bp_default = _run_candidate(
        "basic-pitch-icassp2022-default",
        test_items,
        lambda a, d: _predict_basic_pitch(session, a, d, BASIC_PITCH_DEFAULT_CONFIG),
        model_load_ms=ort_load_ms,
    )
    test_bp_tuned = _run_candidate(
        "basic-pitch-piano-v1 (unsegmented)",
        test_items,
        lambda a, d: _predict_basic_pitch(session, a, d, BASIC_PITCH_PIANO_TUNED_CONFIG),
        model_load_ms=ort_load_ms,
    )
    test_bp_segmented = _run_candidate(
        "basic-pitch-piano-v1 (segmented 5s/1s)",
        test_items,
        lambda a, d: _predict_basic_pitch(
            session,
            a,
            d,
            BASIC_PITCH_PIANO_TUNED_CONFIG,
            segmented=True,
            segment_sec=5.0,
            overlap_sec=1.0,
        ),
        model_load_ms=ort_load_ms,
    )

    report = {
        "benchmark_spec": {
            "preprocessing_profile": "piano_transcription_v1@1.0.0 (22050Hz mono PCM16)",
            "matching_rules": {
                "pitch_rule": "exact MIDI semitone match (±0 semitones)",
                "onset_tolerance_ms": ONSET_TOLERANCE_SEC * 1000.0,
                "offset_tolerance_rule": (
                    f"max({OFFSET_MIN_TOLERANCE_SEC * 1000.0} ms, "
                    f"{int(OFFSET_RATIO_TOLERANCE * 100)}% of reference duration)"
                ),
                "frame_hop_ms": FRAME_HOP_SEC * 1000.0,
            },
            "hardware": {
                "cpu_logical_cores": os.cpu_count(),
                "onnx_intra_op_threads": 4,
                "execution_provider": "CPUExecutionProvider",
                "onnxruntime_version": ort.__version__,
            },
            "dataset": {
                "validation_items": len(val_items),
                "test_items": len(test_items),
                "license": (
                    "100% MIS-owned deterministic physical-acoustic piano benchmark "
                    "(commercial-safe)"
                ),
            },
        },
        "validation_results": [val_bp_default, val_bp_tuned],
        "test_results": [test_dsp, test_bp_default, test_bp_tuned, test_bp_segmented],
    }

    val_results: list[dict[str, Any]] = [val_bp_default, val_bp_tuned]
    test_results: list[dict[str, Any]] = [
        test_dsp,
        test_bp_default,
        test_bp_tuned,
        test_bp_segmented,
    ]

    out_dir = _SERVICE_ROOT / "benchmarks" / "results"
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / "benchmark_report.json"
    out_path.write_text(json.dumps(report, indent=2), encoding="utf-8")

    print("=== VALIDATION SPLIT SUMMARY ===")
    for r in val_results:
        agg = cast(dict[str, Any], r["aggregate_micro"])
        print(
            f"{r['candidate']:42s} | Onset F1={agg['onset_f1']:.4f} "
            f"| Note F1={agg['note_f1']:.4f} | Frame F1={agg['frame_f1']:.4f} "
            f"| RTF={r['real_time_factor']:.4f} | RAM={r['peak_ram_rss_mb']:.1f}MB"
        )

    print("\n=== HELD-OUT TEST SPLIT SUMMARY ===")
    for r in test_results:
        agg = cast(dict[str, Any], r["aggregate_micro"])
        onset_s = f"{agg['onset_precision']:.3f}/{agg['onset_recall']:.3f}/{agg['onset_f1']:.4f}"
        note_s = f"{agg['note_precision']:.3f}/{agg['note_recall']:.3f}/{agg['note_f1']:.4f}"
        print(
            f"{r['candidate']:42s} | Onset P/R/F1={onset_s} "
            f"| Note P/R/F1={note_s} "
            f"| Frame F1={agg['frame_f1']:.4f} | OffRate={agg['offset_match_rate']:.3f} "
            f"| OctErr={agg['octave_errors']} | EmptyFP={agg['empty_silence_false_positives']} "
            f"| RTF={r['real_time_factor']:.4f} | RAM={r['peak_ram_rss_mb']:.1f}MB"
        )
    print(f"\nFull report written to: {out_path}")


if __name__ == "__main__":
    main()
