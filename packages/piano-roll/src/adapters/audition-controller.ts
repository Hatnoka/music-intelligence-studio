/**
 * Piano Keyboard Audition Controller (`PianoAuditionController`).
 *
 * Architectural Guarantees (Phase 06.2 — Section 6):
 * - Reuses the EXACT SAME `AudioClockPort` (same `AudioContext`) and `PianoAudioRenderer`
 *   owned by `PianoPlaybackEngine` — ZERO second scheduler, ZERO second `AudioContext`.
 * - NEVER mutates Canonical Music IR, `CommandHistory`, selection, or `isDirty`.
 * - Uses unique `audition_<midi>_<seq>` note IDs so live audition voices never collide
 *   with score playback note IDs.
 * - Guards async `clock.resume()` / `renderer.initialize()` with per-press tokens so a key
 *   released (or pointer cancelled / blurred / disposed) BEFORE resume resolves can NEVER
 *   fire an orphaned stuck `noteOn`.
 * - Enforces bounded simultaneous audition polyphony (`maxSimultaneousKeys`, default 16).
 * - `dispose()` releases all active audition voices without disposing the shared `clock` or `renderer`.
 */

import type { AudioClockPort, AudioClockState, PianoAudioRenderer } from '@mis/piano-playback';
import { clampPianoMidi } from '../core/pitch.js';

export interface PianoAuditionDiagnostics {
  readonly activeKeyCount: number;
  readonly activePitches: readonly number[];
  readonly totalNoteOns: number;
  readonly totalNoteOffs: number;
  readonly cancelledBeforeResumeCount: number;
  readonly interruptionReleaseCount: number;
  readonly disposed: boolean;
}

interface ActiveAuditionEntry {
  readonly token: number;
  readonly midiPitch: number;
  readonly noteId: string;
  readonly rawVelocity: number | null;
  readonly velocity: number;
  triggered: boolean;
  cancelled: boolean;
}

export class PianoAuditionController {
  private readonly defaultVelocity: number;
  private readonly maxSimultaneousKeys: number;
  private readonly activeByPitch = new Map<number, ActiveAuditionEntry>();
  private readonly activePitchOrder: number[] = [];
  private readonly listeners = new Set<(activePitches: ReadonlySet<number>) => void>();

  private seq = 1;
  private totalNoteOns = 0;
  private totalNoteOffs = 0;
  private cancelledBeforeResumeCount = 0;
  private interruptionReleaseCount = 0;
  private disposed = false;

  constructor(
    private readonly clock: AudioClockPort,
    private readonly renderer: PianoAudioRenderer,
    options?: { defaultVelocity?: number; maxSimultaneousKeys?: number },
  ) {
    this.defaultVelocity = Math.max(
      1,
      Math.min(127, Math.round(options?.defaultVelocity ?? 88)),
    );
    this.maxSimultaneousKeys = Math.max(
      1,
      Math.min(64, Math.round(options?.maxSimultaneousKeys ?? 16)),
    );
  }

  noteOn(midiPitch: number, velocity?: number): void {
    if (this.disposed) return;
    if (this.clock.state === 'closed') return;

    const pitch = clampPianoMidi(midiPitch);
    const hasExplicitVel = velocity !== undefined && Number.isFinite(velocity);
    const vel = hasExplicitVel
      ? Math.max(1, Math.min(127, Math.round(velocity)))
      : this.defaultVelocity;

    // Retrigger cleanly if this exact pitch is already held
    if (this.activeByPitch.has(pitch)) {
      this.releasePitchInternal(pitch, false);
    }

    // Enforce bounded audition polyphony (steal oldest held audition key)
    while (this.activePitchOrder.length >= this.maxSimultaneousKeys) {
      const oldest = this.activePitchOrder[0];
      if (oldest === undefined) break;
      this.releasePitchInternal(oldest, false);
    }

    const token = this.seq++;
    const entry: ActiveAuditionEntry = {
      token,
      midiPitch: pitch,
      noteId: `audition_${pitch}_${token}`,
      rawVelocity: hasExplicitVel ? vel : null,
      velocity: vel,
      triggered: false,
      cancelled: false,
    };
    this.activeByPitch.set(pitch, entry);
    this.activePitchOrder.push(pitch);
    this.notify();

    if (this.clock.state === 'running') {
      this.triggerEntry(entry);
      return;
    }

    void this.resumeAndTrigger(entry);
  }

  noteOff(midiPitch: number): void {
    const pitch = clampPianoMidi(midiPitch);
    this.releasePitchInternal(pitch, true);
  }

  releaseAll(): void {
    if (this.activeByPitch.size === 0) return;
    const pitches = [...this.activeByPitch.keys()];
    for (const p of pitches) {
      this.releasePitchInternal(p, false);
    }
    this.notify();
  }

  /**
   * Call when the shared `AudioContext` fires `statechange` (or on OS interruption / tab blur).
   */
  handleAudioStateChange(state: AudioClockState): void {
    if (state !== 'running' && this.activeByPitch.size > 0) {
      this.interruptionReleaseCount += this.activeByPitch.size;
      this.releaseAll();
    }
  }

  getActivePitches(): ReadonlySet<number> {
    return new Set(this.activeByPitch.keys());
  }

  isPitchActive(midiPitch: number): boolean {
    return this.activeByPitch.has(clampPianoMidi(midiPitch));
  }

  subscribe(listener: (activePitches: ReadonlySet<number>) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getDiagnostics(): PianoAuditionDiagnostics {
    return {
      activeKeyCount: this.activeByPitch.size,
      activePitches: [...this.activeByPitch.keys()].sort((a, b) => a - b),
      totalNoteOns: this.totalNoteOns,
      totalNoteOffs: this.totalNoteOffs,
      cancelledBeforeResumeCount: this.cancelledBeforeResumeCount,
      interruptionReleaseCount: this.interruptionReleaseCount,
      disposed: this.disposed,
    };
  }

  /**
   * Releases all active audition voices without disposing the shared `clock` or `renderer`.
   */
  getListenerCount(): number {
    return this.listeners.size;
  }

  dispose(): void {
    if (this.disposed) return;
    this.releaseAll();
    this.disposed = true;
    this.listeners.clear();
  }

  private async resumeAndTrigger(entry: ActiveAuditionEntry): Promise<void> {
    try {
      await this.clock.resume();
      await this.renderer.initialize();
    } catch {
      if (!entry.cancelled) {
        entry.cancelled = true;
        this.cancelledBeforeResumeCount += 1;
      }
      if (this.activeByPitch.get(entry.midiPitch)?.token === entry.token) {
        this.removeEntry(entry.midiPitch);
        this.notify();
      }
      return;
    }
    // Verify the key is still pressed, not interrupted, and not disposed after awaiting resume!
    const stillHeld = this.activeByPitch.get(entry.midiPitch)?.token === entry.token;
    if (this.disposed || this.clock.state !== 'running' || !stillHeld || entry.cancelled) {
      if (!entry.cancelled) {
        entry.cancelled = true;
        this.cancelledBeforeResumeCount += 1;
      }
      if (stillHeld) {
        this.removeEntry(entry.midiPitch);
        this.notify();
      }
      return;
    }
    this.triggerEntry(entry);
  }

  private triggerEntry(entry: ActiveAuditionEntry): void {
    if (entry.triggered || this.disposed) return;
    const diag = this.renderer.getDiagnostics();
    if (diag.disposed) return;
    entry.triggered = true;
    this.totalNoteOns += 1;
    this.renderer.noteOn({
      audioTime: this.clock.currentTime,
      tick: 0,
      trackId: '__audition__',
      noteId: entry.noteId,
      midiPitch: entry.midiPitch,
      rawVelocity: entry.rawVelocity,
      resolvedVelocity: entry.velocity,
      // Live audition is a transient preview gesture, never a Canonical Music IR note
      velocitySource: 'renderer_default',
      channel: 0,
      owner: 'audition',
    });
  }

  private releasePitchInternal(pitch: number, shouldNotify: boolean): void {
    const entry = this.activeByPitch.get(pitch);
    if (!entry) return;
    this.removeEntry(pitch);
    if (entry.triggered && !this.renderer.getDiagnostics().disposed) {
      this.totalNoteOffs += 1;
      this.renderer.noteOff({
        audioTime: this.clock.currentTime,
        tick: 0,
        trackId: '__audition__',
        noteId: entry.noteId,
        midiPitch: entry.midiPitch,
        releaseVelocity: null,
        channel: 0,
        owner: 'audition',
      });
    } else if (!entry.triggered && !entry.cancelled) {
      entry.cancelled = true;
      this.cancelledBeforeResumeCount += 1;
    }
    if (shouldNotify) {
      this.notify();
    }
  }

  private removeEntry(pitch: number): void {
    this.activeByPitch.delete(pitch);
    const idx = this.activePitchOrder.indexOf(pitch);
    if (idx >= 0) {
      this.activePitchOrder.splice(idx, 1);
    }
  }

  private notify(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.getActivePitches();
    for (const l of [...this.listeners]) {
      l(snapshot);
    }
  }
}
