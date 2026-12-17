/**
 * High-Performance Layered HTML5 Canvas 2D Piano Roll Renderer.
 *
 * Architectural Rationale (3-Layer Grid Separation):
 * - Layer 0 (`renderGridLayer`): Pitch row zebra stripes + bar/beat/subdivision lines.
 *   Redraws ONLY on viewport/zoom/snap/time-signature change.
 * - Layer 1 (`renderNotesLayer`): Spatially culled `MusicIrNoteEvent` rectangles + transient ghosts.
 *   Uses reusable scratch buffers (`NoteSpatialIndex.queryVisibleInto`) for zero per-frame allocations.
 *   Redraws ONLY on document/selection/viewport/drag change — NEVER when the playhead moves!
 * - Layer 2 (`renderOverlayLayer`): Playhead line + active sounding note highlights + marquee box.
 *   Runs inside `requestAnimationFrame` per display frame with `O(activeVoices)` cost regardless
 *   of whether the score contains 100 or 50,000 notes!
 * - Plus dedicated `renderKeyboardCanvas` (88-key `A0..C8` synchronized 1:1 with `midiToY`)
 *   and `renderRulerCanvas` (bar numbers, tempo badges, time-signature badges, playhead handle).
 */

import type {
  MusicIrNoteEvent,
  MusicIrTempoEvent,
  MusicIrTimeSignatureEvent,
} from '@mis/music-ir';
import {
  getVisiblePitchRange,
  getVisibleTickRange,
  midiToY,
  tickToX,
} from '../core/coordinates.js';
import {
  PIANO_88_KEYS,
  PIANO_WHITE_KEY_SPANS,
  isBlackKey,
  midiToPitchLabel,
} from '../core/pitch.js';
import { computeVisibleGrid, type TimelineGridMarkers } from '../core/timeline-grid.js';
import type { SnapDivision } from '../core/snap.js';
import type { PianoRollViewport } from '../core/viewport.js';
import type { NoteSpatialIndex } from '../performance/spatial-index.js';
import { normalizeMarquee, type TransientEditorState } from '../state/editor-state.js';
import { DEFAULT_PIANO_ROLL_THEME, getNoteFillColor, type PianoRollTheme } from './theme.js';

export interface CanvasDimensions {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
}

export const MAX_CANVAS_DPR = 3;
/** Conservative backing-store pixel ceiling (matches Safari's 16.7 MP 2D canvas limit). */
export const MAX_CANVAS_BACKING_PIXELS = 16_777_216;

export function resolveEffectiveDpr(
  cssWidth: number,
  cssHeight: number,
  rawDpr = typeof globalThis.devicePixelRatio === 'number' ? globalThis.devicePixelRatio : 1,
): number {
  const safeW = Math.max(1, Math.floor(cssWidth));
  const safeH = Math.max(1, Math.floor(cssHeight));
  const clamped = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(MAX_CANVAS_DPR, rawDpr) : 1;
  const area = safeW * safeH * clamped * clamped;
  if (area <= MAX_CANVAS_BACKING_PIXELS) {
    return clamped;
  }
  return Math.max(0.5, Math.sqrt(MAX_CANVAS_BACKING_PIXELS / (safeW * safeH)));
}

export function syncCanvasResolution(
  canvas: HTMLCanvasElement,
  cssWidth: number,
  cssHeight: number,
  dpr?: number,
): CanvasRenderingContext2D | null {
  const safeW = Math.max(1, Math.floor(cssWidth));
  const safeH = Math.max(1, Math.floor(cssHeight));
  const effectiveDpr =
    dpr !== undefined
      ? Number.isFinite(dpr) && dpr > 0
        ? dpr
        : 1
      : resolveEffectiveDpr(safeW, safeH);
  const targetW = Math.max(1, Math.round(safeW * effectiveDpr));
  const targetH = Math.max(1, Math.round(safeH * effectiveDpr));

  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  // Always verify CSS dimensions independently of backing-store size (e.g. 900@1x -> 450@2x).
  const styleW = `${safeW}px`;
  const styleH = `${safeH}px`;
  if (canvas.style.width !== styleW) {
    canvas.style.width = styleW;
  }
  if (canvas.style.height !== styleH) {
    canvas.style.height = styleH;
  }

  const ctx = canvas.getContext('2d');
  if (ctx) {
    // Exact backing-store/CSS ratio eliminates drift at fractional DPRs (1.25, 1.5, 1.75) & zoom.
    ctx.setTransform(targetW / safeW, 0, 0, targetH / safeH, 0, 0);
  }
  return ctx;
}

export function renderGridLayer(
  ctx: CanvasRenderingContext2D,
  viewport: PianoRollViewport,
  ppq: number,
  timeSignatureMap: readonly MusicIrTimeSignatureEvent[],
  tempoMap: readonly MusicIrTempoEvent[],
  snapDivision: SnapDivision,
  theme: PianoRollTheme = DEFAULT_PIANO_ROLL_THEME,
): TimelineGridMarkers {
  const { width, height, rowHeightPx, pixelsPerTick } = viewport;
  const { minMidi, maxMidi } = getVisiblePitchRange(viewport, 1);

  // 1. Alternating pitch row backgrounds (derived strictly from MIDI pitch!)
  ctx.fillStyle = theme.gridWhiteRow;
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = theme.gridBlackRow;
  for (let midi = minMidi; midi <= maxMidi; midi += 1) {
    if (isBlackKey(midi)) {
      const y = midiToY(midi, viewport);
      ctx.fillRect(0, y, width, rowHeightPx);
    }
  }

  // Horizontal row & C-octave separator lines
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.strokeStyle = theme.gridRowBorder;
  for (let midi = minMidi; midi <= maxMidi; midi += 1) {
    if (midi % 12 === 0) continue; // Drawn stronger below
    const y = Math.floor(midiToY(midi, viewport) + rowHeightPx) + 0.5;
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
  }
  ctx.stroke();

  // Stronger octave divider right beneath every C note (boundary between B and C)
  ctx.beginPath();
  ctx.strokeStyle = theme.gridOctaveBorder;
  for (let midi = minMidi; midi <= maxMidi; midi += 1) {
    if (midi % 12 === 0) {
      const y = Math.floor(midiToY(midi, viewport) + rowHeightPx) + 0.5;
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
  }
  ctx.stroke();

  // 2. Vertical musical timeline grid lines (bar, beat, subdivision)
  const { startTick, endTick } = getVisibleTickRange(viewport, 32);
  const grid = computeVisibleGrid({
    startTick,
    endTick,
    ppq,
    timeSignatureMap,
    tempoMap,
    snapDivision,
    pixelsPerTick,
  });

  // Batch draw by kind to minimize canvas state transitions
  ctx.beginPath();
  ctx.strokeStyle = theme.gridSubdivisionLine;
  for (const line of grid.lines) {
    if (line.kind !== 'subdivision') continue;
    const x = Math.floor(tickToX(line.tick, viewport)) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  ctx.stroke();

  ctx.beginPath();
  ctx.strokeStyle = theme.gridBeatLine;
  for (const line of grid.lines) {
    if (line.kind !== 'beat') continue;
    const x = Math.floor(tickToX(line.tick, viewport)) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  ctx.stroke();

  ctx.beginPath();
  ctx.strokeStyle = theme.gridBarLine;
  for (const line of grid.lines) {
    if (line.kind !== 'bar') continue;
    const x = Math.floor(tickToX(line.tick, viewport)) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  ctx.stroke();

  return grid;
}

export function renderNotesLayer(
  ctx: CanvasRenderingContext2D,
  spatialIndex: NoteSpatialIndex,
  state: TransientEditorState,
  scratchVisible: MusicIrNoteEvent[],
  theme: PianoRollTheme = DEFAULT_PIANO_ROLL_THEME,
): number {
  const { viewport, selectedNoteIds, hoveredNoteId, suppressedNoteIds, transientGhosts } = state;
  const { width, height, pixelsPerTick, rowHeightPx } = viewport;

  ctx.clearRect(0, 0, width, height);

  const { startTick, endTick } = getVisibleTickRange(viewport, 24);
  const { minMidi, maxMidi } = getVisiblePitchRange(viewport, 1);
  spatialIndex.queryVisibleInto(startTick, endTick, minMidi, maxMidi, scratchVisible);

  const noteH = Math.max(2, rowHeightPx - 2);
  const showLabels = noteH >= 12;
  const showVelocityBars = noteH >= 7;

  if (showLabels) {
    ctx.font = '500 10px ui-sans-serif, system-ui, -apple-system, sans-serif';
    ctx.textBaseline = 'middle';
  }

  let drawnCount = 0;
  for (let i = 0; i < scratchVisible.length; i += 1) {
    const n = scratchVisible[i]!;
    if (suppressedNoteIds.size > 0 && suppressedNoteIds.has(n.note_id)) {
      continue;
    }

    const x = tickToX(n.onset_ticks, viewport);
    const w = Math.max(3, n.duration_ticks * pixelsPerTick - 0.5);
    const y = midiToY(n.pitch_midi, viewport) + 1;
    const isSelected = selectedNoteIds.has(n.note_id);
    const isHovered = hoveredNoteId === n.note_id;

    // Clamped draw coordinates avoid ultra-wide GPU rasterization on 10,000-px zoomed notes
    const drawX = Math.max(-2, x);
    const drawRight = Math.min(width + 2, x + w);
    const drawW = drawRight - drawX;
    if (drawW <= 0) continue;

    ctx.fillStyle = isSelected ? theme.noteSelectedFill : getNoteFillColor(n.velocity, theme);
    ctx.fillRect(drawX, y, drawW, noteH);

    // Subtle velocity strip ONLY when genuine Music IR velocity !== null!
    if (showVelocityBars && n.velocity !== null && drawW >= 6) {
      const velW = Math.max(2, drawW * (n.velocity / 127));
      ctx.fillStyle = theme.noteVelocityBar;
      ctx.fillRect(drawX + 1, y + noteH - 2, Math.min(drawW - 2, velW), 1.5);
    }

    if (drawW >= 4 && noteH >= 5) {
      ctx.strokeStyle = isSelected
        ? theme.noteSelectedBorder
        : isHovered
          ? theme.noteHoverBorder
          : theme.noteBorder;
      ctx.lineWidth = isSelected ? 1.25 : 0.75;
      ctx.strokeRect(drawX + 0.5, y + 0.5, Math.max(1, drawW - 1), Math.max(1, noteH - 1));
    }

    if (showLabels && drawW >= 28) {
      ctx.fillStyle = theme.noteLabelText;
      ctx.fillText(midiToPitchLabel(n.pitch_midi), drawX + 4, y + noteH / 2 + 0.5, drawW - 8);
    }

    drawnCount += 1;
  }

  // Render live transient drag/resize/draw ghost previews (zero Music IR mutations!)
  if (transientGhosts.length > 0) {
    ctx.fillStyle = theme.noteGhostFill;
    ctx.strokeStyle = theme.noteGhostBorder;
    ctx.lineWidth = 1.25;
    for (let i = 0; i < transientGhosts.length; i += 1) {
      const g = transientGhosts[i]!;
      const x = tickToX(g.onsetTicks, viewport);
      const w = Math.max(3, g.durationTicks * pixelsPerTick - 0.5);
      const y = midiToY(g.pitchMidi, viewport) + 1;
      ctx.fillRect(x, y, w, noteH);
      ctx.strokeRect(x + 0.5, y + 0.5, Math.max(1, w - 1), Math.max(1, noteH - 1));
    }
  }

  return drawnCount;
}

export function renderOverlayLayer(
  ctx: CanvasRenderingContext2D,
  spatialIndex: NoteSpatialIndex,
  viewport: PianoRollViewport,
  playheadTick: number,
  isPlaying: boolean,
  marquee: TransientEditorState['marquee'],
  scratchActive: MusicIrNoteEvent[],
  theme: PianoRollTheme = DEFAULT_PIANO_ROLL_THEME,
): void {
  const { width, height, pixelsPerTick, rowHeightPx } = viewport;
  ctx.clearRect(0, 0, width, height);

  // 1. Highlight currently sounding notes during active playback (O(activeVoices)!)
  if (isPlaying) {
    spatialIndex.queryActiveAtTickInto(playheadTick, scratchActive);
    if (scratchActive.length > 0) {
      const noteH = Math.max(2, rowHeightPx - 2);
      ctx.fillStyle = theme.noteActiveFill;
      for (let i = 0; i < scratchActive.length; i += 1) {
        const n = scratchActive[i]!;
        const x = tickToX(n.onset_ticks, viewport);
        const w = Math.max(3, n.duration_ticks * pixelsPerTick - 0.5);
        const y = midiToY(n.pitch_midi, viewport) + 1;
        if (x + w >= 0 && x <= width && y + noteH >= 0 && y <= height) {
          ctx.fillRect(Math.max(0, x), y, Math.min(width - Math.max(0, x), w), noteH);
        }
      }
    }
  } else {
    scratchActive.length = 0;
  }

  // 2. Vertical playhead line
  const px = tickToX(playheadTick, viewport);
  if (px >= -2 && px <= width + 2) {
    ctx.strokeStyle = theme.playheadLine;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(Math.round(px) + 0.5, 0);
    ctx.lineTo(Math.round(px) + 0.5, height);
    ctx.stroke();
  }

  // 3. Marquee multi-selection box
  if (marquee) {
    const rect = normalizeMarquee(marquee);
    ctx.fillStyle = theme.marqueeFill;
    ctx.strokeStyle = theme.marqueeBorder;
    ctx.lineWidth = 1;
    ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
    ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, Math.max(1, rect.width - 1), Math.max(1, rect.height - 1));
  }
}

export function renderKeyboardCanvas(
  ctx: CanvasRenderingContext2D,
  keyboardWidth: number,
  viewport: PianoRollViewport,
  hoveredMidi: number | null,
  activePitches: ReadonlySet<number>,
  theme: PianoRollTheme = DEFAULT_PIANO_ROLL_THEME,
  focusedMidi: number | null = null,
): void {
  const { height, rowHeightPx, scrollY } = viewport;
  ctx.clearRect(0, 0, keyboardWidth, height);

  // 1. Draw all 52 proportional white keys (aligned with 88 MIDI grid rows)
  ctx.font = '600 10px ui-sans-serif, system-ui, -apple-system, sans-serif';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';

  for (const wk of PIANO_WHITE_KEY_SPANS) {
    const topY = wk.topRowUnit * rowHeightPx - scrollY;
    const botY = wk.bottomRowUnit * rowHeightPx - scrollY;
    if (botY < 0 || topY > height) continue;

    const isActive = activePitches.has(wk.midi);
    const isHover = hoveredMidi === wk.midi;
    ctx.fillStyle = isActive
      ? theme.keyWhiteActive
      : isHover
        ? theme.keyWhiteHover
        : wk.isC
          ? theme.keyWhiteC
          : theme.keyWhite;

    ctx.fillRect(0, topY, keyboardWidth, botY - topY);
    ctx.strokeStyle = theme.keyBorder;
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, topY + 0.5, keyboardWidth - 1, Math.max(1, botY - topY - 1));

    if (wk.isC && rowHeightPx >= 9) {
      const labelY = midiToY(wk.midi, viewport) + rowHeightPx / 2;
      ctx.fillStyle = theme.keyLabelText;
      ctx.fillText(wk.label, keyboardWidth - 5, labelY);
    }
  }

  // 2. Draw all 36 black keys centered exactly over their MIDI pitch rows
  const blackW = Math.round(keyboardWidth * 0.62);
  for (const key of PIANO_88_KEYS) {
    if (!key.isBlack) continue;
    const y = midiToY(key.midi, viewport);
    if (y + rowHeightPx < 0 || y > height) continue;

    const isActive = activePitches.has(key.midi);
    const isHover = hoveredMidi === key.midi;
    ctx.fillStyle = isActive
      ? theme.keyBlackActive
      : isHover
        ? theme.keyBlackHover
        : theme.keyBlack;
    ctx.fillRect(0, y, blackW, rowHeightPx);
    ctx.strokeStyle = '#09090b';
    ctx.lineWidth = 0.75;
    ctx.strokeRect(0.5, y + 0.5, blackW - 1, Math.max(1, rowHeightPx - 1));
  }
  ctx.textAlign = 'left';

  // Keyboard accessibility focus ring (never alters Music IR)
  if (focusedMidi !== null) {
    const fy = midiToY(focusedMidi, viewport);
    if (fy + rowHeightPx >= 0 && fy <= height) {
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 2;
      ctx.strokeRect(1.5, fy + 1.5, keyboardWidth - 3, Math.max(2, rowHeightPx - 3));
    }
  }
}

export function renderRulerCanvas(
  ctx: CanvasRenderingContext2D,
  rulerHeight: number,
  viewport: PianoRollViewport,
  grid: TimelineGridMarkers,
  playheadTick: number,
  theme: PianoRollTheme = DEFAULT_PIANO_ROLL_THEME,
): void {
  const { width } = viewport;
  ctx.fillStyle = theme.rulerBackground;
  ctx.fillRect(0, 0, width, rulerHeight);

  // Bottom border
  ctx.strokeStyle = theme.rulerBorder;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, rulerHeight - 0.5);
  ctx.lineTo(width, rulerHeight - 0.5);
  ctx.stroke();

  // Ticks & bar numbers
  ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textBaseline = 'top';
  ctx.beginPath();
  ctx.strokeStyle = theme.rulerTick;
  for (const line of grid.lines) {
    const x = Math.floor(tickToX(line.tick, viewport)) + 0.5;
    if (x < -10 || x > width + 10) continue;
    if (line.kind === 'bar') {
      ctx.moveTo(x, rulerHeight - 14);
      ctx.lineTo(x, rulerHeight);
    } else if (line.kind === 'beat') {
      ctx.moveTo(x, rulerHeight - 6);
      ctx.lineTo(x, rulerHeight);
    }
  }
  ctx.stroke();

  ctx.fillStyle = theme.rulerText;
  for (const line of grid.lines) {
    if (line.kind !== 'bar' || line.barNumber === undefined) continue;
    const x = tickToX(line.tick, viewport);
    if (x < -20 || x > width + 10) continue;
    ctx.fillText(String(line.barNumber), x + 4, 4);
  }

  // Time signature & tempo change badges along lower half of ruler
  ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace';
  for (const ts of grid.timeSignatureChanges) {
    const x = tickToX(ts.tick, viewport);
    if (x < -40 || x > width + 20) continue;
    const text = `${ts.numerator}/${ts.denominator}`;
    const tw = ctx.measureText(text).width + 6;
    ctx.fillStyle = theme.rulerBadgeBg;
    ctx.fillRect(x + 2, rulerHeight - 13, tw, 11);
    ctx.fillStyle = theme.rulerBadgeText;
    ctx.fillText(text, x + 5, rulerHeight - 12);
  }

  for (const tp of grid.tempoChanges) {
    const x = tickToX(tp.tick, viewport);
    if (x < -40 || x > width + 20) continue;
    const text = `♩=${Math.round(tp.bpm)}`;
    const hasTsAtSameTick = grid.timeSignatureChanges.some((ts) => ts.tick === tp.tick);
    const offsetX = hasTsAtSameTick ? 28 : 2;
    const tw = ctx.measureText(text).width + 6;
    ctx.fillStyle = theme.rulerBadgeBg;
    ctx.fillRect(x + offsetX, rulerHeight - 13, tw, 11);
    ctx.fillStyle = '#93c5fd';
    ctx.fillText(text, x + offsetX + 3, rulerHeight - 12);
  }

  // Playhead indicator cap
  const px = tickToX(playheadTick, viewport);
  if (px >= -8 && px <= width + 8) {
    ctx.fillStyle = theme.playheadHead;
    ctx.beginPath();
    ctx.moveTo(px - 5, rulerHeight - 11);
    ctx.lineTo(px + 5, rulerHeight - 11);
    ctx.lineTo(px + 5, rulerHeight - 6);
    ctx.lineTo(px, rulerHeight);
    ctx.lineTo(px - 5, rulerHeight - 6);
    ctx.closePath();
    ctx.fill();
  }
}
