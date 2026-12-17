/**
 * Reusable Piano Sustain Pedal (MIDI CC64) Damper State Machine.
 *
 * Standard MIDI CC64 semantics:
 * - value >= 64 -> damper pedal depressed (down)
 * - value < 64  -> damper pedal lifted (up)
 *
 * Voice lifecycle under CC64:
 * - `noteOn(noteId)` marks voice as physically held (`held`).
 * - `noteOff(noteId)`:
 *   - If pedal is UP: immediately returns `[noteId]` to release the voice.
 *   - If pedal is DOWN: transitions voice from `held` -> `sustained` and returns `[]`
 *     (voice keeps ringing until pedal lifts!).
 * - `setSustainPedal(value)`:
 *   - On transition DOWN -> UP (`value < 64`): immediately returns all `sustained` noteIds
 *     to release and clears the sustained set (`held` keys remain sounding!).
 * - `reset()` clears all tracked state (used on stop, seek, loop wrap, dispose).
 */

export class SustainPedalController {
  private pedalDown = false;
  private readonly heldNotes = new Set<string>();
  private readonly sustainedNotes = new Set<string>();

  get isPedalDown(): boolean {
    return this.pedalDown;
  }

  get heldCount(): number {
    return this.heldNotes.size;
  }

  get sustainedCount(): number {
    return this.sustainedNotes.size;
  }

  noteOn(noteId: string): void {
    this.sustainedNotes.delete(noteId);
    this.heldNotes.add(noteId);
  }

  /**
   * Removes a voice from both held and sustained tracking (e.g., after polyphony voice stealing)
   * so stolen voices never inflate `sustainedCount` or emit redundant releases later.
   */
  remove(noteId: string): void {
    this.heldNotes.delete(noteId);
    this.sustainedNotes.delete(noteId);
  }

  /**
   * Returns note IDs that should be audibly released right now.
   */
  noteOff(noteId: string): string[] {
    const wasHeld = this.heldNotes.delete(noteId);
    if (!wasHeld && !this.sustainedNotes.has(noteId)) {
      // Voice was already released (e.g., allNotesOff on pause/stop/seek) or never started
      return [];
    }
    if (this.pedalDown) {
      this.sustainedNotes.add(noteId);
      return [];
    }
    this.sustainedNotes.delete(noteId);
    return [noteId];
  }

  /**
   * Updates CC64 sustain value (0..127). Returns all note IDs that must release
   * when transitioning from pedal down (>= 64) to pedal up (< 64).
   */
  setPedalValue(value: number): string[] {
    const nextDown = value >= 64;
    if (this.pedalDown && !nextDown) {
      this.pedalDown = false;
      const toRelease = [...this.sustainedNotes];
      this.sustainedNotes.clear();
      return toRelease;
    }
    this.pedalDown = nextDown;
    return [];
  }

  /**
   * Returns all currently sounding (held + sustained) note IDs and clears internal state.
   */
  releaseAll(): string[] {
    const all = [...new Set([...this.heldNotes, ...this.sustainedNotes])];
    this.heldNotes.clear();
    this.sustainedNotes.clear();
    this.pedalDown = false;
    return all;
  }
}
