/**
 * Deterministic Virtual AudioClock for fast, zero-flake Node.js CI unit tests.
 *
 * Simulates monotonic `AudioContext.currentTime` and exact interval firing without
 * wall-clock `setTimeout` jitter or physical audio hardware requirements.
 */

import type { AudioClockPort, AudioClockState, TimerHandle } from '../adapters/audio-clock.js';

interface ScheduledInterval {
  readonly id: TimerHandle;
  readonly callback: () => void;
  readonly intervalSec: number;
  nextFireAtSec: number;
}

export class FakeAudioClock implements AudioClockPort {
  private _currentTime = 0;
  private _state: AudioClockState = 'suspended';
  private nextHandle = 1;
  private readonly timers = new Map<TimerHandle, ScheduledInterval>();

  resumeCount = 0;
  suspendCount = 0;
  disposeCount = 0;

  constructor(initialTimeSec = 0) {
    this._currentTime = initialTimeSec;
  }

  get currentTime(): number {
    return this._currentTime;
  }

  get state(): AudioClockState {
    return this._state;
  }

  get activeTimerCount(): number {
    return this.timers.size;
  }

  async resume(): Promise<void> {
    if (this._state === 'closed') return;
    this._state = 'running';
    this.resumeCount += 1;
  }

  async suspend(): Promise<void> {
    if (this._state === 'closed') return;
    this._state = 'suspended';
    this.suspendCount += 1;
  }

  setInterval(callback: () => void, intervalMs: number): TimerHandle {
    const id = this.nextHandle++;
    const intervalSec = Math.max(0.001, intervalMs / 1000.0);
    this.timers.set(id, {
      id,
      callback,
      intervalSec,
      nextFireAtSec: this._currentTime + intervalSec,
    });
    return id;
  }

  clearInterval(handle: TimerHandle): void {
    this.timers.delete(handle);
  }

  /** Simulates an OS-level audio interruption (e.g. phone call / backgrounded mobile tab). */
  setState(state: AudioClockState): void {
    this._state = state;
  }

  async dispose(): Promise<void> {
    this.timers.clear();
    this._state = 'closed';
    this.disposeCount += 1;
  }

  /**
   * Advances virtual audio time by `deltaSeconds`, firing all registered scheduler intervals
   * in exact chronological order (just like real Web Audio time progressing under browser timers).
   */
  advanceBy(deltaSeconds: number): void {
    if (deltaSeconds < 0) {
      throw new RangeError('FakeAudioClock cannot move backwards.');
    }
    const targetTime = this._currentTime + deltaSeconds;

    while (true) {
      let earliest: ScheduledInterval | null = null;
      for (const timer of this.timers.values()) {
        if (timer.nextFireAtSec <= targetTime + 1e-12) {
          if (!earliest || timer.nextFireAtSec < earliest.nextFireAtSec) {
            earliest = timer;
          }
        }
      }
      if (!earliest) break;

      this._currentTime = earliest.nextFireAtSec;
      earliest.nextFireAtSec += earliest.intervalSec;
      earliest.callback();
    }

    this._currentTime = targetTime;
  }
}
