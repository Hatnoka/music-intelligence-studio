/**
 * Musical-Time Snap-to-Grid Engine (PPQ & Time-Signature-Map Aware).
 *
 * Strictly computes snap steps in canonical musical ticks (NEVER pixels!).
 * Anchors snapping to the active measure's `barStartTick` via `@mis/music-ir`'s
 * `getBarBeatPosition` so mid-piece meter changes (e.g., 4/4 -> 3/4 -> 6/8 -> 7/8)
 * snap accurately to musical subdivisions within every bar.
 */

import {
  DEFAULT_MUSIC_IR_PPQ,
  getBarBeatPosition,
  normalizeTimeSignatureMap,
  type MusicIrTimeSignatureEvent,
} from '@mis/music-ir';

export type SnapDivision =
  | 'off'
  | 'whole'
  | 'half'
  | 'quarter'
  | 'eighth'
  | 'sixteenth'
  | 'thirty_second'
  | 'half_triplet'
  | 'quarter_triplet'
  | 'eighth_triplet'
  | 'sixteenth_triplet';

export const SNAP_DIVISION_LABELS: Readonly<Record<SnapDivision, string>> = Object.freeze({
  off: 'Off',
  whole: '1/1 (Whole)',
  half: '1/2 (Half)',
  quarter: '1/4 (Quarter)',
  eighth: '1/8 (Eighth)',
  sixteenth: '1/16',
  thirty_second: '1/32',
  half_triplet: '1/2T',
  quarter_triplet: '1/4T',
  eighth_triplet: '1/8T',
  sixteenth_triplet: '1/16T',
});

export const ALL_SNAP_DIVISIONS: readonly SnapDivision[] = Object.freeze([
  'off',
  'whole',
  'half',
  'quarter',
  'eighth',
  'sixteenth',
  'thirty_second',
  'half_triplet',
  'quarter_triplet',
  'eighth_triplet',
  'sixteenth_triplet',
]);

/**
 * Exact subdivision length in ticks for a given PPQ (null when snap is `'off'`).
 * At PPQ = 480, every standard straight and triplet subdivision is an exact integer!
 */
export function getSnapStepTicks(
  division: SnapDivision,
  ppq: number = DEFAULT_MUSIC_IR_PPQ,
): number | null {
  switch (division) {
    case 'off':
      return null;
    case 'whole':
      return ppq * 4;
    case 'half':
      return ppq * 2;
    case 'quarter':
      return ppq;
    case 'eighth':
      return ppq / 2;
    case 'sixteenth':
      return ppq / 4;
    case 'thirty_second':
      return ppq / 8;
    case 'half_triplet':
      return (ppq * 4) / 3; // 3 in the space of 1 whole note (640 @ 480 PPQ)
    case 'quarter_triplet':
      return (ppq * 2) / 3; // 3 in the space of 1 half note (320 @ 480 PPQ)
    case 'eighth_triplet':
      return ppq / 3; // 3 in the space of 1 quarter note (160 @ 480 PPQ)
    case 'sixteenth_triplet':
      return ppq / 6; // 3 in the space of 1 eighth note (80 @ 480 PPQ)
  }
}

export type SnapRoundingMode = 'nearest' | 'floor' | 'ceil';

/**
 * Snaps a raw musical tick (float or integer) to the active bar-anchored musical grid,
 * respecting arbitrary mid-piece `time_signature_map` changes.
 */
export function snapTickToGrid(
  rawTick: number,
  division: SnapDivision,
  ppq: number = DEFAULT_MUSIC_IR_PPQ,
  timeSigMap: readonly MusicIrTimeSignatureEvent[] = [{ tick: 0, numerator: 4, denominator: 4 }],
  mode: SnapRoundingMode = 'nearest',
): number {
  const clamped = Math.max(0, rawTick);
  const step = getSnapStepTicks(division, ppq);
  if (step === null || step <= 0) {
    return Math.round(clamped);
  }

  const normalizedTs = normalizeTimeSignatureMap(timeSigMap);
  const intTick = Math.max(0, Math.floor(clamped));
  const barPos = getBarBeatPosition(intTick, ppq, normalizedTs);
  const anchor = barPos.barStartTick;
  const barEnd = Math.round(barPos.barStartTick + barPos.barDurationTicks);
  const nextTsChange = normalizedTs.find((ts) => ts.tick > anchor);
  const effectiveBarEnd =
    nextTsChange && nextTsChange.tick < barEnd ? nextTsChange.tick : barEnd;

  const offset = clamped - anchor;
  let units: number;
  if (mode === 'floor') {
    units = Math.floor(offset / step + 1e-9);
  } else if (mode === 'ceil') {
    units = Math.ceil(offset / step - 1e-9);
  } else {
    units = Math.round(offset / step);
  }

  const candidate = Math.round(anchor + units * step);

  // If rounding crosses the active measure's effective end (e.g. a 3/4 -> 4/4 boundary),
  // snap cleanly to the next bar's exact downbeat rather than drifting inside the new meter!
  if (candidate > effectiveBarEnd && mode !== 'floor') {
    return effectiveBarEnd;
  }
  return Math.max(0, candidate);
}

/**
 * Snaps a duration delta in ticks while enforcing `duration >= minDurationTicks` (>= 1).
 */
export function snapDurationTicks(
  rawDuration: number,
  division: SnapDivision,
  ppq: number = DEFAULT_MUSIC_IR_PPQ,
  minDurationTicks = 1,
): number {
  const floorMin = Math.max(1, Math.round(minDurationTicks));
  const step = getSnapStepTicks(division, ppq);
  if (step === null || step <= 0) {
    return Math.max(floorMin, Math.round(rawDuration));
  }
  const snapped = Math.round(Math.max(step, Math.round(rawDuration / step) * step));
  return Math.max(floorMin, snapped);
}
