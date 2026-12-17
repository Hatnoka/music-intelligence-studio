/**
 * Exact integer/BigInt rational tick conversion, BPM <-> MPQN conversion,
 * and O(N) derived-seconds synchronization (reusing `@mis/music-ir`'s `buildTempoSegments`
 * and `roundSeconds` without re-allocating tempo segments per note).
 */

import {
  MAX_PPQ,
  MAX_TEMPO_BPM,
  MIN_PPQ,
  MIN_TEMPO_BPM,
  buildTempoSegments,
  roundSeconds,
  type MusicIrTempoEvent,
  type TempoSegment,
} from '@mis/music-ir';
import { MidiIoError } from './types.js';

export const MICROSECONDS_PER_MINUTE = 60_000_000;
export const MAX_MPQN = 0xffffff; // 16,777,215 (24-bit unsigned)

export function assertValidPpq(ppq: number, label = 'PPQ'): void {
  if (!Number.isInteger(ppq) || ppq < MIN_PPQ || ppq > MAX_PPQ) {
    throw new MidiIoError(
      'INVALID_PPQ',
      `${label} (${String(ppq)}) must be an integer between ${MIN_PPQ} and ${MAX_PPQ}.`,
    );
  }
}

/**
 * Scales an absolute tick from `sourcePpq` to `targetPpq` using exact BigInt rational arithmetic
 * with deterministic half-up rounding — zero floating-point accumulation drift.
 */
export function scaleTickExact(
  tick: number,
  sourcePpq: number,
  targetPpq: number,
  maxTick: number,
): number {
  if (sourcePpq === targetPpq) {
    if (tick > maxTick) {
      throw new MidiIoError(
        'TICK_OVERFLOW',
        `Tick (${tick}) exceeds configured maximum (${maxTick}).`,
      );
    }
    return tick;
  }
  const src = BigInt(sourcePpq);
  const dst = BigInt(targetPpq);
  const scaled = (BigInt(tick) * dst + src / 2n) / src;
  if (scaled > BigInt(maxTick)) {
    throw new MidiIoError(
      'TICK_OVERFLOW',
      `Scaled tick (${scaled.toString()}) exceeds configured maximum (${maxTick}).`,
    );
  }
  return Number(scaled);
}

/**
 * Scales an interval `[onsetRawTick, endRawTick]` from `sourcePpq` to `targetPpq`,
 * guaranteeing `durationTicks >= 1` so positive-duration short notes are never lost.
 */
export function scaleNoteSpanExact(
  onsetRawTick: number,
  endRawTick: number,
  sourcePpq: number,
  targetPpq: number,
  maxTick: number,
): {
  readonly onsetTicks: number;
  readonly durationTicks: number;
  readonly endTicks: number;
  readonly clampedToMinDuration: boolean;
  readonly wasQuantized: boolean;
} {
  const onsetTicks = scaleTickExact(onsetRawTick, sourcePpq, targetPpq, maxTick);
  const scaledEnd = scaleTickExact(endRawTick, sourcePpq, targetPpq, maxTick);
  const rawDuration = scaledEnd - onsetTicks;
  const clampedToMinDuration = rawDuration < 1;
  const durationTicks = clampedToMinDuration ? 1 : rawDuration;
  const endTicks = onsetTicks + durationTicks;
  if (endTicks > maxTick) {
    throw new MidiIoError(
      'TICK_OVERFLOW',
      `Scaled note end tick (${endTicks}) exceeds configured maximum (${maxTick}).`,
    );
  }

  let wasQuantized = false;
  if (sourcePpq !== targetPpq) {
    const src = BigInt(sourcePpq);
    const dst = BigInt(targetPpq);
    wasQuantized = (BigInt(onsetRawTick) * dst) % src !== 0n || (BigInt(endRawTick) * dst) % src !== 0n;
  }

  return { onsetTicks, durationTicks, endTicks, clampedToMinDuration, wasQuantized };
}

/**
 * Converts MIDI 24-bit microseconds-per-quarter-note (MPQN) to BPM, clamping to Music IR's
 * `[10, 999]` BPM invariant and reporting whether clamping occurred.
 */
export function mpqnToMusicIrBpm(mpqn: number): {
  readonly bpm: number;
  readonly rawBpm: number;
  readonly clamped: boolean;
} {
  const rawBpm = MICROSECONDS_PER_MINUTE / mpqn;
  const rounded = Math.round(rawBpm * 1_000_000) / 1_000_000;
  if (rounded < MIN_TEMPO_BPM) {
    return { bpm: MIN_TEMPO_BPM, rawBpm: rounded, clamped: true };
  }
  if (rounded > MAX_TEMPO_BPM) {
    return { bpm: MAX_TEMPO_BPM, rawBpm: rounded, clamped: true };
  }
  return { bpm: rounded, rawBpm: rounded, clamped: false };
}

/**
 * Converts Music IR BPM (`10..999`) to MIDI 24-bit integer MPQN (`1..16,777,215`),
 * reporting whether 24-bit integer rounding altered the exact BPM representation.
 */
export function musicIrBpmToMpqn(bpm: number): {
  readonly mpqn: number;
  readonly rounded: boolean;
} {
  const exact = MICROSECONDS_PER_MINUTE / bpm;
  const mpqn = Math.min(MAX_MPQN, Math.max(1, Math.round(exact)));
  const reconstructed = MICROSECONDS_PER_MINUTE / mpqn;
  const rounded = Math.abs(reconstructed - bpm) > 1e-6;
  return { mpqn, rounded };
}

/**
 * Fast binary-search tempo-map evaluator reusing `@mis/music-ir`'s `TempoSegment[]`.
 * Produces identical microsecond-rounded timestamps to `ticksToSeconds` in O(log T) per query
 * instead of re-sorting and allocating `TempoSegment[]` on every call.
 */
export class FastTempoLookup {
  private readonly segments: readonly TempoSegment[];

  constructor(ppq: number, tempoMap: readonly MusicIrTempoEvent[]) {
    this.segments = buildTempoSegments(ppq, tempoMap);
  }

  tickToSeconds(tick: number): number {
    const segs = this.segments;
    if (segs.length === 1) {
      const only = segs[0]!;
      return roundSeconds(only.startSeconds + (tick - only.startTick) * only.secondsPerTick);
    }
    let lo = 0;
    let hi = segs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      const seg = segs[mid]!;
      if (seg.startTick <= tick) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    const seg = segs[lo]!;
    return roundSeconds(seg.startSeconds + (tick - seg.startTick) * seg.secondsPerTick);
  }

  tickRangeToSeconds(
    onsetTicks: number,
    durationTicks: number,
  ): { readonly onsetSeconds: number; readonly durationSeconds: number } {
    const onsetSeconds = this.tickToSeconds(onsetTicks);
    const offsetSeconds = this.tickToSeconds(onsetTicks + durationTicks);
    const diff = roundSeconds(Math.max(0, offsetSeconds - onsetSeconds));
    return {
      onsetSeconds,
      durationSeconds: diff > 0 ? diff : 0.000001,
    };
  }
}
