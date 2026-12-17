from __future__ import annotations

from dataclasses import dataclass

from app.providers.basic_pitch_decoder import DecodedPianoNote


@dataclass(frozen=True)
class SegmentWindow:
    segment_id: str
    segment_index: int
    start_sec: float
    end_sec: float


@dataclass(frozen=True)
class SegmentMergeConfig:
    """Overlap & boundary-stitching parameters for segmented piano transcription."""

    segment_duration_sec: float = 30.0
    overlap_sec: float = 2.0
    dedup_onset_tolerance_sec: float = 0.075  # Same-pitch notes within 75ms in overlap = duplicate
    stitch_gap_tolerance_sec: float = 0.080  # Stitch boundary-split sustained notes up to 80ms gap
    boundary_margin_sec: float = 0.150  # Region around segment edge considered boundary-truncated


def plan_overlapping_segments(
    audio_duration_sec: float,
    *,
    segment_duration_sec: float = 30.0,
    overlap_sec: float = 2.0,
) -> list[SegmentWindow]:
    """Splits a timeline into overlapping segments so every boundary note is covered in full."""
    if audio_duration_sec <= 0.0:
        return []
    if audio_duration_sec <= segment_duration_sec:
        return [
            SegmentWindow(
                segment_id="seg_0000",
                segment_index=0,
                start_sec=0.0,
                end_sec=audio_duration_sec,
            )
        ]

    eff_overlap = min(overlap_sec, segment_duration_sec * 0.4)
    step = max(0.5, segment_duration_sec - eff_overlap)
    windows: list[SegmentWindow] = []
    idx = 0
    start = 0.0
    while start < audio_duration_sec:
        end = min(audio_duration_sec, start + segment_duration_sec)
        windows.append(
            SegmentWindow(
                segment_id=f"seg_{idx:04d}",
                segment_index=idx,
                start_sec=round(start, 4),
                end_sec=round(end, 4),
            )
        )
        if end >= audio_duration_sec:
            break
        start += step
        idx += 1
    return windows


def merge_segmented_notes(
    segment_outputs: list[tuple[SegmentWindow, list[DecodedPianoNote]]],
    *,
    audio_duration_sec: float,
    config: SegmentMergeConfig | None = None,
) -> list[DecodedPianoNote]:
    """Maps segment-local notes onto the global timeline, stitches sustained notes crossing
    segment boundaries, and deduplicates overlap-zone double detections without losing boundary
    onsets or offsets.
    """
    cfg = config or SegmentMergeConfig()
    if not segment_outputs:
        return []

    if len(segment_outputs) == 1:
        win, local_notes = segment_outputs[0]
        mapped = [
            DecodedPianoNote(
                midi_pitch=n.midi_pitch,
                onset_sec=round(
                    max(0.0, min(audio_duration_sec, win.start_sec + n.onset_sec)), 4
                ),
                offset_sec=round(
                    max(0.0, min(audio_duration_sec, win.start_sec + n.offset_sec)), 4
                ),
                confidence=n.confidence,
                source_segment_id=win.segment_id,
            )
            for n in local_notes
            if (win.start_sec + n.offset_sec) > (win.start_sec + n.onset_sec)
        ]
        mapped.sort(key=lambda n: (n.onset_sec, n.midi_pitch, n.offset_sec))
        return mapped

    # 1. Translate all segment-local notes into global timeline with provenance
    global_by_pitch: dict[int, list[tuple[DecodedPianoNote, SegmentWindow]]] = {}
    for win, local_notes in segment_outputs:
        for n in local_notes:
            g_onset = max(0.0, min(audio_duration_sec, win.start_sec + n.onset_sec))
            g_offset = max(0.0, min(audio_duration_sec, win.start_sec + n.offset_sec))
            if g_offset <= g_onset:
                continue
            g_note = DecodedPianoNote(
                midi_pitch=n.midi_pitch,
                onset_sec=round(g_onset, 4),
                offset_sec=round(g_offset, 4),
                confidence=n.confidence,
                source_segment_id=win.segment_id,
            )
            global_by_pitch.setdefault(n.midi_pitch, []).append((g_note, win))

    merged_all: list[DecodedPianoNote] = []

    # 2. Per-pitch boundary stitching & overlap deduplication
    for _pitch, entries in global_by_pitch.items():
        # Sort by onset ascending, then segment index ascending
        entries.sort(
            key=lambda item: (item[0].onset_sec, item[1].segment_index, item[0].offset_sec)
        )

        stitched: list[tuple[DecodedPianoNote, SegmentWindow]] = []
        for note, win in entries:
            if not stitched:
                stitched.append((note, win))
                continue

            prev_note, prev_win = stitched[-1]
            same_segment = prev_win.segment_index == win.segment_index

            # Never merge two distinct notes detected inside the SAME segment (re-articulated)
            if same_segment:
                stitched.append((note, win))
                continue

            # Adjacent or overlapping segments:
            # Case A: Duplicate detection of the exact same note in the overlap region
            onset_diff = abs(note.onset_sec - prev_note.onset_sec)
            is_duplicate_in_overlap = onset_diff <= cfg.dedup_onset_tolerance_sec

            # Case B: Sustained note cut by prev_win.end_sec and continued from win.start_sec
            prev_touches_right_edge = (
                prev_win.end_sec - prev_note.offset_sec
            ) <= cfg.boundary_margin_sec
            curr_touches_left_edge = (note.onset_sec - win.start_sec) <= cfg.boundary_margin_sec
            temporal_overlap_or_adjacent = note.onset_sec <= (
                prev_note.offset_sec + cfg.stitch_gap_tolerance_sec
            )
            is_boundary_split_sustain = (
                temporal_overlap_or_adjacent
                and (prev_touches_right_edge or curr_touches_left_edge)
            )

            # Case C: Substantial overlap (> 50% of shorter note) across adjacent segments
            inter_end = min(prev_note.offset_sec, note.offset_sec)
            inter_start = max(prev_note.onset_sec, note.onset_sec)
            inter = max(0.0, inter_end - inter_start)
            shorter_dur = max(
                1e-6,
                min(
                    prev_note.offset_sec - prev_note.onset_sec,
                    note.offset_sec - note.onset_sec,
                ),
            )
            is_heavy_overlap = (inter / shorter_dur) >= 0.50

            if is_duplicate_in_overlap or is_boundary_split_sustain or is_heavy_overlap:
                # Choose cleaner onset (prefer interior over boundary-truncated onset)
                if is_duplicate_in_overlap:
                    # Prefer onset from whichever segment holds the onset further from its edges
                    prev_edge_dist = min(
                        prev_note.onset_sec - prev_win.start_sec,
                        prev_win.end_sec - prev_note.onset_sec,
                    )
                    curr_edge_dist = min(
                        note.onset_sec - win.start_sec,
                        win.end_sec - note.onset_sec,
                    )
                    chosen_onset = (
                        note.onset_sec if curr_edge_dist > prev_edge_dist else prev_note.onset_sec
                    )
                else:
                    chosen_onset = min(prev_note.onset_sec, note.onset_sec)

                chosen_offset = max(prev_note.offset_sec, note.offset_sec)
                if chosen_offset <= chosen_onset:
                    continue

                # Duration-weighted confidence average
                dur_prev = max(0.01, prev_note.offset_sec - prev_note.onset_sec)
                dur_curr = max(0.01, note.offset_sec - note.onset_sec)
                combined_conf = round(
                    (prev_note.confidence * dur_prev + note.confidence * dur_curr)
                    / (dur_prev + dur_curr),
                    4,
                )
                combined_seg_id = (
                    prev_note.source_segment_id
                    if prev_note.source_segment_id == note.source_segment_id
                    else f"{prev_note.source_segment_id}+{note.source_segment_id}"
                )
                merged_note = DecodedPianoNote(
                    midi_pitch=prev_note.midi_pitch,
                    onset_sec=round(chosen_onset, 4),
                    offset_sec=round(min(audio_duration_sec, chosen_offset), 4),
                    confidence=max(0.0, min(1.0, combined_conf)),
                    source_segment_id=combined_seg_id,
                )
                # Keep the later window reference so long notes spanning 3+ segments keep stitching!
                stitched[-1] = (merged_note, win)
            else:
                stitched.append((note, win))

        for final_note, _ in stitched:
            merged_all.append(final_note)

    merged_all.sort(key=lambda n: (n.onset_sec, n.midi_pitch, n.offset_sec))
    return merged_all
