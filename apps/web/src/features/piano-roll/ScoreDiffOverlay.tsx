'use client';

import { queryDiffOverlayNotes, type DiffOverlayIndex } from '@mis/music-diff';
import {
  getVisiblePitchRange,
  getVisibleTickRange,
  midiToY,
  syncCanvasResolution,
  tickToX,
  type PianoRollViewport,
} from '@mis/piano-roll';
import { useEffect, useRef } from 'react';

export const MAX_DIFF_OVERLAY_RECTS_PER_FRAME = 2_000;

export interface ScoreDiffOverlayProps {
  overlay: DiffOverlayIndex;
  viewport: PianoRollViewport;
  activeTrackId: string | null;
  focusedChangeId: string | null;
  onRenderStats?: (stats: { rendered: number; truncated: boolean }) => void;
}

/**
 * Pure read-only Canvas 2D diff overlay mounted between `notesCanvas` and `overlayCanvas`.
 *
 * Uses `queryDiffOverlayNotes` (`O(log M + K)`) with a hard `2,000` rect/frame cap so
 * large 40,000-note diffs never draw all items at once. Never mutates Music IR or dirty state.
 */
export function ScoreDiffOverlay({
  overlay,
  viewport,
  activeTrackId,
  focusedChangeId,
  onRenderStats,
}: ScoreDiffOverlayProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const statsCbRef = useRef(onRenderStats);
  statsCbRef.current = onRenderStats;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { width, height, rowHeightPx, pixelsPerTick } = viewport;
    if (width <= 0 || height <= 0) return;

    const ctx = syncCanvasResolution(canvas, width, height);
    if (!ctx) return;

    ctx.save();
    ctx.clearRect(0, 0, width, height);

    const { startTick, endTick } = getVisibleTickRange(viewport, 32);
    const { minMidi, maxMidi } = getVisiblePitchRange(viewport);
    const { items, truncated } = queryDiffOverlayNotes(overlay, startTick, endTick, {
      trackId: activeTrackId,
      maxItems: MAX_DIFF_OVERLAY_RECTS_PER_FRAME,
    });

    const padY = Math.max(1, Math.min(2, rowHeightPx * 0.1));
    const rectH = Math.max(3, rowHeightPx - padY * 2);
    let rendered = 0;

    for (const item of items) {
      const inPitch =
        (item.pitchMidi >= minMidi - 1 && item.pitchMidi <= maxMidi + 1) ||
        (item.basePitchMidi !== null &&
          item.basePitchMidi >= minMidi - 1 &&
          item.basePitchMidi <= maxMidi + 1);
      if (!inPitch) continue;
      rendered += 1;

      const x = tickToX(item.onsetTicks, viewport);
      const w = Math.max(3, item.durationTicks * pixelsPerTick);
      const y = midiToY(item.pitchMidi, viewport) + padY;
      const isFocused = item.id === focusedChangeId;

      if (item.kind === 'removed') {
        ctx.fillStyle = 'rgba(244, 63, 94, 0.34)';
        ctx.fillRect(x, y, w, rectH);
        ctx.save();
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = isFocused ? '#ffffff' : '#fb7185';
        ctx.lineWidth = isFocused ? 2 : 1.25;
        ctx.strokeRect(x + 0.5, y + 0.5, Math.max(1, w - 1), Math.max(1, rectH - 1));
        ctx.restore();
      } else if (item.kind === 'added') {
        ctx.fillStyle = 'rgba(16, 185, 129, 0.52)';
        ctx.fillRect(x, y, w, rectH);
        ctx.strokeStyle = isFocused ? '#ffffff' : '#34d399';
        ctx.lineWidth = isFocused ? 2 : 1.25;
        ctx.strokeRect(x + 0.5, y + 0.5, Math.max(1, w - 1), Math.max(1, rectH - 1));
      } else {
        // Modified: draw subtle ghost at base position if pitch/onset/duration shifted
        if (
          item.basePitchMidi !== null &&
          item.baseOnsetTicks !== null &&
          item.baseDurationTicks !== null &&
          (item.basePitchMidi !== item.pitchMidi ||
            item.baseOnsetTicks !== item.onsetTicks ||
            item.baseDurationTicks !== item.durationTicks)
        ) {
          const bx = tickToX(item.baseOnsetTicks, viewport);
          const bw = Math.max(3, item.baseDurationTicks * pixelsPerTick);
          const by = midiToY(item.basePitchMidi, viewport) + padY;
          ctx.save();
          ctx.setLineDash([3, 3]);
          ctx.fillStyle = 'rgba(245, 158, 11, 0.16)';
          ctx.fillRect(bx, by, bw, rectH);
          ctx.strokeStyle = 'rgba(251, 191, 36, 0.7)';
          ctx.lineWidth = 1;
          ctx.strokeRect(bx + 0.5, by + 0.5, Math.max(1, bw - 1), Math.max(1, rectH - 1));
          ctx.beginPath();
          ctx.moveTo(bx + bw / 2, by + rectH / 2);
          ctx.lineTo(x + w / 2, y + rectH / 2);
          ctx.stroke();
          ctx.restore();
        }
        ctx.fillStyle = 'rgba(245, 158, 11, 0.52)';
        ctx.fillRect(x, y, w, rectH);
        ctx.strokeStyle = isFocused ? '#ffffff' : '#fbbf24';
        ctx.lineWidth = isFocused ? 2 : 1.25;
        ctx.strokeRect(x + 0.5, y + 0.5, Math.max(1, w - 1), Math.max(1, rectH - 1));
      }
    }

    ctx.restore();
    statsCbRef.current?.({ rendered, truncated });
  }, [overlay, viewport, activeTrackId, focusedChangeId]);

  return (
    <canvas
      ref={canvasRef}
      data-testid="piano-roll-diff-canvas"
      className="pointer-events-none absolute inset-0"
    />
  );
}
