/**
 * Audio Clock & Timer Port.
 *
 * Decouples the Look-Ahead Scheduler from global `setInterval` and browser `AudioContext`,
 * enabling:
 * - Sample-accurate hardware `AudioContext.currentTime` in browsers (`WebAudioClockAdapter`).
 * - 100% deterministic virtual time stepping in Node.js CI unit tests (`FakeAudioClock`).
 */

export type TimerHandle = number;
export type AudioClockState = 'running' | 'suspended' | 'closed' | 'interrupted';

export interface AudioClockPort {
  /** Monotonic hardware/audio clock time in seconds (analogous to AudioContext.currentTime). */
  readonly currentTime: number;
  /** Current audio context state when backed by Web Audio. */
  readonly state: AudioClockState;
  /** Resumes suspended browser AudioContext (typically called during user gesture play/resume). */
  resume(): Promise<void>;
  /** Suspends browser AudioContext on pause/stop if owned. */
  suspend(): Promise<void>;
  /** Schedules a repeating scheduler polling timer (used ONLY as look-ahead wake-up, NOT note timing). */
  setInterval(callback: () => void, intervalMs: number): TimerHandle;
  /** Cancels a repeating scheduler polling timer cleanly. */
  clearInterval(handle: TimerHandle): void;
  /** Closes owned AudioContext and clears any dangling timers. */
  dispose(): Promise<void>;
}

/**
 * Browser Web Audio API implementation backed by a real `BaseAudioContext` / `AudioContext`.
 */
export class WebAudioClockAdapter implements AudioClockPort {
  private readonly activeTimers = new Set<ReturnType<typeof globalThis.setInterval>>();
  private readonly handleMap = new Map<TimerHandle, ReturnType<typeof globalThis.setInterval>>();
  private nextHandle = 1;
  private disposed = false;

  constructor(
    private readonly context: BaseAudioContext,
    private readonly ownsContext = false,
  ) {}

  get audioContext(): BaseAudioContext {
    return this.context;
  }

  get currentTime(): number {
    return this.context.currentTime;
  }

  get state(): AudioClockState {
    return this.context.state;
  }

  async resume(): Promise<void> {
    if (this.disposed) return;
    if ('resume' in this.context && typeof this.context.resume === 'function') {
      if (this.context.state === 'suspended' || this.context.state === 'interrupted') {
        await this.context.resume();
      }
    }
  }

  async suspend(): Promise<void> {
    if (this.disposed) return;
    if (
      this.ownsContext &&
      'suspend' in this.context &&
      typeof this.context.suspend === 'function' &&
      this.context.state === 'running'
    ) {
      await this.context.suspend();
    }
  }

  setInterval(callback: () => void, intervalMs: number): TimerHandle {
    const id = this.nextHandle++;
    const nativeTimer = globalThis.setInterval(callback, Math.max(5, Math.round(intervalMs)));
    this.activeTimers.add(nativeTimer);
    this.handleMap.set(id, nativeTimer);
    return id;
  }

  clearInterval(handle: TimerHandle): void {
    const nativeTimer = this.handleMap.get(handle);
    if (nativeTimer !== undefined) {
      globalThis.clearInterval(nativeTimer);
      this.activeTimers.delete(nativeTimer);
      this.handleMap.delete(handle);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const nativeTimer of this.activeTimers) {
      globalThis.clearInterval(nativeTimer);
    }
    this.activeTimers.clear();
    this.handleMap.clear();
    if (
      this.ownsContext &&
      'close' in this.context &&
      typeof this.context.close === 'function' &&
      this.context.state !== 'closed'
    ) {
      await this.context.close();
    }
  }
}
