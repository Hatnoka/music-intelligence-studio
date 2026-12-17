/**
 * Multi-Meter & Multi-Tempo Visible Timeline Grid Line Generator.
 *
 * Computes bar lines, beat lines, minor subdivision lines, time signature change markers,
 * and tempo change markers strictly within `[startTick, endTick]` with automatic density
 * thinning when zoomed far out so 10,000-bar scores never stall the UI thread.
 */

import {
  getTicksPerBarAndBeat,
  normalizeTempoMap,
  normalizeTimeSignatureMap,
  type MusicIrTempoEvent,
  type MusicIrTimeSignatureEvent,
} from '@mis/music-ir';
import { getSnapStepTicks, type SnapDivision } from './snap.js';

export type GridLineKind = 'bar' | 'beat' | 'subdivision';

export interface TimelineGridLine {
  readonly tick: number;
  readonly kind: GridLineKind;
  readonly barNumber?: number;
  readonly beatNumber?: number;
}

export interface TimelineGridMarkers {
  readonly lines: TimelineGridLine[];
  readonly tempoChanges: readonly MusicIrTempoEvent[];
  readonly timeSignatureChanges: readonly MusicIrTimeSignatureEvent[];
}

const MIN_SUBDIVISION_PX = 8;
const MIN_BEAT_PX = 10;
const MIN_BAR_LABEL_PX = 24;

export function computeVisibleGrid(params: {
  startTick: number;
  endTick: number;
  ppq: number;
  timeSignatureMap: readonly MusicIrTimeSignatureEvent[];
  tempoMap: readonly MusicIrTempoEvent[];
  snapDivision: SnapDivision;
  pixelsPerTick: number;
}): TimelineGridMarkers {
  const { ppq, pixelsPerTick } = params;
  const startTick = Math.max(0, Math.floor(params.startTick));
  const endTick = Math.max(startTick + 1, Math.ceil(params.endTick));

  const tsMap = normalizeTimeSignatureMap(params.timeSignatureMap);
  const tempoMap = normalizeTempoMap(params.tempoMap);

  const lines: TimelineGridLine[] = [];
  const rawSubStep = getSnapStepTicks(params.snapDivision, ppq);
  const subStep = rawSubStep !== null && rawSubStep * pixelsPerTick >= MIN_SUBDIVISION_PX
    ? rawSubStep
    : null;

  let currentBar = 1;
  let segStartTick = 0;

  for (let i = 0; i < tsMap.length; i += 1) {
    const cur = tsMap[i]!;
    const next = tsMap[i + 1];
    const segEndTick = next ? next.tick : endTick;

    const { ticksPerBeat, barDurationTicks } = getTicksPerBarAndBeat(
      ppq,
      cur.numerator,
      cur.denominator,
    );
    const barPx = barDurationTicks * pixelsPerTick;
    const beatPx = ticksPerBeat * pixelsPerTick;
    const drawBeats = beatPx >= MIN_BEAT_PX;
    const drawSubs = subStep !== null && subStep < ticksPerBeat - 1e-6;

    // Determine bar stride when zoomed extremely far out (1, 2, 4, 8, 16...)
    let barStride = 1;
    while (barPx * barStride < MIN_BAR_LABEL_PX && barStride < 1024) {
      barStride *= 2;
    }

    if (segEndTick < startTick) {
      const barsInSeg = Math.max(1, Math.ceil((segEndTick - segStartTick) / barDurationTicks));
      currentBar += barsInSeg;
      segStartTick = segEndTick;
      continue;
    }

    if (segStartTick > endTick) {
      break;
    }

    const firstBarOffset = Math.max(0, Math.floor((startTick - segStartTick) / barDurationTicks));
    let barIdxInSeg = firstBarOffset;

    while (true) {
      const barTick = Math.round(segStartTick + barIdxInSeg * barDurationTicks);
      if (barTick > endTick || (next && barTick >= next.tick)) {
        break;
      }
      const barNumber = currentBar + barIdxInSeg;

      if (barTick >= startTick && (barStride === 1 || (barNumber - 1) % barStride === 0)) {
        lines.push({ tick: barTick, kind: 'bar', barNumber });
      }

      if (barStride === 1 && drawBeats) {
        const effectiveBarEnd = Math.min(
          endTick,
          next ? next.tick : endTick,
          Math.round(barTick + barDurationTicks),
        );

        for (let b = 1; b < cur.numerator; b += 1) {
          const beatTick = Math.round(barTick + b * ticksPerBeat);
          if (beatTick >= effectiveBarEnd) break;
          if (beatTick >= startTick) {
            lines.push({ tick: beatTick, kind: 'beat', barNumber, beatNumber: b + 1 });
          }
        }

        if (drawSubs && subStep !== null) {
          let k = 1;
          while (true) {
            const subTick = Math.round(barTick + k * subStep);
            if (subTick >= effectiveBarEnd) break;
            if (subTick >= startTick) {
              // Skip if subTick coincides with a beat line
              const distToBeat = Math.abs(((subTick - barTick) % ticksPerBeat));
              const isOnBeat = distToBeat < 0.5 || Math.abs(distToBeat - ticksPerBeat) < 0.5;
              if (!isOnBeat) {
                lines.push({ tick: subTick, kind: 'subdivision' });
              }
            }
            k += 1;
            if (k > 256) break;
          }
        }
      }

      barIdxInSeg += barStride === 1 ? 1 : barStride - ((barNumber - 1) % barStride);
    }

    if (next) {
      const barsInSeg = Math.max(1, Math.ceil((next.tick - segStartTick) / barDurationTicks));
      currentBar += barsInSeg;
      segStartTick = next.tick;
    }
  }

  const visibleTempos = tempoMap.filter((t) => t.tick >= startTick - ppq * 4 && t.tick <= endTick + ppq * 4);
  const visibleTs = tsMap.filter((t) => t.tick >= startTick - ppq * 4 && t.tick <= endTick + ppq * 4);

  return {
    lines,
    tempoChanges: visibleTempos,
    timeSignatureChanges: visibleTs,
  };
}
