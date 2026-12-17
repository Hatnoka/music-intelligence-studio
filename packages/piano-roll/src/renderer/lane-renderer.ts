/**
 * Phase 06.2 — Expression Lane Canvas 2D Renderers (Velocity Lane & Sustain Pedal CC64 Lane).
 *
 * Performance & Honesty Guarantees:
 * - Strictly synchronized horizontally with the Piano Roll via shared `tickToX` / `viewport`.
 * - Playhead inside each lane is rendered via an independent DOM/CSS transform layer so active
 *   playback triggers ZERO velocity or CC64 canvas redraws.
 * - Notes with `velocity === null` (e.g. AI transcription without velocity) render with a distinct
 *   dashed hollow stem and hollow diamond at `NULL_VELOCITY_VISUAL_REF` (`80`), never disguised
 *   as a confirmed velocity `80`.
 * - CC64 lane draws an exact step-function envelope starting from the effective pedal state
 *   entering the left viewport edge (`getEffectiveEventBeforeTick`), with `>= 64` = ON and `< 64` = OFF.
 */

import type { MusicIrControlEvent, MusicIrNoteEvent } from '@mis/music-ir';
import { SUSTAIN_PEDAL_ON_THRESHOLD } from '../commands/note-helpers.js';
import { getVisibleTickRange, tickToX } from '../core/coordinates.js';
import type { TimelineGridMarkers } from '../core/timeline-grid.js';
import {
  LANE_PADDING_Y,
  NULL_VELOCITY_VISUAL_REF,
  cc64ToLaneY,
  velocityToLaneY,
} from '../interactions/hit-test.js';
import type { ControlEventIndex } from '../performance/control-index.js';
import type { NoteSpatialIndex } from '../performance/spatial-index.js';
import type { TransientEditorState } from '../state/editor-state.js';
import { DEFAULT_PIANO_ROLL_THEME, getNoteFillColor, type PianoRollTheme } from './theme.js';

function drawVerticalGrid(
  ctx: CanvasRenderingContext2D,
  height: number,
  state: TransientEditorState,
  grid: TimelineGridMarkers | null,
  theme: PianoRollTheme,
): void {
  if (!grid) return;
  const vp = state.viewport;

  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.strokeStyle = theme.gridBeatLine;
  for (const line of grid.lines) {
    if (line.kind !== 'beat') continue;
    const x = Math.floor(tickToX(line.tick, vp)) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  ctx.stroke();

  ctx.beginPath();
  ctx.strokeStyle = theme.gridBarLine;
  for (const line of grid.lines) {
    if (line.kind !== 'bar') continue;
    const x = Math.floor(tickToX(line.tick, vp)) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  ctx.stroke();
}

export function renderVelocityLaneCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  spatialIndex: NoteSpatialIndex,
  grid: TimelineGridMarkers | null,
  state: TransientEditorState,
  scratchNotes: MusicIrNoteEvent[],
  theme: PianoRollTheme = DEFAULT_PIANO_ROLL_THEME,
): number {
  const vp = state.viewport;
  const baselineY = height - LANE_PADDING_Y;

  ctx.fillStyle = '#0b0c10';
  ctx.fillRect(0, 0, width, height);

  // Subtle horizontal reference lines (127, 96, 64, 32, baseline 1)
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.strokeStyle = '#181b24';
  for (const refVal of [127, 96, 64, 32, 1]) {
    const gy = Math.floor(velocityToLaneY(refVal, height)) + 0.5;
    ctx.moveTo(0, gy);
    ctx.lineTo(width, gy);
  }
  ctx.stroke();

  drawVerticalGrid(ctx, height, state, grid, theme);

  const { startTick, endTick } = getVisibleTickRange(vp, 16);
  spatialIndex.queryByOnsetRangeInto(startTick, endTick, scratchNotes);

  const count = scratchNotes.length;
  if (count === 0) return 0;

  const { selectedNoteIds, hoveredVelocityNoteId, transientVelocityOverrides } = state;

  // Draw unselected stems first, then selected stems on top (avoid O(N log N) sort when zoomed out to 40k)
  let order: readonly MusicIrNoteEvent[] = scratchNotes;
  if (count <= 2000) {
    order = [...scratchNotes].sort((a, b) => {
      const aSel = selectedNoteIds.has(a.note_id) ? 1 : 0;
      const bSel = selectedNoteIds.has(b.note_id) ? 1 : 0;
      if (aSel !== bSel) return aSel - bSel;
      const aVel = transientVelocityOverrides.get(a.note_id) ?? a.velocity ?? NULL_VELOCITY_VISUAL_REF;
      const bVel = transientVelocityOverrides.get(b.note_id) ?? b.velocity ?? NULL_VELOCITY_VISUAL_REF;
      return bVel - aVel; // Taller behind shorter so dense-chord caps remain clickable/visible
    });
  }

  let tooltip: { x: number; y: number; text: string } | null = null;

  for (let i = 0; i < order.length; i += 1) {
    const note = order[i]!;
    const x = tickToX(note.onset_ticks, vp);
    if (x < -10 || x > width + 10) continue;

    const isSelected = selectedNoteIds.has(note.note_id);
    const isHovered = hoveredVelocityNoteId === note.note_id;
    const override = transientVelocityOverrides.get(note.note_id);
    const effectiveVel = override !== undefined ? override : note.velocity;
    const isUnset = effectiveVel === null;
    const capY = velocityToLaneY(isUnset ? NULL_VELOCITY_VISUAL_REF : effectiveVel, height);
    const crispX = Math.round(x) + 0.5;

    if (isUnset) {
      // Distinct dashed stem + hollow diamond for `velocity: null` (never disguised as a real 80!)
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = isSelected ? '#cbd5e1' : isHovered ? '#e2e8f0' : '#71717a';
      ctx.lineWidth = isSelected || isHovered ? 2 : 1.5;
      ctx.beginPath();
      ctx.moveTo(crispX, baselineY);
      ctx.lineTo(crispX, capY + 4);
      ctx.stroke();
      ctx.setLineDash([]);

      const r = isSelected || isHovered ? 4.5 : 3.5;
      ctx.fillStyle = '#0b0c10';
      ctx.strokeStyle = isSelected ? '#f8fafc' : isHovered ? '#e2e8f0' : '#a1a1aa';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x, capY - r);
      ctx.lineTo(x + r, capY);
      ctx.lineTo(x, capY + r);
      ctx.lineTo(x - r, capY);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    } else {
      const color = isSelected ? theme.noteSelectedFill : getNoteFillColor(effectiveVel, theme);
      ctx.strokeStyle = color;
      ctx.lineWidth = isSelected || isHovered || override !== undefined ? 2.5 : 2;
      ctx.beginPath();
      ctx.moveTo(crispX, baselineY);
      ctx.lineTo(crispX, capY);
      ctx.stroke();

      const r = isSelected || isHovered || override !== undefined ? 4.2 : 3.2;
      ctx.fillStyle = isSelected ? '#eef2ff' : color;
      ctx.beginPath();
      ctx.arc(x, capY, r, 0, Math.PI * 2);
      ctx.fill();
      if (isSelected || isHovered) {
        ctx.strokeStyle = isHovered ? '#fbbf24' : '#312e81';
        ctx.lineWidth = 1.25;
        ctx.stroke();
      }
    }

    if (isHovered || override !== undefined) {
      tooltip = {
        x,
        y: capY,
        text: isUnset ? 'null' : String(effectiveVel),
      };
    }
  }

  if (tooltip) {
    drawCompactBadge(ctx, width, tooltip.x + 8, Math.max(12, tooltip.y - 10), tooltip.text);
  }

  return order.length;
}

interface Cc64RenderPoint {
  readonly eventId: string;
  readonly tick: number;
  readonly value: number;
  readonly isGhost: boolean;
}

export function renderCc64LaneCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  controlIndex: ControlEventIndex,
  grid: TimelineGridMarkers | null,
  state: TransientEditorState,
  scratchEvents: MusicIrControlEvent[],
  theme: PianoRollTheme = DEFAULT_PIANO_ROLL_THEME,
): number {
  const vp = state.viewport;
  const baselineY = cc64ToLaneY(0, height);
  const topY = cc64ToLaneY(127, height);
  const thresholdY = cc64ToLaneY(SUSTAIN_PEDAL_ON_THRESHOLD, height);

  ctx.fillStyle = '#0b0c10';
  ctx.fillRect(0, 0, width, height);

  // Faintly tint the ON region (>= 64) so threshold semantics are immediately readable
  ctx.fillStyle = 'rgba(16, 185, 129, 0.04)';
  ctx.fillRect(0, topY, width, Math.max(0, thresholdY - topY));

  // Horizontal guides
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.strokeStyle = '#181b24';
  ctx.moveTo(0, Math.floor(topY) + 0.5);
  ctx.lineTo(width, Math.floor(topY) + 0.5);
  ctx.moveTo(0, Math.floor(baselineY) + 0.5);
  ctx.lineTo(width, Math.floor(baselineY) + 0.5);
  ctx.stroke();

  // Dashed ON/OFF threshold line at CC64 = 64
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = '#2c3d37';
  ctx.beginPath();
  ctx.moveTo(0, Math.floor(thresholdY) + 0.5);
  ctx.lineTo(width, Math.floor(thresholdY) + 0.5);
  ctx.stroke();
  ctx.restore();

  drawVerticalGrid(ctx, height, state, grid, theme);

  const { startTick, endTick } = getVisibleTickRange(vp, 24);
  controlIndex.queryVisibleInto(startTick, endTick, scratchEvents);
  const leftEff = controlIndex.getEffectiveEventBeforeTick(startTick);

  const {
    selectedControlEventIds,
    hoveredControlEventId,
    transientControlGhosts,
    suppressedControlEventIds,
  } = state;

  let curValue = leftEff && !suppressedControlEventIds.has(leftEff.event_id) ? leftEff.value : 0;

  let points: Cc64RenderPoint[];
  if (transientControlGhosts.length === 0 && suppressedControlEventIds.size === 0) {
    points = scratchEvents.map((e) => ({
      eventId: e.event_id,
      tick: e.tick,
      value: e.value,
      isGhost: false,
    }));
  } else {
    points = [];
    for (const e of scratchEvents) {
      if (suppressedControlEventIds.has(e.event_id)) continue;
      points.push({ eventId: e.event_id, tick: e.tick, value: e.value, isGhost: false });
    }
    for (const g of transientControlGhosts) {
      if (g.tick < startTick) {
        curValue = g.value;
        continue;
      }
      if (g.tick <= endTick) {
        points.push({ eventId: g.eventId, tick: g.tick, value: g.value, isGhost: true });
      }
    }
    points.sort((a, b) => {
      if (a.tick !== b.tick) return a.tick - b.tick;
      const aDown = a.value >= SUSTAIN_PEDAL_ON_THRESHOLD ? 1 : 0;
      const bDown = b.value >= SUSTAIN_PEDAL_ON_THRESHOLD ? 1 : 0;
      if (aDown !== bDown) return aDown - bDown;
      return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0;
    });
  }

  // Draw step-function envelope & shaded ON spans from x=0 to x=width
  let curX = 0;
  let curY = cc64ToLaneY(curValue, height);

  const drawSegment = (x0: number, x1: number, y: number, val: number) => {
    const segStart = Math.max(0, x0);
    const segEnd = Math.min(width, x1);
    if (segEnd <= segStart) return;
    const isOn = val >= SUSTAIN_PEDAL_ON_THRESHOLD;
    if (isOn) {
      ctx.fillStyle = 'rgba(16, 185, 129, 0.22)';
      ctx.fillRect(segStart, y, segEnd - segStart, baselineY - y);
    }
    ctx.strokeStyle = isOn ? '#10b981' : '#52525b';
    ctx.lineWidth = isOn ? 2 : 1.5;
    ctx.beginPath();
    ctx.moveTo(segStart, Math.round(y) + 0.5);
    ctx.lineTo(segEnd, Math.round(y) + 0.5);
    ctx.stroke();
  };

  for (let i = 0; i < points.length; i += 1) {
    const pt = points[i]!;
    const nx = tickToX(pt.tick, vp);
    const ny = cc64ToLaneY(pt.value, height);
    drawSegment(curX, nx, curY, curValue);

    // Vertical step transition line
    if (nx >= -2 && nx <= width + 2 && Math.abs(ny - curY) >= 0.5) {
      ctx.strokeStyle = pt.value >= SUSTAIN_PEDAL_ON_THRESHOLD ? '#34d399' : '#64748b';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      const vx = Math.round(nx) + 0.5;
      ctx.moveTo(vx, curY);
      ctx.lineTo(vx, ny);
      ctx.stroke();
    }
    curX = nx;
    curY = ny;
    curValue = pt.value;
  }
  drawSegment(curX, width, curY, curValue);

  // Draw change-point handles
  let tooltip: { x: number; y: number; text: string } | null = null;
  for (let i = 0; i < points.length; i += 1) {
    const pt = points[i]!;
    const x = tickToX(pt.tick, vp);
    if (x < -12 || x > width + 12) continue;
    const y = cc64ToLaneY(pt.value, height);
    const isOn = pt.value >= SUSTAIN_PEDAL_ON_THRESHOLD;
    const isSelected = selectedControlEventIds.has(pt.eventId);
    const isHovered = hoveredControlEventId === pt.eventId;

    const r = isSelected || isHovered || pt.isGhost ? 5 : 4;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = pt.isGhost ? 'rgba(52, 211, 153, 0.7)' : isOn ? '#10b981' : '#0b0c10';
    ctx.fill();
    ctx.lineWidth = isSelected || isHovered ? 2 : 1.5;
    ctx.strokeStyle = isSelected
      ? '#f8fafc'
      : isHovered
        ? '#fbbf24'
        : isOn
          ? '#d1fae5'
          : '#94a3b8';
    ctx.stroke();

    if (isHovered || pt.isGhost) {
      tooltip = { x, y, text: `${isOn ? 'ON' : 'OFF'} ${pt.value}` };
    }
  }

  if (tooltip) {
    drawCompactBadge(ctx, width, tooltip.x + 8, Math.max(12, tooltip.y - 10), tooltip.text);
  }

  return points.length;
}

function drawCompactBadge(
  ctx: CanvasRenderingContext2D,
  canvasWidth: number,
  x: number,
  y: number,
  text: string,
): void {
  ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
  const tw = ctx.measureText(text).width + 8;
  const bx = Math.max(4, Math.min(canvasWidth - tw - 4, x));
  const by = Math.max(2, y - 6);
  ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
  ctx.fillRect(bx, by, tw, 16);
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 1;
  ctx.strokeRect(bx + 0.5, by + 0.5, tw - 1, 15);
  ctx.fillStyle = '#f8fafc';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, bx + 4, by + 8.5);
}
