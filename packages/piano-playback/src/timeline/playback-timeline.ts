/**
 * Drift-Free Musical Playback Timeline built directly on Canonical Music IR v1.0.0.
 *
 * Uses `@mis/music-ir`'s piecewise multi-tempo & multi-meter calculations (`buildTempoSegments`,
 * `ticksToSeconds`, `secondsToTicks`, `getBarBeatPosition`) with O(log N) binary search
 * for long pieces so cumulative floating-point drift is zero regardless of playback duration.
 */

import {
  buildTempoSegments,
  getBarBeatPosition,
  normalizeTempoMap,
  normalizeTimeSignatureMap,
  roundSeconds,
  type BarBeatPosition,
  type MusicIrTempoEvent,
  type MusicIrTimeSignatureEvent,
  type TempoSegment,
} from '@mis/music-ir';
import { PlaybackValidationError } from '../types.js';

export class PlaybackTimeline {
  readonly ppq: number;
  readonly durationTicks: number;
  private tempoMap: MusicIrTempoEvent[];
  private tempoSegments: TempoSegment[];
  private readonly timeSignatureMap: MusicIrTimeSignatureEvent[];
  private cachedDurationSeconds: number;

  constructor(params: {
    ppq: number;
    durationTicks: number;
    tempoMap: readonly MusicIrTempoEvent[];
    timeSignatureMap: readonly MusicIrTimeSignatureEvent[];
  }) {
    this.ppq = params.ppq;
    this.durationTicks = Math.max(0, Math.round(params.durationTicks));
    this.tempoMap = normalizeTempoMap(params.tempoMap);
    this.tempoSegments = buildTempoSegments(this.ppq, this.tempoMap);
    this.timeSignatureMap = normalizeTimeSignatureMap(params.timeSignatureMap);
    this.cachedDurationSeconds = this.tickToSeconds(this.durationTicks);
  }

  get durationSeconds(): number {
    return this.cachedDurationSeconds;
  }

  getTempoMap(): readonly MusicIrTempoEvent[] {
    return this.tempoMap;
  }

  getTimeSignatureMap(): readonly MusicIrTimeSignatureEvent[] {
    return this.timeSignatureMap;
  }

  /**
   * Replaces the active playback tempo map without mutating the source Music IR document.
   * Rebuilds pre-integrated piecewise segments for exact future tick <-> second conversions.
   */
  updateTempoMap(nextTempoMap: readonly MusicIrTempoEvent[]): void {
    if (!Array.isArray(nextTempoMap) || nextTempoMap.length === 0) {
      throw new PlaybackValidationError(
        'INVALID_TEMPO_MAP',
        'Tempo map must contain at least one tempo event.',
      );
    }
    for (const evt of nextTempoMap) {
      if (
        !Number.isInteger(evt.tick) ||
        evt.tick < 0 ||
        !Number.isFinite(evt.bpm) ||
        evt.bpm < 10 ||
        evt.bpm > 999
      ) {
        throw new PlaybackValidationError(
          'INVALID_TEMPO_MAP',
          `Invalid tempo event (tick=${String(evt.tick)}, bpm=${String(evt.bpm)}).`,
        );
      }
    }
    this.tempoMap = normalizeTempoMap(nextTempoMap);
    this.tempoSegments = buildTempoSegments(this.ppq, this.tempoMap);
    this.cachedDurationSeconds = this.tickToSeconds(this.durationTicks);
  }

  /**
   * O(log M) binary-search conversion from musical tick -> exact real-time seconds.
   */
  tickToSeconds(tick: number): number {
    if (!Number.isFinite(tick) || tick < 0) {
      throw new PlaybackValidationError('INVALID_SEEK_TICK', `Tick must be finite >= 0 (got ${String(tick)}).`);
    }
    const segs = this.tempoSegments;
    let lo = 0;
    let hi = segs.length - 1;
    let chosen = segs[0]!;

    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const seg = segs[mid]!;
      if (tick < seg.startTick) {
        hi = mid - 1;
      } else if (seg.endTick !== null && tick > seg.endTick) {
        lo = mid + 1;
      } else {
        chosen = seg;
        break;
      }
    }
    return roundSeconds(chosen.startSeconds + (tick - chosen.startTick) * chosen.secondsPerTick);
  }

  /**
   * O(log M) binary-search inverse conversion from real-time seconds -> integer musical tick.
   */
  secondsToTick(seconds: number): number {
    if (!Number.isFinite(seconds) || seconds < 0) {
      return 0;
    }
    const segs = this.tempoSegments;
    let lo = 0;
    let hi = segs.length - 1;
    let chosen = segs[segs.length - 1]!;

    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const seg = segs[mid]!;
      if (seconds < seg.startSeconds) {
        hi = mid - 1;
      } else if (seg.endSeconds !== null && seconds > seg.endSeconds + 1e-12) {
        lo = mid + 1;
      } else {
        chosen = seg;
        break;
      }
    }
    const clampedSec = Math.max(chosen.startSeconds, seconds);
    const rawTick = chosen.startTick + (clampedSec - chosen.startSeconds) / chosen.secondsPerTick;
    return Math.max(0, Math.round(rawTick));
  }

  /**
   * Returns the active tempo BPM at a given musical tick (handles notes right at tempo boundaries).
   */
  getTempoAtTick(tick: number): number {
    const segs = this.tempoSegments;
    let lo = 0;
    let hi = segs.length - 1;
    let chosen = segs[0]!;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const seg = segs[mid]!;
      if (tick < seg.startTick) {
        hi = mid - 1;
      } else if (seg.endTick !== null && tick >= seg.endTick) {
        // Strict `>=` so a tick lying exactly on a tempo-change boundary uses the NEW tempo!
        lo = mid + 1;
      } else {
        chosen = seg;
        break;
      }
    }
    return chosen.bpm;
  }

  /** Returns the 1-indexed musical bar/beat position at the specified integer tick. */
  getBarBeatAtTick(tick: number): BarBeatPosition {
    return getBarBeatPosition(Math.max(0, Math.round(tick)), this.ppq, this.timeSignatureMap);
  }
}
