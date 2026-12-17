/**
 * Pure Hit-Testing & Marquee Selection Queries Against `NoteSpatialIndex`.
 *
 * Scales resize handle tolerance automatically on narrow notes so dragging a very short note's
 * body remains ergonomic without colliding with left/right resize handles.
 */

import type { MusicIrControlEvent, MusicIrNoteEvent } from '@mis/music-ir';
import { DEFAULT_VELOCITY_POLICY } from '@mis/piano-playback';
import { midiToY, noteToRect, tickToX, xToTick, yToMidi } from '../core/coordinates.js';
import { PIANO_88_KEYS, PIANO_WHITE_KEY_SPANS, clampPianoMidi } from '../core/pitch.js';
import type { PianoRollViewport } from '../core/viewport.js';
import type { ControlEventIndex } from '../performance/control-index.js';
import type { NoteSpatialIndex } from '../performance/spatial-index.js';
import type { NormalizedRect, ResizeEdge } from '../state/editor-state.js';

export type HitZone = 'body' | 'resize-left' | 'resize-right';

export interface NoteHitResult {
  readonly note: MusicIrNoteEvent;
  readonly zone: HitZone;
  readonly edge: ResizeEdge | null;
}

const DEFAULT_HANDLE_PX = 7;

export function hitTestNoteAtPoint(
  spatialIndex: NoteSpatialIndex,
  x: number,
  y: number,
  viewport: PianoRollViewport,
  handlePx = DEFAULT_HANDLE_PX,
): NoteHitResult | null {
  const midi = yToMidi(y, viewport);
  const marginTicks = Math.max(1, Math.ceil(6 / viewport.pixelsPerTick));
  const tick = xToTick(x, viewport);
  const candidates = spatialIndex.queryVisible(
    Math.max(0, tick - marginTicks),
    tick + marginTicks,
    midi,
    midi,
  );

  // Iterate reverse so topmost/latest-drawn note wins on same-pitch overlaps
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const note = candidates[i]!;
    const rect = noteToRect(note, viewport);
    if (x >= rect.x - 1 && x <= rect.x + rect.width + 1 && y >= rect.y - 1 && y <= rect.y + rect.height + 1) {
      const effectiveHandle = rect.width >= handlePx * 3 ? handlePx : Math.floor(rect.width * 0.25);
      if (effectiveHandle >= 2 && x <= rect.x + effectiveHandle) {
        return { note, zone: 'resize-left', edge: 'left' };
      }
      if (effectiveHandle >= 2 && x >= rect.x + rect.width - effectiveHandle) {
        return { note, zone: 'resize-right', edge: 'right' };
      }
      return { note, zone: 'body', edge: null };
    }
  }
  return null;
}

export function queryNotesIntersectingMarquee(
  spatialIndex: NoteSpatialIndex,
  marqueeRect: NormalizedRect,
  viewport: PianoRollViewport,
): MusicIrNoteEvent[] {
  const startTick = Math.floor(xToTick(marqueeRect.x, viewport));
  const endTick = Math.ceil(xToTick(marqueeRect.x + marqueeRect.width, viewport));
  const maxMidi = yToMidi(marqueeRect.y, viewport);
  const minMidi = yToMidi(marqueeRect.y + marqueeRect.height, viewport);

  return spatialIndex.queryVisible(
    Math.max(0, startTick),
    Math.max(0, endTick),
    Math.min(minMidi, maxMidi),
    Math.max(minMidi, maxMidi),
  );
}

export const LANE_PADDING_Y = 8;
/** Visual placeholder reference height ONLY for `velocity === null` (never persisted as 80!). */
export const NULL_VELOCITY_VISUAL_REF = DEFAULT_VELOCITY_POLICY.defaultMidiVelocity;

export function velocityToLaneY(velocity: number, laneHeight: number): number {
  const usable = Math.max(1, laneHeight - LANE_PADDING_Y * 2);
  const clamped = Math.max(1, Math.min(127, velocity));
  const norm = (clamped - 1) / 126;
  return LANE_PADDING_Y + (1 - norm) * usable;
}

export function laneYToVelocity(y: number, laneHeight: number): number {
  const usable = Math.max(1, laneHeight - LANE_PADDING_Y * 2);
  const norm = Math.max(0, Math.min(1, 1 - (y - LANE_PADDING_Y) / usable));
  return Math.max(1, Math.min(127, Math.round(1 + norm * 126)));
}

export function cc64ToLaneY(value: number, laneHeight: number): number {
  const usable = Math.max(1, laneHeight - LANE_PADDING_Y * 2);
  const clamped = Math.max(0, Math.min(127, value));
  const norm = clamped / 127;
  return LANE_PADDING_Y + (1 - norm) * usable;
}

export function laneYToCc64(y: number, laneHeight: number): number {
  const usable = Math.max(1, laneHeight - LANE_PADDING_Y * 2);
  const norm = Math.max(0, Math.min(1, 1 - (y - LANE_PADDING_Y) / usable));
  return Math.max(0, Math.min(127, Math.round(norm * 127)));
}

/**
 * Hit-tests the 88-key proportional left piano keyboard (black keys checked first because they
 * visually overlay their adjacent white keys' proportional spans).
 */
export function hitTestPianoKeyboard(
  x: number,
  y: number,
  keyboardWidth: number,
  viewport: PianoRollViewport,
): number {
  const { rowHeightPx, scrollY } = viewport;
  const blackW = Math.round(keyboardWidth * 0.62);

  if (x >= 0 && x <= blackW) {
    for (const key of PIANO_88_KEYS) {
      if (!key.isBlack) continue;
      const top = midiToY(key.midi, viewport);
      if (y >= top && y <= top + rowHeightPx) {
        return key.midi;
      }
    }
  }

  for (const wk of PIANO_WHITE_KEY_SPANS) {
    const top = wk.topRowUnit * rowHeightPx - scrollY;
    const bot = wk.bottomRowUnit * rowHeightPx - scrollY;
    if (y >= top && y <= bot) {
      return wk.midi;
    }
  }

  return clampPianoMidi(yToMidi(y, viewport));
}

export function hitTestVelocityStem(
  x: number,
  y: number,
  laneHeight: number,
  spatialIndex: NoteSpatialIndex,
  viewport: PianoRollViewport,
  selectedIds: ReadonlySet<string>,
  tolerancePx = 8,
  scratch: MusicIrNoteEvent[] = [],
): MusicIrNoteEvent | null {
  const marginTicks = Math.max(1, Math.ceil(tolerancePx / Math.max(0.001, viewport.pixelsPerTick)));
  const centerTick = xToTick(x, viewport);
  spatialIndex.queryByOnsetRangeInto(
    Math.max(0, Math.floor(centerTick - marginTicks)),
    Math.ceil(centerTick + marginTicks),
    scratch,
  );
  if (scratch.length === 0) return null;

  let best: MusicIrNoteEvent | null = null;
  let bestSelected = false;
  let bestDx = Infinity;
  let bestDy = Infinity;

  for (let i = 0; i < scratch.length; i += 1) {
    const note = scratch[i]!;
    const nx = tickToX(note.onset_ticks, viewport);
    const dx = Math.abs(nx - x);
    if (dx > tolerancePx) continue;
    const isSel = selectedIds.has(note.note_id);
    const capY = velocityToLaneY(note.velocity ?? NULL_VELOCITY_VISUAL_REF, laneHeight);
    const dy = Math.abs(capY - y);

    const better =
      best === null ||
      (isSel && !bestSelected) ||
      (isSel === bestSelected && (dx < bestDx - 1.5 || (Math.abs(dx - bestDx) <= 1.5 && dy < bestDy)));
    if (better) {
      best = note;
      bestSelected = isSel;
      bestDx = dx;
      bestDy = dy;
    }
  }
  return best;
}

export function hitTestCc64Event(
  x: number,
  y: number,
  laneHeight: number,
  controlIndex: ControlEventIndex,
  viewport: PianoRollViewport,
  selectedIds: ReadonlySet<string>,
  radiusPx = 10,
  scratch: MusicIrControlEvent[] = [],
): MusicIrControlEvent | null {
  const marginTicks = Math.max(1, Math.ceil(radiusPx / Math.max(0.001, viewport.pixelsPerTick)));
  const centerTick = xToTick(x, viewport);
  controlIndex.queryVisibleInto(
    Math.max(0, Math.floor(centerTick - marginTicks)),
    Math.ceil(centerTick + marginTicks),
    scratch,
  );
  if (scratch.length === 0) return null;

  const maxDistSq = radiusPx * radiusPx;
  let best: MusicIrControlEvent | null = null;
  let bestSelected = false;
  let bestDistSq = Infinity;

  for (let i = 0; i < scratch.length; i += 1) {
    const ce = scratch[i]!;
    const cx = tickToX(ce.tick, viewport);
    const cy = cc64ToLaneY(ce.value, laneHeight);
    const dx = cx - x;
    const dy = cy - y;
    const dSq = dx * dx + dy * dy;
    if (dSq > maxDistSq) continue;
    const isSel = selectedIds.has(ce.event_id);
    if (
      best === null ||
      (isSel && !bestSelected) ||
      (isSel === bestSelected && dSq <= bestDistSq)
    ) {
      best = ce;
      bestSelected = isSel;
      bestDistSq = dSq;
    }
  }
  return best;
}
