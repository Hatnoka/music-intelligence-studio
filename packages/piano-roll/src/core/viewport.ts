/**
 * Piano Roll Viewport State & Cursor-Anchored Zoom / Scroll / Fit Transforms.
 *
 * Strictly decoupled from Canonical Music IR: changing zoom or scroll never touches musical data
 * or editor selection.
 */

import type { MusicIrNoteEvent } from '@mis/music-ir';
import { PIANO_KEY_COUNT, PIANO_KEY_MAX_MIDI, clampPianoMidi, midiToRowIndex } from './pitch.js';

export interface PianoRollViewport {
  /** Horizontal scroll offset in CSS pixels (>= 0). */
  readonly scrollX: number;
  /** Vertical scroll offset in CSS pixels (>= 0). */
  readonly scrollY: number;
  /** Horizontal zoom scale: CSS pixels per canonical musical tick. */
  readonly pixelsPerTick: number;
  /** Vertical zoom scale: CSS pixels per MIDI semitone row. */
  readonly rowHeightPx: number;
  /** Visible grid width in CSS pixels (excluding left piano keyboard). */
  readonly width: number;
  /** Visible grid height in CSS pixels (excluding top timeline ruler). */
  readonly height: number;
}

export interface ViewportLimits {
  readonly minPixelsPerTick: number;
  readonly maxPixelsPerTick: number;
  readonly minRowHeightPx: number;
  readonly maxRowHeightPx: number;
}

export const DEFAULT_VIEWPORT_LIMITS: Readonly<ViewportLimits> = Object.freeze({
  minPixelsPerTick: 0.015, // ~7.2 px per quarter note @ 480 PPQ (overview of long pieces)
  maxPixelsPerTick: 1.5, // 720 px per quarter note @ 480 PPQ (micro-editing precision)
  minRowHeightPx: 8,
  maxRowHeightPx: 40,
});

export function createDefaultViewport(
  width = 1000,
  height = 560,
  ppq = 480,
): PianoRollViewport {
  const rowHeightPx = 16;
  const pixelsPerTick = 96 / Math.max(24, ppq); // 96 px per quarter note default
  // Center vertically around Middle C4 (MIDI 60)
  const middleCRow = midiToRowIndex(60);
  const totalHeight = PIANO_KEY_COUNT * rowHeightPx;
  const targetScrollY = Math.max(
    0,
    Math.min(Math.max(0, totalHeight - height), middleCRow * rowHeightPx - height * 0.45),
  );
  return {
    scrollX: 0,
    scrollY: targetScrollY,
    pixelsPerTick,
    rowHeightPx,
    width: Math.max(100, width),
    height: Math.max(100, height),
  };
}

export function getMaxScrollY(viewport: PianoRollViewport): number {
  return Math.max(0, PIANO_KEY_COUNT * viewport.rowHeightPx - viewport.height);
}

export function getMaxScrollX(viewport: PianoRollViewport, totalTimelineTicks: number): number {
  const contentWidth = Math.max(0, totalTimelineTicks) * viewport.pixelsPerTick;
  return Math.max(0, contentWidth - viewport.width * 0.75);
}

export function clampViewport(
  viewport: PianoRollViewport,
  totalTimelineTicks: number,
  limits: ViewportLimits = DEFAULT_VIEWPORT_LIMITS,
): PianoRollViewport {
  const pixelsPerTick = Math.max(
    limits.minPixelsPerTick,
    Math.min(limits.maxPixelsPerTick, viewport.pixelsPerTick),
  );
  const rowHeightPx = Math.max(
    limits.minRowHeightPx,
    Math.min(limits.maxRowHeightPx, viewport.rowHeightPx),
  );
  const width = Math.max(100, viewport.width);
  const height = Math.max(100, viewport.height);
  const next: PianoRollViewport = { ...viewport, pixelsPerTick, rowHeightPx, width, height };
  return {
    ...next,
    scrollX: Math.max(0, Math.min(getMaxScrollX(next, totalTimelineTicks), viewport.scrollX)),
    scrollY: Math.max(0, Math.min(getMaxScrollY(next), viewport.scrollY)),
  };
}

/**
 * Zooms horizontally while keeping the musical tick directly underneath `anchorClientX`
 * (relative to grid left edge) pinned in place.
 */
export function zoomHorizontalAt(
  viewport: PianoRollViewport,
  factor: number,
  anchorX: number,
  totalTimelineTicks: number,
  limits: ViewportLimits = DEFAULT_VIEWPORT_LIMITS,
): PianoRollViewport {
  const safeAnchorX = Math.max(0, Math.min(viewport.width, anchorX));
  const anchorTick = (viewport.scrollX + safeAnchorX) / viewport.pixelsPerTick;
  const nextPpt = Math.max(
    limits.minPixelsPerTick,
    Math.min(limits.maxPixelsPerTick, viewport.pixelsPerTick * factor),
  );
  const nextScrollX = anchorTick * nextPpt - safeAnchorX;
  return clampViewport(
    { ...viewport, pixelsPerTick: nextPpt, scrollX: nextScrollX },
    totalTimelineTicks,
    limits,
  );
}

/**
 * Zooms vertically while keeping the pitch row directly underneath `anchorY`
 * (relative to grid top edge) pinned in place.
 */
export function zoomVerticalAt(
  viewport: PianoRollViewport,
  factor: number,
  anchorY: number,
  totalTimelineTicks: number,
  limits: ViewportLimits = DEFAULT_VIEWPORT_LIMITS,
): PianoRollViewport {
  const safeAnchorY = Math.max(0, Math.min(viewport.height, anchorY));
  const anchorRow = (viewport.scrollY + safeAnchorY) / viewport.rowHeightPx;
  const nextRowH = Math.max(
    limits.minRowHeightPx,
    Math.min(limits.maxRowHeightPx, viewport.rowHeightPx * factor),
  );
  const nextScrollY = anchorRow * nextRowH - safeAnchorY;
  return clampViewport(
    { ...viewport, rowHeightPx: nextRowH, scrollY: nextScrollY },
    totalTimelineTicks,
    limits,
  );
}

export function scrollViewportBy(
  viewport: PianoRollViewport,
  deltaX: number,
  deltaY: number,
  totalTimelineTicks: number,
): PianoRollViewport {
  return clampViewport(
    { ...viewport, scrollX: viewport.scrollX + deltaX, scrollY: viewport.scrollY + deltaY },
    totalTimelineTicks,
  );
}

/**
 * Fits both horizontal zoom and vertical pitch framing cleanly around a list of notes
 * (used for both Fit to Project and Fit to Selection).
 */
export function fitViewportToNotes(
  viewport: PianoRollViewport,
  notes: readonly MusicIrNoteEvent[],
  fallbackDurationTicks: number,
  ppq = 480,
  limits: ViewportLimits = DEFAULT_VIEWPORT_LIMITS,
): PianoRollViewport {
  if (notes.length === 0) {
    const span = Math.max(ppq * 8, fallbackDurationTicks);
    const nextPpt = (viewport.width * 0.9) / span;
    return clampViewport(
      { ...viewport, scrollX: 0, pixelsPerTick: nextPpt },
      span + ppq * 4,
      limits,
    );
  }

  let minTick = Infinity;
  let maxTick = 0;
  let minMidi = PIANO_KEY_MAX_MIDI;
  let maxMidi = 21;

  for (const n of notes) {
    if (n.onset_ticks < minTick) minTick = n.onset_ticks;
    const end = n.onset_ticks + n.duration_ticks;
    if (end > maxTick) maxTick = end;
    if (n.pitch_midi < minMidi) minMidi = n.pitch_midi;
    if (n.pitch_midi > maxMidi) maxMidi = n.pitch_midi;
  }

  const tickPadding = Math.max(ppq, Math.round((maxTick - minTick) * 0.08));
  const targetStartTick = Math.max(0, minTick - tickPadding);
  const targetSpanTicks = Math.max(ppq * 2, maxTick - targetStartTick + tickPadding);
  const nextPpt = Math.max(
    limits.minPixelsPerTick,
    Math.min(limits.maxPixelsPerTick, (viewport.width * 0.94) / targetSpanTicks),
  );

  const paddedLow = clampPianoMidi(minMidi - 3);
  const paddedHigh = clampPianoMidi(maxMidi + 3);
  const rowSpan = Math.max(12, paddedHigh - paddedLow + 1);
  const nextRowH = Math.max(
    limits.minRowHeightPx,
    Math.min(limits.maxRowHeightPx, viewport.height / rowSpan),
  );

  const centerMidi = (paddedLow + paddedHigh) / 2;
  const centerRow = midiToRowIndex(centerMidi);
  const totalTicks = Math.max(fallbackDurationTicks, maxTick + ppq * 8);

  return clampViewport(
    {
      ...viewport,
      pixelsPerTick: nextPpt,
      rowHeightPx: nextRowH,
      scrollX: targetStartTick * nextPpt,
      scrollY: centerRow * nextRowH - viewport.height / 2,
    },
    totalTicks,
    limits,
  );
}
