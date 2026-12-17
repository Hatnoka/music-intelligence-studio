/**
 * Canonical Musical Timeline Engine for Music IR v1.0.0.
 *
 * Coordinate & Precision Rules:
 * - Canonical musical time is represented as non-negative integer ticks at `ppq` (default 480).
 * - Seconds are computed deterministically by piecewise integration across `tempo_map`
 *   (no hardcoded single BPM!).
 * - `secondsToTicks` uses piecewise inversion across `tempo_map` with deterministic
 *   half-away-from-zero rounding (`Math.round` on non-negative values).
 * - Positive-duration notes converted from seconds are guaranteed `duration_ticks >= 1`
 *   so ultra-short notes never collapse to zero duration.
 * - Bar / beat / measure boundary calculations integrate piecewise across `time_signature_map`
 *   (handling arbitrary mid-piece meter changes such as 4/4 -> 3/4 -> 6/8 -> 7/8).
 */

import {
  DEFAULT_MUSIC_IR_PPQ,
  DEFAULT_TEMPO_BPM,
  DEFAULT_TIME_SIGNATURE_DENOMINATOR,
  DEFAULT_TIME_SIGNATURE_NUMERATOR,
  type MusicIrScoreDocument,
  type MusicIrTempoEvent,
  type MusicIrTimeSignatureEvent,
} from './types.js';

export interface TempoSegment {
  startTick: number;
  endTick: number | null;
  startSeconds: number;
  endSeconds: number | null;
  bpm: number;
  secondsPerTick: number;
}

export interface BarBeatPosition {
  /** 1-indexed measure/bar number. */
  bar: number;
  /** 1-indexed beat number within the bar (based on time signature denominator). */
  beat: number;
  /** Integer ticks elapsed inside the current beat (0 .. ticksPerBeat - 1). */
  tickInBeat: number;
  /** Integer ticks elapsed inside the current bar (0 .. barDurationTicks - 1). */
  tickInBar: number;
  /** Absolute tick where this bar begins. */
  barStartTick: number;
  /** Total duration of this bar in ticks. */
  barDurationTicks: number;
  /** Duration of one beat (one denominator unit) in ticks. */
  ticksPerBeat: number;
  timeSignature: {
    numerator: number;
    denominator: number;
  };
}

export interface MeasureSpanSlice {
  bar: number;
  barStartTick: number;
  barEndTick: number;
  sliceStartTick: number;
  sliceEndTick: number;
  sliceDurationTicks: number;
  isFirstSlice: boolean;
  isLastSlice: boolean;
  /** True when the note continues into the next measure (relevant for future MusicXML ties). */
  tiedToNext: boolean;
  /** True when the note continues from the previous measure. */
  tiedFromPrevious: boolean;
}

function assertValidPpq(ppq: number): void {
  if (!Number.isInteger(ppq) || ppq <= 0) {
    throw new RangeError(`Invalid PPQ (${String(ppq)}): must be a positive integer.`);
  }
}

export function normalizeTempoMap(tempoMap: readonly MusicIrTempoEvent[]): MusicIrTempoEvent[] {
  if (tempoMap.length === 0) {
    return [{ tick: 0, bpm: DEFAULT_TEMPO_BPM, source: 'default' }];
  }
  const sorted = [...tempoMap].sort((a, b) => a.tick - b.tick);
  // Deduplicate identical ticks by keeping the last event at that tick
  const deduped: MusicIrTempoEvent[] = [];
  for (const evt of sorted) {
    if (!Number.isFinite(evt.bpm) || evt.bpm <= 0) {
      throw new RangeError(`Invalid tempo BPM (${String(evt.bpm)}): must be positive finite.`);
    }
    if (!Number.isInteger(evt.tick) || evt.tick < 0) {
      throw new RangeError(`Invalid tempo tick (${String(evt.tick)}): must be integer >= 0.`);
    }
    const prev = deduped[deduped.length - 1];
    if (prev && prev.tick === evt.tick) {
      deduped[deduped.length - 1] = evt;
    } else {
      deduped.push(evt);
    }
  }
  const first = deduped[0];
  if (!first || first.tick !== 0) {
    deduped.unshift({ tick: 0, bpm: first?.bpm ?? DEFAULT_TEMPO_BPM, source: 'default' });
  }
  return deduped;
}

export function normalizeTimeSignatureMap(
  timeSigMap: readonly MusicIrTimeSignatureEvent[],
): MusicIrTimeSignatureEvent[] {
  if (timeSigMap.length === 0) {
    return [
      {
        tick: 0,
        numerator: DEFAULT_TIME_SIGNATURE_NUMERATOR,
        denominator: DEFAULT_TIME_SIGNATURE_DENOMINATOR,
      },
    ];
  }
  const sorted = [...timeSigMap].sort((a, b) => a.tick - b.tick);
  const deduped: MusicIrTimeSignatureEvent[] = [];
  for (const evt of sorted) {
    if (!Number.isInteger(evt.tick) || evt.tick < 0) {
      throw new RangeError(`Invalid time signature tick (${String(evt.tick)}).`);
    }
    if (!Number.isInteger(evt.numerator) || evt.numerator <= 0) {
      throw new RangeError(`Invalid time signature numerator (${String(evt.numerator)}).`);
    }
    if (
      !Number.isInteger(evt.denominator) ||
      evt.denominator <= 0 ||
      (evt.denominator & (evt.denominator - 1)) !== 0
    ) {
      throw new RangeError(
        `Invalid time signature denominator (${String(evt.denominator)}): must be power of two.`,
      );
    }
    const prev = deduped[deduped.length - 1];
    if (prev && prev.tick === evt.tick) {
      deduped[deduped.length - 1] = evt;
    } else {
      deduped.push(evt);
    }
  }
  const first = deduped[0];
  if (!first || first.tick !== 0) {
    deduped.unshift({
      tick: 0,
      numerator: DEFAULT_TIME_SIGNATURE_NUMERATOR,
      denominator: DEFAULT_TIME_SIGNATURE_DENOMINATOR,
    });
  }
  return deduped;
}

/**
 * Builds pre-integrated piecewise tempo segments for O(log N) or O(N) exact time conversions.
 */
export function buildTempoSegments(
  ppq: number,
  tempoMap: readonly MusicIrTempoEvent[],
): TempoSegment[] {
  assertValidPpq(ppq);
  const normalized = normalizeTempoMap(tempoMap);
  const segments: TempoSegment[] = [];
  let accSeconds = 0;

  for (let i = 0; i < normalized.length; i += 1) {
    const cur = normalized[i]!;
    const next = normalized[i + 1];
    const secondsPerTick = 60.0 / (cur.bpm * ppq);
    if (next) {
      const deltaTicks = next.tick - cur.tick;
      const segEndSeconds = accSeconds + deltaTicks * secondsPerTick;
      segments.push({
        startTick: cur.tick,
        endTick: next.tick,
        startSeconds: accSeconds,
        endSeconds: segEndSeconds,
        bpm: cur.bpm,
        secondsPerTick,
      });
      accSeconds = segEndSeconds;
    } else {
      segments.push({
        startTick: cur.tick,
        endTick: null,
        startSeconds: accSeconds,
        endSeconds: null,
        bpm: cur.bpm,
        secondsPerTick,
      });
    }
  }
  return segments;
}

/** Rounds seconds cleanly to microsecond precision (6 decimals) to avoid noise artifacts. */
export function roundSeconds(seconds: number): number {
  return Math.round(seconds * 1_000_000) / 1_000_000;
}

/**
 * Converts an absolute musical tick to real-time seconds across a multi-tempo map.
 */
export function ticksToSeconds(
  tick: number,
  ppq: number = DEFAULT_MUSIC_IR_PPQ,
  tempoMap: readonly MusicIrTempoEvent[] = [{ tick: 0, bpm: DEFAULT_TEMPO_BPM }],
): number {
  if (!Number.isFinite(tick) || tick < 0) {
    throw new RangeError(`Tick must be finite and >= 0 (got ${String(tick)}).`);
  }
  const segments = buildTempoSegments(ppq, tempoMap);
  for (const seg of segments) {
    if (seg.endTick === null || tick <= seg.endTick) {
      return roundSeconds(seg.startSeconds + (tick - seg.startTick) * seg.secondsPerTick);
    }
  }
  const last = segments[segments.length - 1]!;
  return roundSeconds(last.startSeconds + (tick - last.startTick) * last.secondsPerTick);
}

/**
 * Converts a real-time timestamp in seconds to the nearest integer musical tick
 * using deterministic half-away-from-zero rounding across a multi-tempo map.
 */
export function secondsToTicks(
  seconds: number,
  ppq: number = DEFAULT_MUSIC_IR_PPQ,
  tempoMap: readonly MusicIrTempoEvent[] = [{ tick: 0, bpm: DEFAULT_TEMPO_BPM }],
): number {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError(`Seconds must be finite and >= 0 (got ${String(seconds)}).`);
  }
  const segments = buildTempoSegments(ppq, tempoMap);
  for (const seg of segments) {
    if (seg.endSeconds === null || seconds <= seg.endSeconds + 1e-12) {
      const clampedSec = Math.max(seg.startSeconds, seconds);
      const rawTicks = seg.startTick + (clampedSec - seg.startSeconds) / seg.secondsPerTick;
      return Math.max(0, Math.round(rawTicks));
    }
  }
  const last = segments[segments.length - 1]!;
  const rawTicks = last.startTick + (seconds - last.startSeconds) / last.secondsPerTick;
  return Math.max(0, Math.round(rawTicks));
}

/**
 * Converts a positive note interval `[onsetSeconds, offsetSeconds]` into integer
 * `(onsetTicks, durationTicks)` with guaranteed `durationTicks >= 1` for any positive duration.
 */
export function secondsRangeToTickRange(
  onsetSeconds: number,
  offsetSeconds: number,
  ppq: number = DEFAULT_MUSIC_IR_PPQ,
  tempoMap: readonly MusicIrTempoEvent[] = [{ tick: 0, bpm: DEFAULT_TEMPO_BPM }],
): { onsetTicks: number; durationTicks: number; offsetTicks: number; clampedMinDuration: boolean } {
  if (!Number.isFinite(onsetSeconds) || !Number.isFinite(offsetSeconds)) {
    throw new RangeError('Note timestamps must be finite numbers.');
  }
  if (onsetSeconds < 0 || offsetSeconds <= onsetSeconds) {
    throw new RangeError(
      `Invalid note range: onset (${onsetSeconds}s) must be >= 0 and < offset (${offsetSeconds}s).`,
    );
  }
  const onsetTicks = secondsToTicks(onsetSeconds, ppq, tempoMap);
  const rawOffsetTicks = secondsToTicks(offsetSeconds, ppq, tempoMap);
  const clampedMinDuration = rawOffsetTicks <= onsetTicks;
  const durationTicks = Math.max(1, rawOffsetTicks - onsetTicks);
  return {
    onsetTicks,
    durationTicks,
    offsetTicks: onsetTicks + durationTicks,
    clampedMinDuration,
  };
}

/**
 * Computes real-time `(onsetSeconds, offsetSeconds, durationSeconds)` for a note span
 * across arbitrary tempo changes occurring inside or before the note.
 */
export function tickRangeToSecondsRange(
  onsetTicks: number,
  durationTicks: number,
  ppq: number = DEFAULT_MUSIC_IR_PPQ,
  tempoMap: readonly MusicIrTempoEvent[] = [{ tick: 0, bpm: DEFAULT_TEMPO_BPM }],
): { onsetSeconds: number; offsetSeconds: number; durationSeconds: number } {
  if (!Number.isInteger(onsetTicks) || onsetTicks < 0) {
    throw new RangeError(`onsetTicks must be an integer >= 0 (got ${String(onsetTicks)}).`);
  }
  if (!Number.isInteger(durationTicks) || durationTicks <= 0) {
    throw new RangeError(`durationTicks must be an integer > 0 (got ${String(durationTicks)}).`);
  }
  const onsetSeconds = ticksToSeconds(onsetTicks, ppq, tempoMap);
  const offsetSeconds = ticksToSeconds(onsetTicks + durationTicks, ppq, tempoMap);
  return {
    onsetSeconds,
    offsetSeconds,
    durationSeconds: roundSeconds(Math.max(0, offsetSeconds - onsetSeconds)),
  };
}

/** Computes exact ticks per beat and ticks per measure for a given PPQ & time signature. */
export function getTicksPerBarAndBeat(
  ppq: number,
  numerator: number,
  denominator: number,
): { ticksPerBeat: number; barDurationTicks: number } {
  assertValidPpq(ppq);
  const ticksPerBeat = (ppq * 4) / denominator;
  const barDurationTicks = ticksPerBeat * numerator;
  return { ticksPerBeat, barDurationTicks };
}

/**
 * Computes the 1-indexed bar, beat, and tick offsets for any absolute musical tick,
 * accurately handling mid-piece time signature changes.
 */
export function getBarBeatPosition(
  tick: number,
  ppq: number = DEFAULT_MUSIC_IR_PPQ,
  timeSigMap: readonly MusicIrTimeSignatureEvent[] = [
    {
      tick: 0,
      numerator: DEFAULT_TIME_SIGNATURE_NUMERATOR,
      denominator: DEFAULT_TIME_SIGNATURE_DENOMINATOR,
    },
  ],
): BarBeatPosition {
  if (!Number.isInteger(tick) || tick < 0) {
    throw new RangeError(`Tick must be an integer >= 0 (got ${String(tick)}).`);
  }
  const normalized = normalizeTimeSignatureMap(timeSigMap);

  let currentBar = 1;
  let segmentStartTick = 0;

  for (let i = 0; i < normalized.length; i += 1) {
    const cur = normalized[i]!;
    const next = normalized[i + 1];
    const { ticksPerBeat, barDurationTicks } = getTicksPerBarAndBeat(
      ppq,
      cur.numerator,
      cur.denominator,
    );

    if (!next || tick < next.tick) {
      const offsetInSegment = tick - segmentStartTick;
      const barsElapsed = Math.floor(offsetInSegment / barDurationTicks);
      const barStartTick = Math.round(segmentStartTick + barsElapsed * barDurationTicks);
      const tickInBar = tick - barStartTick;
      const beatIndex = Math.floor(tickInBar / ticksPerBeat);
      const tickInBeat = Math.round(tickInBar - beatIndex * ticksPerBeat);
      return {
        bar: currentBar + barsElapsed,
        beat: beatIndex + 1,
        tickInBeat,
        tickInBar,
        barStartTick,
        barDurationTicks,
        ticksPerBeat,
        timeSignature: {
          numerator: cur.numerator,
          denominator: cur.denominator,
        },
      };
    }

    // Advance complete/partial bars up to the next time signature change tick
    const segSpanTicks = next.tick - segmentStartTick;
    const barsInSeg = Math.max(1, Math.ceil(segSpanTicks / barDurationTicks));
    currentBar += barsInSeg;
    segmentStartTick = next.tick;
  }

  // Unreachable because final entry has next === undefined
  throw new Error('Failed to compute bar/beat position.');
}

/**
 * Splits a note interval `[onsetTicks, onsetTicks + durationTicks)` across every measure
 * boundary it crosses — critical for Piano Roll grid clipping and future MusicXML ties.
 */
export function splitNoteAcrossMeasures(
  onsetTicks: number,
  durationTicks: number,
  ppq: number = DEFAULT_MUSIC_IR_PPQ,
  timeSigMap: readonly MusicIrTimeSignatureEvent[] = [
    {
      tick: 0,
      numerator: DEFAULT_TIME_SIGNATURE_NUMERATOR,
      denominator: DEFAULT_TIME_SIGNATURE_DENOMINATOR,
    },
  ],
): MeasureSpanSlice[] {
  if (!Number.isInteger(onsetTicks) || onsetTicks < 0) {
    throw new RangeError(`onsetTicks must be an integer >= 0 (got ${String(onsetTicks)}).`);
  }
  if (!Number.isInteger(durationTicks) || durationTicks <= 0) {
    throw new RangeError(`durationTicks must be an integer > 0 (got ${String(durationTicks)}).`);
  }
  const normalized = normalizeTimeSignatureMap(timeSigMap);
  const noteEndTick = onsetTicks + durationTicks;
  const slices: MeasureSpanSlice[] = [];
  let cursor = onsetTicks;

  while (cursor < noteEndTick) {
    const pos = getBarBeatPosition(cursor, ppq, normalized);
    // Respect an early bar boundary if a time signature change occurs inside this bar
    const nextTsChange = normalized.find((ts) => ts.tick > cursor);
    const nominalBarEnd = Math.round(pos.barStartTick + pos.barDurationTicks);
    const effectiveBarEnd =
      nextTsChange && nextTsChange.tick < nominalBarEnd ? nextTsChange.tick : nominalBarEnd;
    const sliceEnd = Math.min(noteEndTick, effectiveBarEnd);
    const sliceDur = sliceEnd - cursor;

    slices.push({
      bar: pos.bar,
      barStartTick: pos.barStartTick,
      barEndTick: effectiveBarEnd,
      sliceStartTick: cursor,
      sliceEndTick: sliceEnd,
      sliceDurationTicks: sliceDur,
      isFirstSlice: slices.length === 0,
      isLastSlice: sliceEnd >= noteEndTick,
      tiedToNext: sliceEnd < noteEndTick,
      tiedFromPrevious: slices.length > 0,
    });
    cursor = sliceEnd;
  }

  return slices;
}

/**
 * Computes the minimum timeline duration (in ticks) needed to bound all notes and control events.
 */
export function computeMinimumDocumentDurationTicks(doc: {
  tracks: readonly {
    notes: readonly { onset_ticks: number; duration_ticks: number }[];
    control_events: readonly { tick: number }[];
  }[];
}): number {
  let maxTick = 0;
  for (const track of doc.tracks) {
    for (const note of track.notes) {
      const endTick = note.onset_ticks + note.duration_ticks;
      if (endTick > maxTick) maxTick = endTick;
    }
    for (const ctrl of track.control_events) {
      if (ctrl.tick > maxTick) maxTick = ctrl.tick;
    }
  }
  return maxTick;
}

/**
 * Returns a new Music IR score document whose cached `onset_seconds`, `duration_seconds`,
 * `time_seconds`, and `duration_seconds` (document) are deterministically synchronized
 * from the canonical integer tick timeline and `tempo_map` (pure, non-mutating).
 */
export function synchronizeDerivedSeconds(doc: MusicIrScoreDocument): MusicIrScoreDocument {
  const durationTicks = Math.max(doc.duration_ticks, computeMinimumDocumentDurationTicks(doc));
  const durationSeconds = ticksToSeconds(durationTicks, doc.ppq, doc.tempo_map);

  return {
    ...doc,
    duration_ticks: durationTicks,
    duration_seconds: durationSeconds,
    tracks: doc.tracks.map((track) => ({
      ...track,
      notes: track.notes.map((note) => {
        const range = tickRangeToSecondsRange(
          note.onset_ticks,
          note.duration_ticks,
          doc.ppq,
          doc.tempo_map,
        );
        return {
          ...note,
          onset_seconds: range.onsetSeconds,
          duration_seconds: range.durationSeconds,
        };
      }),
      control_events: track.control_events.map((ctrl) => ({
        ...ctrl,
        time_seconds: ticksToSeconds(ctrl.tick, doc.ppq, doc.tempo_map),
      })),
    })),
  };
}
