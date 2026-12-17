/**
 * Minimalist Dark Professional DAW Theme for `@mis/piano-roll`.
 *
 * Designed for precision, high legibility, low eye fatigue, and strict visual honesty:
 * - Notes with genuine `velocity` (`1..127`) map cleanly along a controlled luminance/accent range
 *   and draw a subtle bottom velocity bar.
 * - Notes with `velocity === null` (e.g., AI transcription without velocity) render with a calm,
 *   uniform neutral accent and NO velocity bar so the UI never fabricates dynamic data.
 */

export interface PianoRollTheme {
  readonly gridWhiteRow: string;
  readonly gridBlackRow: string;
  readonly gridRowBorder: string;
  readonly gridOctaveBorder: string;
  readonly gridBarLine: string;
  readonly gridBeatLine: string;
  readonly gridSubdivisionLine: string;
  readonly noteDefaultNullVelocity: string;
  readonly noteBorder: string;
  readonly noteSelectedFill: string;
  readonly noteSelectedBorder: string;
  readonly noteActiveFill: string;
  readonly noteHoverBorder: string;
  readonly noteGhostFill: string;
  readonly noteGhostBorder: string;
  readonly noteLabelText: string;
  readonly noteVelocityBar: string;
  readonly playheadLine: string;
  readonly playheadHead: string;
  readonly marqueeFill: string;
  readonly marqueeBorder: string;
  readonly rulerBackground: string;
  readonly rulerBorder: string;
  readonly rulerText: string;
  readonly rulerTick: string;
  readonly rulerBadgeBg: string;
  readonly rulerBadgeText: string;
  readonly keyWhite: string;
  readonly keyWhiteC: string;
  readonly keyWhiteHover: string;
  readonly keyWhiteActive: string;
  readonly keyBlack: string;
  readonly keyBlackHover: string;
  readonly keyBlackActive: string;
  readonly keyBorder: string;
  readonly keyLabelText: string;
}

export const DEFAULT_PIANO_ROLL_THEME: Readonly<PianoRollTheme> = Object.freeze({
  gridWhiteRow: '#111217',
  gridBlackRow: '#0c0d11',
  gridRowBorder: '#1b1d25',
  gridOctaveBorder: '#2a2e3b',
  gridBarLine: '#343949',
  gridBeatLine: '#222633',
  gridSubdivisionLine: '#171922',
  noteDefaultNullVelocity: '#4f5fd6',
  noteBorder: '#1f2559',
  noteSelectedFill: '#818cf8',
  noteSelectedBorder: '#eef2ff',
  noteActiveFill: '#38bdf8',
  noteHoverBorder: '#c7d2fe',
  noteGhostFill: 'rgba(129, 140, 248, 0.42)',
  noteGhostBorder: '#a5b4fc',
  noteLabelText: '#f8fafc',
  noteVelocityBar: 'rgba(255, 255, 255, 0.35)',
  playheadLine: '#f59e0b',
  playheadHead: '#fbbf24',
  marqueeFill: 'rgba(99, 102, 241, 0.16)',
  marqueeBorder: '#818cf8',
  rulerBackground: '#0d0e13',
  rulerBorder: '#272b38',
  rulerText: '#a1a1aa',
  rulerTick: '#3f4454',
  rulerBadgeBg: '#1e2230',
  rulerBadgeText: '#cbd5e1',
  keyWhite: '#e4e4e7',
  keyWhiteC: '#f4f4f5',
  keyWhiteHover: '#c7d2fe',
  keyWhiteActive: '#38bdf8',
  keyBlack: '#18181b',
  keyBlackHover: '#4f46e5',
  keyBlackActive: '#0284c7',
  keyBorder: '#27272a',
  keyLabelText: '#52525b',
});

/**
 * Computes note fill color strictly from velocity when present (null -> uniform neutral indigo).
 * Pre-computed bucket table avoids string allocation inside tight 10k-note render loops!
 */
const VELOCITY_FILL_TABLE: readonly string[] = Array.from({ length: 128 }, (_, v) => {
  const norm = Math.max(0, Math.min(1, v / 127));
  // Smooth HSL progression: cool muted slate-blue (pp) -> crisp vibrant indigo-cyan (ff)
  const hue = Math.round(236 - norm * 32); // 236 -> 204
  const sat = Math.round(48 + norm * 36); // 48% -> 84%
  const light = Math.round(38 + norm * 24); // 38% -> 62%
  return `hsl(${hue}, ${sat}%, ${light}%)`;
});

export function getNoteFillColor(velocity: number | null, theme: PianoRollTheme): string {
  if (velocity === null) return theme.noteDefaultNullVelocity;
  const idx = Math.max(1, Math.min(127, Math.round(velocity)));
  return VELOCITY_FILL_TABLE[idx]!;
}
