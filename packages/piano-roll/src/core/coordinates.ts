/**
 * Pure Coordinate Transformations Between Canonical Music IR `(tick, pitch_midi)`
 * and Piano Roll Grid CSS Pixels `(x, y)`.
 *
 * Pixels are strictly a derived presentation projection of integer ticks and MIDI pitch.
 */

import type { MusicIrNoteEvent } from '@mis/music-ir';
import {
  PIANO_KEY_COUNT,
  PIANO_KEY_MAX_MIDI,
  PIANO_KEY_MIN_MIDI,
  clampPianoMidi,
  midiToRowIndex,
} from './pitch.js';
import type { PianoRollViewport } from './viewport.js';

export interface PixelRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export function tickToX(tick: number, viewport: PianoRollViewport): number {
  return tick * viewport.pixelsPerTick - viewport.scrollX;
}

export function xToTick(x: number, viewport: PianoRollViewport): number {
  return Math.max(0, (x + viewport.scrollX) / viewport.pixelsPerTick);
}

export function xToIntegerTick(x: number, viewport: PianoRollViewport): number {
  return Math.max(0, Math.round(xToTick(x, viewport)));
}

export function midiToY(midi: number, viewport: PianoRollViewport): number {
  return midiToRowIndex(midi) * viewport.rowHeightPx - viewport.scrollY;
}

export function yToMidi(y: number, viewport: PianoRollViewport): number {
  const rowIndex = Math.floor((y + viewport.scrollY) / viewport.rowHeightPx);
  return clampPianoMidi(PIANO_KEY_MAX_MIDI - rowIndex);
}

export function getTotalGridHeight(viewport: PianoRollViewport): number {
  return PIANO_KEY_COUNT * viewport.rowHeightPx;
}

export function getTotalGridWidth(totalTimelineTicks: number, viewport: PianoRollViewport): number {
  return Math.max(0, totalTimelineTicks) * viewport.pixelsPerTick;
}

export function noteToRect(
  note: Pick<MusicIrNoteEvent, 'onset_ticks' | 'duration_ticks' | 'pitch_midi'>,
  viewport: PianoRollViewport,
): PixelRect {
  const x = tickToX(note.onset_ticks, viewport);
  const rawW = note.duration_ticks * viewport.pixelsPerTick;
  const width = Math.max(3, rawW - 0.5);
  const y = midiToY(note.pitch_midi, viewport) + 1;
  const height = Math.max(2, viewport.rowHeightPx - 2);
  return { x, y, width, height };
}

export function getVisibleTickRange(
  viewport: PianoRollViewport,
  overscanPx = 40,
): { startTick: number; endTick: number } {
  const startTick = Math.max(0, Math.floor((viewport.scrollX - overscanPx) / viewport.pixelsPerTick));
  const endTick = Math.ceil((viewport.scrollX + viewport.width + overscanPx) / viewport.pixelsPerTick);
  return { startTick, endTick };
}

export function getVisiblePitchRange(
  viewport: PianoRollViewport,
  overscanRows = 1,
): { minMidi: number; maxMidi: number } {
  const topRow = Math.floor(viewport.scrollY / viewport.rowHeightPx) - overscanRows;
  const bottomRow = Math.ceil((viewport.scrollY + viewport.height) / viewport.rowHeightPx) + overscanRows;
  const maxMidi = Math.min(PIANO_KEY_MAX_MIDI, Math.max(PIANO_KEY_MIN_MIDI, PIANO_KEY_MAX_MIDI - topRow));
  const minMidi = Math.min(maxMidi, Math.max(PIANO_KEY_MIN_MIDI, PIANO_KEY_MAX_MIDI - bottomRow));
  return { minMidi, maxMidi };
}
