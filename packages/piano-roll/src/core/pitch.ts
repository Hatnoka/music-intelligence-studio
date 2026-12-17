/**
 * Standard 88-Key Piano Pitch & Geometry Model (MIDI-Driven, Zero Hardcoded Key Positions).
 *
 * MIS Octave Labeling Convention (Canonical):
 * - Scientific Pitch Notation (SPN): Middle C = MIDI 60 = `C4` (`octave = Math.floor(midi / 12) - 1`).
 * - Lowest 88-key note: `A0` = MIDI 21.
 * - Highest 88-key note: `C8` = MIDI 108.
 * - Total: 88 keys = 52 white keys + 36 black keys.
 * - Music IR `pitch_midi` (integer 21..108) is ALWAYS the canonical pitch source of truth.
 */

import { PIANO_MAX_MIDI_PITCH, PIANO_MIN_MIDI_PITCH } from '@mis/music-ir';

export const PIANO_KEY_MIN_MIDI = PIANO_MIN_MIDI_PITCH; // 21 (A0)
export const PIANO_KEY_MAX_MIDI = PIANO_MAX_MIDI_PITCH; // 108 (C8)
export const PIANO_KEY_COUNT = PIANO_KEY_MAX_MIDI - PIANO_KEY_MIN_MIDI + 1; // 88
export const MIDDLE_C_MIDI = 60; // C4 (SPN standard)

const PITCH_CLASS_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
const BLACK_KEY_CLASSES = new Set<number>([1, 3, 6, 8, 10]);

export interface PianoKeyDescriptor {
  readonly midi: number;
  /** Row index from top of Piano Roll (`0` = C8/108, `87` = A0/21). */
  readonly rowIndex: number;
  readonly pitchClass: number;
  readonly noteName: string;
  /** SPN octave number where MIDI 60 = C4. */
  readonly octave: number;
  readonly label: string;
  readonly isBlack: boolean;
  readonly isC: boolean;
}

export function isBlackKey(midi: number): boolean {
  const pc = ((Math.round(midi) % 12) + 12) % 12;
  return BLACK_KEY_CLASSES.has(pc);
}

export function isWhiteKey(midi: number): boolean {
  return !isBlackKey(midi);
}

export function clampPianoMidi(midi: number): number {
  return Math.max(PIANO_KEY_MIN_MIDI, Math.min(PIANO_KEY_MAX_MIDI, Math.round(midi)));
}

export function isValidPianoMidi(midi: number): boolean {
  return Number.isInteger(midi) && midi >= PIANO_KEY_MIN_MIDI && midi <= PIANO_KEY_MAX_MIDI;
}

/**
 * Formats MIDI pitch using MIS's canonical Scientific Pitch Notation (MIDI 60 -> "C4").
 */
export function midiToPitchLabel(midi: number): string {
  const m = Math.round(midi);
  const pc = ((m % 12) + 12) % 12;
  const octave = Math.floor(m / 12) - 1;
  return `${PITCH_CLASS_NAMES[pc]!}${octave}`;
}

/**
 * Computes top-down row index (0 = C8/108 at top, 87 = A0/21 at bottom).
 */
export function midiToRowIndex(midi: number): number {
  return PIANO_KEY_MAX_MIDI - midi;
}

/**
 * Converts a top-down row index back to MIDI pitch (clamped to 21..108).
 */
export function rowIndexToMidi(rowIndex: number): number {
  return clampPianoMidi(PIANO_KEY_MAX_MIDI - Math.floor(rowIndex));
}

/**
 * Pre-computed 88-key piano descriptors ordered top-to-bottom (`C8=108` down to `A0=21`),
 * derived algorithmically from MIDI pitch (52 white keys, 36 black keys).
 */
export const PIANO_88_KEYS: readonly PianoKeyDescriptor[] = Object.freeze(
  Array.from({ length: PIANO_KEY_COUNT }, (_, rowIndex) => {
    const midi = PIANO_KEY_MAX_MIDI - rowIndex;
    const pitchClass = midi % 12;
    const noteName = PITCH_CLASS_NAMES[pitchClass]!;
    const octave = Math.floor(midi / 12) - 1;
    return Object.freeze({
      midi,
      rowIndex,
      pitchClass,
      noteName,
      octave,
      label: `${noteName}${octave}`,
      isBlack: BLACK_KEY_CLASSES.has(pitchClass),
      isC: pitchClass === 0,
    });
  }),
);

export const PIANO_WHITE_KEY_COUNT = PIANO_88_KEYS.filter((k) => !k.isBlack).length; // 52
export const PIANO_BLACK_KEY_COUNT = PIANO_88_KEYS.filter((k) => k.isBlack).length; // 36

export interface WhiteKeyVisualSpan {
  readonly midi: number;
  readonly label: string;
  readonly isC: boolean;
  /** Top boundary in row units (`0` = top of C8, `88` = bottom of A0). */
  readonly topRowUnit: number;
  /** Bottom boundary in row units. */
  readonly bottomRowUnit: number;
}

/**
 * Computes exact proportional white-key visual boundaries so the left-side piano keyboard
 * visually aligns 1:1 with the 88 uniform MIDI pitch rows of the Piano Roll grid:
 * - Between adjacent white keys (E/F, B/C), seam falls cleanly at the shared row boundary.
 * - Around a black key (e.g. C# between C and D), adjacent white keys meet at the midpoint
 *   of the black key's row, while the black key overlays its own exact MIDI pitch row.
 */
export const PIANO_WHITE_KEY_SPANS: readonly WhiteKeyVisualSpan[] = Object.freeze(
  PIANO_88_KEYS.filter((k) => !k.isBlack).map((k) => {
    const r = k.rowIndex;
    const hasBlackAbove = k.midi < PIANO_KEY_MAX_MIDI && isBlackKey(k.midi + 1);
    const hasBlackBelow = k.midi > PIANO_KEY_MIN_MIDI && isBlackKey(k.midi - 1);

    const topRowUnit = hasBlackAbove ? r - 0.5 : r;
    const bottomRowUnit = hasBlackBelow ? r + 1.5 : r + 1;

    return Object.freeze({
      midi: k.midi,
      label: k.label,
      isC: k.isC,
      topRowUnit: Math.max(0, topRowUnit),
      bottomRowUnit: Math.min(PIANO_KEY_COUNT, bottomRowUnit),
    });
  }),
);
