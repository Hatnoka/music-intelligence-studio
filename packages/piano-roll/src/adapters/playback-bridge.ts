/**
 * Piano Roll <-> `@mis/piano-playback` Engine Bridge (`PianoRollPlaybackBridge`).
 *
 * Strictly upholds the single-scheduler rule (Section 10):
 * - NEVER creates a second audio scheduler or `setTimeout` note loop.
 * - Reads live playhead position directly from `PianoPlaybackEngine.getCurrentPosition()`
 *   inside the Piano Roll's Canvas overlay `requestAnimationFrame` loop (zero 60 Hz React re-renders!).
 * - Forwards seek/play/pause/resume/stop directly to `PianoPlaybackEngine`.
 * - Safely reloads edited Music IR into the engine on demand while preserving the current tick.
 */

import type { MusicIrScoreDocument } from '@mis/music-ir';
import type {
  PianoPlaybackEngine,
  PlaybackPosition,
  PlaybackState,
} from '@mis/piano-playback';

export interface PlaybackBridgeSnapshot {
  readonly playbackState: PlaybackState;
  readonly isPlaying: boolean;
  readonly tick: number;
  readonly seconds: number;
  readonly bpm: number;
}

export class PianoRollPlaybackBridge {
  private loadedDocRef: MusicIrScoreDocument | null = null;
  private latestDocRef: MusicIrScoreDocument | null = null;
  private listeners = new Set<(snap: PlaybackBridgeSnapshot) => void>();
  private unsubState: (() => void) | null = null;
  private unsubEnded: (() => void) | null = null;
  private unsubPos: (() => void) | null = null;
  private lastSeekTick = 0;

  constructor(private readonly engine: PianoPlaybackEngine | null) {
    if (engine) {
      this.unsubState = engine.on('stateChange', () => this.notify());
      this.unsubEnded = engine.on('ended', () => this.notify());
      // Only forward throttled position events when paused/stopped or for low-freq toolbar readout
      this.unsubPos = engine.on('position', () => {
        if (engine.getPlaybackState() !== 'PLAYING') {
          this.notify();
        }
      });
    }
  }

  get hasEngine(): boolean {
    return this.engine !== null;
  }

  setDocument(doc: MusicIrScoreDocument): void {
    this.latestDocRef = doc;
  }

  /**
   * High-frequency zero-React-render read called inside Canvas overlay `requestAnimationFrame`.
   */
  getLivePosition(): PlaybackPosition {
    if (!this.engine || this.engine.getPlaybackState() === 'IDLE') {
      return {
        tick: this.lastSeekTick,
        seconds: 0,
        durationTicks: this.latestDocRef?.duration_ticks ?? 0,
        durationSeconds: this.latestDocRef?.duration_seconds ?? 0,
        bpm: this.latestDocRef?.tempo_map[0]?.bpm ?? 120,
        barBeat: null,
        progress: 0,
        loop: null,
      };
    }
    return this.engine.getCurrentPosition();
  }

  getLivePlayheadTick(): number {
    return this.getLivePosition().tick;
  }

  isPlaying(): boolean {
    return this.engine?.getPlaybackState() === 'PLAYING';
  }

  getSnapshot(): PlaybackBridgeSnapshot {
    const pos = this.getLivePosition();
    const state: PlaybackState = this.engine?.getPlaybackState() ?? 'IDLE';
    return {
      playbackState: state,
      isPlaying: state === 'PLAYING',
      tick: pos.tick,
      seconds: pos.seconds,
      bpm: pos.bpm,
    };
  }

  subscribe(listener: (snap: PlaybackBridgeSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async ensureLoaded(): Promise<void> {
    if (!this.engine || !this.latestDocRef) return;
    if (this.loadedDocRef === this.latestDocRef && this.engine.getPlaybackState() !== 'IDLE') {
      return;
    }
    const prevTick = this.getLivePlayheadTick();
    await this.engine.load(this.latestDocRef);
    this.loadedDocRef = this.latestDocRef;
    const clamped = Math.max(0, Math.min(this.latestDocRef.duration_ticks, prevTick));
    if (clamped > 0) {
      this.engine.seek(clamped);
    }
  }

  async play(): Promise<void> {
    if (!this.engine) return;
    await this.ensureLoaded();
    const state = this.engine.getPlaybackState();
    if (state === 'PAUSED') {
      await this.engine.resume();
    } else if (state !== 'PLAYING') {
      await this.engine.play();
    }
    this.notify();
  }

  pause(): void {
    if (!this.engine) return;
    if (this.engine.getPlaybackState() === 'PLAYING') {
      this.engine.pause();
      this.lastSeekTick = this.engine.getCurrentPosition().tick;
      this.notify();
    }
  }

  async togglePlayPause(): Promise<void> {
    if (this.isPlaying()) {
      this.pause();
    } else {
      await this.play();
    }
  }

  stop(): void {
    this.lastSeekTick = 0;
    if (!this.engine) {
      this.notify();
      return;
    }
    const st = this.engine.getPlaybackState();
    if (st !== 'IDLE' && st !== 'DISPOSED') {
      this.engine.stop();
      this.notify();
    }
  }

  seek(tick: number): void {
    const maxTick = this.latestDocRef?.duration_ticks ?? tick;
    const clamped = Math.max(0, Math.min(maxTick, Math.round(tick)));
    this.lastSeekTick = clamped;
    if (this.engine) {
      const st = this.engine.getPlaybackState();
      if (st === 'READY' || st === 'PLAYING' || st === 'PAUSED' || st === 'STOPPED') {
        this.engine.seek(clamped);
      }
    }
    this.notify();
  }

  dispose(): void {
    this.unsubState?.();
    this.unsubEnded?.();
    this.unsubPos?.();
    this.unsubState = null;
    this.unsubEnded = null;
    this.unsubPos = null;
    this.listeners.clear();
  }

  private notify(): void {
    const snap = this.getSnapshot();
    for (const l of [...this.listeners]) {
      l(snap);
    }
  }
}
