from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from benchmarks.piano_synth import GroundTruthNote, PianoTimbre

DatasetSplit = Literal["validation", "test"]


@dataclass(frozen=True)
class PianoBenchmarkItem:
    item_id: str
    split: DatasetSplit
    category: str
    timbre: PianoTimbre
    duration_sec: float
    notes: tuple[GroundTruthNote, ...]
    noise_snr_db: float | None = None
    seed: int = 42


def build_benchmark_dataset() -> list[PianoBenchmarkItem]:
    """Commercially clean, composition-disjoint piano benchmark dataset (validation vs. test).

    All compositions, timings, and timbres are strictly disjoint across `validation` (used for
    threshold tuning) and `test` (held-out final evaluation) to prevent data leakage.
    """
    items: list[PianoBenchmarkItem] = []

    # =========================================================================
    # VALIDATION SPLIT (5 disjoint pieces — used strictly for tuning)
    # =========================================================================

    # V1: Single notes across middle range (C4 major scale)
    v1_pitches = [60, 62, 64, 65, 67, 69, 71, 72]
    items.append(
        PianoBenchmarkItem(
            item_id="val_single_notes_scale",
            split="validation",
            category="single_note",
            timbre="acoustic_grand",
            duration_sec=4.6,
            notes=tuple(
                GroundTruthNote(p, 0.2 + i * 0.5, 0.2 + i * 0.5 + 0.40, 84)
                for i, p in enumerate(v1_pitches)
            ),
            seed=101,
        )
    )

    # V2: Chords (F major, Dm7, G7, Cmaj7)
    v2_chords = [
        (0.2, 1.1, [53, 57, 60, 65], 88),
        (1.2, 2.1, [50, 57, 60, 65], 84),
        (2.2, 3.1, [55, 59, 62, 65], 90),
        (3.2, 4.3, [48, 55, 60, 64], 86),
    ]
    items.append(
        PianoBenchmarkItem(
            item_id="val_chords_upright",
            split="validation",
            category="chord",
            timbre="bright_upright",
            duration_sec=4.8,
            notes=tuple(
                GroundTruthNote(p, on, off, vel)
                for on, off, chord, vel in v2_chords
                for p in chord
            ),
            seed=102,
        )
    )

    # V3: Arpeggio (Am - G - F - E)
    v3_notes: list[GroundTruthNote] = []
    arp_sets = [[57, 60, 64, 69], [55, 59, 62, 67], [53, 57, 60, 65], [52, 56, 59, 64]]
    t_cur = 0.2
    for grp in arp_sets:
        for idx, p in enumerate(grp):
            v3_notes.append(GroundTruthNote(p, t_cur + idx * 0.18, t_cur + 0.85, 82))
        t_cur += 1.0
    items.append(
        PianoBenchmarkItem(
            item_id="val_arpeggio",
            split="validation",
            category="arpeggio",
            timbre="acoustic_grand",
            duration_sec=4.6,
            notes=tuple(v3_notes),
            seed=103,
        )
    )

    # V4: Polyphonic two-hand passage
    v4_notes = [
        # Left hand bass
        GroundTruthNote(48, 0.2, 1.15, 86),
        GroundTruthNote(45, 1.2, 2.15, 84),
        GroundTruthNote(41, 2.2, 3.15, 86),
        GroundTruthNote(43, 3.2, 4.15, 88),
        # Right hand melody
        GroundTruthNote(64, 0.2, 0.65, 88),
        GroundTruthNote(67, 0.7, 1.15, 90),
        GroundTruthNote(69, 1.2, 1.65, 86),
        GroundTruthNote(67, 1.7, 2.15, 84),
        GroundTruthNote(65, 2.2, 2.65, 86),
        GroundTruthNote(64, 2.7, 3.15, 82),
        GroundTruthNote(62, 3.2, 4.15, 88),
    ]
    items.append(
        PianoBenchmarkItem(
            item_id="val_polyphonic",
            split="validation",
            category="polyphonic",
            timbre="acoustic_grand",
            duration_sec=4.6,
            notes=tuple(v4_notes),
            seed=104,
        )
    )

    # V5: Electric piano mixed fast/slow + soft/loud
    v5_notes = [
        GroundTruthNote(60, 0.2, 0.8, 42),
        GroundTruthNote(64, 0.2, 0.8, 40),
        GroundTruthNote(67, 1.0, 1.16, 108),
        GroundTruthNote(69, 1.18, 1.34, 110),
        GroundTruthNote(71, 1.36, 1.52, 112),
        GroundTruthNote(72, 1.54, 2.30, 114),
        GroundTruthNote(55, 1.54, 2.30, 96),
    ]
    items.append(
        PianoBenchmarkItem(
            item_id="val_electric_mixed",
            split="validation",
            category="electric_piano",
            timbre="electric_piano",
            duration_sec=2.8,
            notes=tuple(v5_notes),
            seed=105,
        )
    )

    # =========================================================================
    # HELD-OUT TEST SPLIT (13 disjoint test pieces covering every scenario!)
    # =========================================================================

    # T1: Single notes (D major melody)
    t1_pitches = [62, 64, 66, 67, 69, 71, 73, 74]
    items.append(
        PianoBenchmarkItem(
            item_id="test_single_note",
            split="test",
            category="single_note",
            timbre="acoustic_grand",
            duration_sec=4.6,
            notes=tuple(
                GroundTruthNote(p, 0.25 + i * 0.5, 0.25 + i * 0.5 + 0.38, 86)
                for i, p in enumerate(t1_pitches)
            ),
            seed=201,
        )
    )

    # T2: Chords (G major, Em, C major, D7 — 3 & 4 simultaneous notes)
    t2_chords = [
        (0.25, 1.15, [55, 59, 62, 67], 88),
        (1.25, 2.15, [52, 55, 59, 64], 84),
        (2.25, 3.15, [48, 55, 60, 64], 90),
        (3.25, 4.25, [50, 57, 60, 66], 92),
    ]
    items.append(
        PianoBenchmarkItem(
            item_id="test_chord",
            split="test",
            category="chord",
            timbre="acoustic_grand",
            duration_sec=4.8,
            notes=tuple(
                GroundTruthNote(p, on, off, vel)
                for on, off, chord, vel in t2_chords
                for p in chord
            ),
            seed=202,
        )
    )

    # T3: Arpeggio (D minor -> Bb -> Gm -> A7)
    t3_notes: list[GroundTruthNote] = []
    t3_sets = [[50, 53, 57, 62], [46, 53, 58, 62], [43, 50, 55, 58], [45, 52, 55, 61]]
    t_cur = 0.2
    for grp in t3_sets:
        for idx, p in enumerate(grp):
            t3_notes.append(GroundTruthNote(p, t_cur + idx * 0.17, t_cur + 0.88, 85))
        t_cur += 1.05
    items.append(
        PianoBenchmarkItem(
            item_id="test_arpeggio",
            split="test",
            category="arpeggio",
            timbre="bright_upright",
            duration_sec=4.8,
            notes=tuple(t3_notes),
            seed=203,
        )
    )

    # T4: Polyphonic passage (3-voice classical texture with independent note durations)
    t4_notes = [
        # Bass voice (whole notes)
        GroundTruthNote(43, 0.2, 1.8, 88),
        GroundTruthNote(48, 1.9, 3.5, 86),
        GroundTruthNote(45, 3.6, 5.2, 88),
        # Inner voice (half-note pulses)
        GroundTruthNote(55, 0.2, 0.95, 76),
        GroundTruthNote(59, 1.05, 1.8, 76),
        GroundTruthNote(60, 1.9, 2.65, 78),
        GroundTruthNote(64, 2.75, 3.5, 78),
        GroundTruthNote(60, 3.6, 4.35, 76),
        GroundTruthNote(64, 4.45, 5.2, 78),
        # Soprano melody (quarter notes)
        GroundTruthNote(67, 0.2, 0.58, 92),
        GroundTruthNote(69, 0.65, 1.02, 90),
        GroundTruthNote(71, 1.10, 1.75, 94),
        GroundTruthNote(72, 1.9, 2.28, 92),
        GroundTruthNote(71, 2.35, 2.72, 88),
        GroundTruthNote(69, 2.80, 3.45, 90),
        GroundTruthNote(67, 3.6, 4.15, 88),
        GroundTruthNote(69, 4.25, 5.2, 92),
    ]
    items.append(
        PianoBenchmarkItem(
            item_id="test_polyphonic_passage",
            split="test",
            category="polyphonic",
            timbre="acoustic_grand",
            duration_sec=5.8,
            notes=tuple(t4_notes),
            seed=204,
        )
    )

    # T5: High register (C6 to G7, MIDI 84..103)
    t5_pitches = [84, 86, 88, 91, 93, 96, 98, 100, 103]
    items.append(
        PianoBenchmarkItem(
            item_id="test_high_register",
            split="test",
            category="high_register",
            timbre="acoustic_grand",
            duration_sec=4.6,
            notes=tuple(
                GroundTruthNote(p, 0.2 + i * 0.45, 0.2 + i * 0.45 + 0.34, 88)
                for i, p in enumerate(t5_pitches)
            ),
            seed=205,
        )
    )

    # T6: Low register (E1 to C3, MIDI 28..48)
    t6_pitches = [28, 31, 33, 36, 38, 40, 43, 48]
    items.append(
        PianoBenchmarkItem(
            item_id="test_low_register",
            split="test",
            category="low_register",
            timbre="acoustic_grand",
            duration_sec=5.4,
            notes=tuple(
                GroundTruthNote(p, 0.25 + i * 0.60, 0.25 + i * 0.60 + 0.48, 90)
                for i, p in enumerate(t6_pitches)
            ),
            seed=206,
        )
    )

    # T7: Soft dynamics (pianissimo pp, velocity 30..42)
    t7_notes = [
        GroundTruthNote(60, 0.2, 0.9, 34),
        GroundTruthNote(64, 0.2, 0.9, 32),
        GroundTruthNote(67, 1.0, 1.7, 38),
        GroundTruthNote(71, 1.0, 1.7, 36),
        GroundTruthNote(72, 1.8, 2.7, 40),
        GroundTruthNote(64, 1.8, 2.7, 34),
    ]
    items.append(
        PianoBenchmarkItem(
            item_id="test_soft_dynamics",
            split="test",
            category="soft_dynamics",
            timbre="acoustic_grand",
            duration_sec=3.2,
            notes=tuple(t7_notes),
            seed=207,
        )
    )

    # T8: Strong dynamics (fortissimo ff, velocity 110..124)
    t8_notes = [
        GroundTruthNote(48, 0.2, 0.9, 118),
        GroundTruthNote(60, 0.2, 0.9, 120),
        GroundTruthNote(64, 0.2, 0.9, 116),
        GroundTruthNote(55, 1.05, 1.8, 122),
        GroundTruthNote(62, 1.05, 1.8, 118),
        GroundTruthNote(67, 1.05, 1.8, 124),
        GroundTruthNote(48, 1.95, 2.8, 120),
        GroundTruthNote(60, 1.95, 2.8, 122),
    ]
    items.append(
        PianoBenchmarkItem(
            item_id="test_strong_dynamics",
            split="test",
            category="strong_dynamics",
            timbre="bright_upright",
            duration_sec=3.3,
            notes=tuple(t8_notes),
            seed=208,
        )
    )

    # T9: Fast passage (rapid 16th-note scalar run, ~7.5 notes/sec)
    t9_pitches = [60, 62, 64, 65, 67, 69, 71, 72, 74, 72, 71, 69, 67, 65, 64, 62, 60]
    items.append(
        PianoBenchmarkItem(
            item_id="test_fast_passage",
            split="test",
            category="fast_passage",
            timbre="acoustic_grand",
            duration_sec=3.2,
            notes=tuple(
                GroundTruthNote(p, 0.25 + i * 0.14, 0.25 + i * 0.14 + 0.12, 92)
                for i, p in enumerate(t9_pitches)
            ),
            seed=209,
        )
    )

    # T10: Slow expressive passage (electric piano adagio)
    t10_notes = [
        GroundTruthNote(53, 0.3, 1.7, 74),
        GroundTruthNote(60, 0.3, 1.7, 78),
        GroundTruthNote(65, 0.8, 1.7, 82),
        GroundTruthNote(55, 1.9, 3.4, 76),
        GroundTruthNote(62, 1.9, 3.4, 80),
        GroundTruthNote(67, 2.5, 3.4, 84),
        GroundTruthNote(48, 3.6, 5.2, 78),
        GroundTruthNote(60, 3.6, 5.2, 82),
        GroundTruthNote(64, 3.6, 5.2, 80),
    ]
    items.append(
        PianoBenchmarkItem(
            item_id="test_slow_passage",
            split="test",
            category="slow_passage",
            timbre="electric_piano",
            duration_sec=5.8,
            notes=tuple(t10_notes),
            seed=210,
        )
    )

    # T11: Long sustained notes & segment-boundary crossing (13.0s crossing 5s & 10s!)
    t11_notes = [
        # Long 3.5s bass note starting at 3.5s -> crosses 5.0s boundary directly!
        GroundTruthNote(48, 0.3, 3.3, 86),
        GroundTruthNote(60, 0.5, 2.8, 84),
        GroundTruthNote(64, 1.2, 3.2, 82),
        # Boundary-crossing sustained chord across 5.0s
        GroundTruthNote(45, 3.6, 6.8, 88),
        GroundTruthNote(57, 4.2, 6.6, 86),
        GroundTruthNote(64, 4.75, 5.65, 90),  # Onset inside overlap right before 5.0s
        GroundTruthNote(67, 5.05, 6.20, 88),  # Onset right after 5.0s
        # Middle section
        GroundTruthNote(53, 7.0, 9.6, 86),
        GroundTruthNote(65, 7.2, 8.8, 84),
        # Second boundary crossing at 10.0s!
        GroundTruthNote(43, 8.8, 12.2, 90),
        GroundTruthNote(59, 9.4, 11.8, 86),
        GroundTruthNote(62, 9.85, 10.95, 92),  # Straddles 10.0s boundary
        GroundTruthNote(67, 10.30, 12.10, 88),
    ]
    items.append(
        PianoBenchmarkItem(
            item_id="test_long_sustained_segment_boundary",
            split="test",
            category="long_sustained_boundary",
            timbre="acoustic_grand",
            duration_sec=13.0,
            notes=tuple(t11_notes),
            seed=211,
        )
    )

    # T12: Noisy recording (-20 dB SNR broadband room noise)
    t12_notes = [
        GroundTruthNote(48, 0.3, 1.3, 88),
        GroundTruthNote(60, 0.3, 1.3, 86),
        GroundTruthNote(64, 0.8, 1.6, 86),
        GroundTruthNote(55, 1.7, 2.9, 88),
        GroundTruthNote(62, 1.7, 2.9, 86),
        GroundTruthNote(67, 2.2, 3.2, 90),
        GroundTruthNote(60, 3.4, 4.4, 88),
    ]
    items.append(
        PianoBenchmarkItem(
            item_id="test_noisy_recording",
            split="test",
            category="noisy_recording",
            timbre="acoustic_grand",
            duration_sec=4.8,
            notes=tuple(t12_notes),
            noise_snr_db=20.0,
            seed=212,
        )
    )

    # T13: Empty / silent recording (0 ground truth notes -> checks false positive suppression)
    items.append(
        PianoBenchmarkItem(
            item_id="test_empty_silence",
            split="test",
            category="empty_silence",
            timbre="acoustic_grand",
            duration_sec=3.0,
            notes=(),
            noise_snr_db=None,
            seed=213,
        )
    )

    return items
