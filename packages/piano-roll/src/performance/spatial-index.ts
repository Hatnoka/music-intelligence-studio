/**
 * O(log N + K) Note Spatial Index & Zero-Allocation Viewport Culling (`NoteSpatialIndex`).
 *
 * Uses a canonically sorted `notes` array (`onset_ticks ASC`) augmented with a `prefixMaxEnd`
 * array (`Int32Array` storing `max_{j <= i}(notes[j].onset_ticks + notes[j].duration_ticks)`).
 *
 * Why `prefixMaxEnd` matters for piano music:
 * A simple binary search on `onset_ticks` misses ultra-long sustained bass notes that began
 * 500 bars left of the viewport and are still ringing across the visible screen.
 * Searching `prefixMaxEnd` for the first index where `prefixMaxEnd[i] > startTick` guarantees:
 * - **Zero missed long notes** crossing into the viewport.
 * - **O(log N + K)** query speed even on **50,000+ notes** (where `K` is the tiny number of
 *   notes actually overlapping the viewport).
 * - **Zero per-frame heap allocations** via caller-supplied reusable `out: MusicIrNoteEvent[]`.
 */

import type { MusicIrNoteEvent } from '@mis/music-ir';
import { compareNotesCanonical } from '../commands/note-helpers.js';

export class NoteSpatialIndex {
  private notes: readonly MusicIrNoteEvent[] = [];
  private prefixMaxEnd: Float64Array = new Float64Array(0);
  private byId = new Map<string, MusicIrNoteEvent>();

  get size(): number {
    return this.notes.length;
  }

  rebuild(notes: readonly MusicIrNoteEvent[], assumeSorted = true): void {
    const ordered = assumeSorted ? notes : [...notes].sort(compareNotesCanonical);
    this.notes = ordered;
    const n = ordered.length;
    if (this.prefixMaxEnd.length !== n) {
      this.prefixMaxEnd = new Float64Array(n);
    }
    this.byId.clear();

    let runningMax = 0;
    for (let i = 0; i < n; i += 1) {
      const note = ordered[i]!;
      const end = note.onset_ticks + note.duration_ticks;
      if (end > runningMax) runningMax = end;
      this.prefixMaxEnd[i] = runningMax;
      this.byId.set(note.note_id, note);
    }
  }

  getById(noteId: string): MusicIrNoteEvent | undefined {
    return this.byId.get(noteId);
  }

  getAll(): readonly MusicIrNoteEvent[] {
    return this.notes;
  }

  /**
   * Fast `O(K)` update for attribute-only edits (e.g. `SetNoteVelocitiesCommand`) where note
   * count, ordering, `onset_ticks`, `duration_ticks`, and `pitch_midi` are unchanged — avoids
   * re-sorting 50,000 notes and avoids recomputing `prefixMaxEnd`!
   */
  updateNotesInPlace(
    nextNotes: readonly MusicIrNoteEvent[],
    affectedIds: readonly string[],
  ): void {
    if (nextNotes.length !== this.notes.length) {
      this.rebuild(nextNotes, true);
      return;
    }
    const prevNotes = this.notes;
    this.notes = nextNotes;
    if (affectedIds.length === 0) return;
    const affectedSet = new Set(affectedIds);
    // Walk only when needed; since nextNotes shares object references for untouched notes,
    // binary-search each affected note by its previous onset_ticks in O(K log N)!
    for (const id of affectedSet) {
      const prev = this.byId.get(id);
      if (!prev) {
        this.rebuild(nextNotes, true);
        return;
      }
      let idx = this.lowerBoundOnset(prev.onset_ticks);
      let found = false;
      while (idx < nextNotes.length && nextNotes[idx]!.onset_ticks === prev.onset_ticks) {
        const candidate = nextNotes[idx]!;
        if (candidate.note_id === id) {
          this.byId.set(id, candidate);
          found = true;
          break;
        }
        idx += 1;
      }
      if (!found) {
        this.notes = prevNotes;
        this.rebuild(nextNotes, true);
        return;
      }
    }
  }

  /**
   * Finds all notes whose `onset_ticks` falls within `[startTick, endTick]` via binary search
   * (`O(log N + K)`). Ideal for the Velocity Lane, where stems are drawn at each note's onset.
   */
  queryByOnsetRangeInto(
    startTick: number,
    endTick: number,
    out: MusicIrNoteEvent[],
  ): MusicIrNoteEvent[] {
    out.length = 0;
    const notes = this.notes;
    const n = notes.length;
    if (n === 0 || endTick < 0) return out;
    const first = this.lowerBoundOnset(Math.max(0, startTick));
    for (let i = first; i < n; i += 1) {
      const note = notes[i]!;
      if (note.onset_ticks > endTick) break;
      out.push(note);
    }
    return out;
  }

  private lowerBoundOnset(targetTick: number): number {
    const notes = this.notes;
    let lo = 0;
    let hi = notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (notes[mid]!.onset_ticks < targetTick) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /**
   * Finds all notes overlapping tick range `[startTick, endTick]` and pitch range `[minMidi, maxMidi]`,
   * writing results directly into `out` (cleared first) to avoid per-frame GC allocations.
   */
  queryVisibleInto(
    startTick: number,
    endTick: number,
    minMidi: number,
    maxMidi: number,
    out: MusicIrNoteEvent[],
  ): MusicIrNoteEvent[] {
    out.length = 0;
    const notes = this.notes;
    const n = notes.length;
    if (n === 0 || endTick < 0) return out;

    // Binary search for first index where prefixMaxEnd[i] >= startTick
    const firstIdx = this.lowerBoundPrefixMaxEnd(startTick);
    for (let i = firstIdx; i < n; i += 1) {
      const note = notes[i]!;
      if (note.onset_ticks > endTick) {
        // Because notes are sorted by onset_ticks ASC, no subsequent note can overlap [startTick, endTick]
        break;
      }
      if (
        note.onset_ticks + note.duration_ticks >= startTick &&
        note.pitch_midi >= minMidi &&
        note.pitch_midi <= maxMidi
      ) {
        out.push(note);
      }
    }
    return out;
  }

  /**
   * Returns all notes actively sounding at exact musical tick `tick` (`onset <= tick < onset + duration`).
   * Used inside the 60 FPS overlay `rAF` loop for playhead active-note & keyboard highlighting.
   */
  queryActiveAtTickInto(tick: number, out: MusicIrNoteEvent[]): MusicIrNoteEvent[] {
    out.length = 0;
    const notes = this.notes;
    const n = notes.length;
    if (n === 0 || tick < 0) return out;

    const firstIdx = this.lowerBoundPrefixMaxEnd(tick);
    for (let i = firstIdx; i < n; i += 1) {
      const note = notes[i]!;
      if (note.onset_ticks > tick) break;
      if (note.onset_ticks + note.duration_ticks > tick) {
        out.push(note);
      }
    }
    return out;
  }

  queryVisible(
    startTick: number,
    endTick: number,
    minMidi = 21,
    maxMidi = 108,
  ): MusicIrNoteEvent[] {
    return this.queryVisibleInto(startTick, endTick, minMidi, maxMidi, []);
  }

  private lowerBoundPrefixMaxEnd(targetTick: number): number {
    const arr = this.prefixMaxEnd;
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid]! < targetTick) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }
}
