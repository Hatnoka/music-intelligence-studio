/**
 * O(log C + K) Spatial Index for Sustain Pedal (MIDI CC64) Control Events (`ControlEventIndex`).
 *
 * Indexes `type === 'sustain_pedal'` (and legacy `type === 'midi_cc', controller_number === 64`)
 * events sorted by `compareControlEventsCanonical` for zero-allocation viewport rendering and
 * instant lookup of the active pedal state entering from left of the viewport.
 */

import type { MusicIrControlEvent } from '@mis/music-ir';
import { compareControlEventsCanonical, isSustainPedalControl } from '../commands/note-helpers.js';

export class ControlEventIndex {
  private events: MusicIrControlEvent[] = [];
  private byId = new Map<string, MusicIrControlEvent>();

  get size(): number {
    return this.events.length;
  }

  rebuild(allTrackControls: readonly MusicIrControlEvent[]): void {
    const cc64: MusicIrControlEvent[] = [];
    for (let i = 0; i < allTrackControls.length; i += 1) {
      const ce = allTrackControls[i]!;
      if (isSustainPedalControl(ce)) {
        cc64.push(ce);
      }
    }
    cc64.sort(compareControlEventsCanonical);
    this.events = cc64;
    this.byId.clear();
    for (let i = 0; i < cc64.length; i += 1) {
      const ce = cc64[i]!;
      this.byId.set(ce.event_id, ce);
    }
  }

  getAll(): readonly MusicIrControlEvent[] {
    return this.events;
  }

  getById(eventId: string): MusicIrControlEvent | undefined {
    return this.byId.get(eventId);
  }

  /**
   * Returns the latest CC64 event with `tick < targetTick` (or `null` if none precedes it),
   * allowing the CC64 lane to render the ongoing ON/OFF plateau entering the left viewport edge.
   */
  getEffectiveEventBeforeTick(targetTick: number): MusicIrControlEvent | null {
    const evts = this.events;
    if (evts.length === 0 || targetTick <= 0) return null;
    const firstAtOrAfter = this.lowerBoundTick(targetTick);
    return firstAtOrAfter > 0 ? evts[firstAtOrAfter - 1]! : null;
  }

  /**
   * Returns the latest CC64 event with `tick <= targetTick` (or `null` if none).
   */
  getEffectiveEventAtOrBeforeTick(targetTick: number): MusicIrControlEvent | null {
    return this.getEffectiveEventBeforeTick(targetTick + 1);
  }

  queryVisibleInto(
    startTick: number,
    endTick: number,
    out: MusicIrControlEvent[],
  ): MusicIrControlEvent[] {
    out.length = 0;
    const evts = this.events;
    const n = evts.length;
    if (n === 0 || endTick < 0) return out;
    const first = this.lowerBoundTick(Math.max(0, startTick));
    for (let i = first; i < n; i += 1) {
      const ce = evts[i]!;
      if (ce.tick > endTick) break;
      out.push(ce);
    }
    return out;
  }

  private lowerBoundTick(targetTick: number): number {
    const evts = this.events;
    let lo = 0;
    let hi = evts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (evts[mid]!.tick < targetTick) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}
