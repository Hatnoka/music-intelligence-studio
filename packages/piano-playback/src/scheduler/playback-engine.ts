/**
 * PianoPlaybackEngine — Top-Level UI-Independent Playback Controller (Phase 05.5).
 *
 * Strictly enforces the Playback State Machine:
 *   IDLE -> load(score) -> READY
 *   READY / STOPPED -> play() -> PLAYING
 *   PLAYING -> pause() -> PAUSED -> resume() / play() -> PLAYING
 *   PLAYING / PAUSED / READY -> stop() -> STOPPED
 *   Any -> dispose() -> DISPOSED (terminal, idempotent)
 *
 * Security & Integrity Guarantees:
 * - Validates every Music IR v1.0.0 score through all 3 layers of `@mis/music-ir`'s
 *   `validateMusicIr` (structural + semantic + business + resource limits) BEFORE compiling.
 * - Never mutates the caller's `MusicIrScoreDocument` (zero write-back of renderer defaults).
 * - Cleans up all timers, audio nodes, and event listeners on `dispose()`.
 */

import {
  validateMusicIr,
  type MusicIrScoreDocument,
  type MusicIrTempoEvent,
} from '@mis/music-ir';
import type { AudioClockPort } from '../adapters/audio-clock.js';
import type {
  PianoAudioRenderer,
  RendererDiagnostics,
} from '../audio/piano-audio-renderer.js';
import {
  compileScoreEvents,
  type CompiledScoreData,
} from '../events/event-compiler.js';
import { PlaybackTimeline } from '../timeline/playback-timeline.js';
import {
  DEFAULT_PLAYBACK_RESOURCE_LIMITS,
  DEFAULT_SCHEDULER_CONFIG,
  DEFAULT_VELOCITY_POLICY,
  PlaybackStateError,
  PlaybackValidationError,
  type DefaultVelocityPolicy,
  type PlaybackEngineOptions,
  type PlaybackEventListener,
  type PlaybackEventMap,
  type PlaybackPosition,
  type PlaybackResourceLimits,
  type PlaybackState,
  type SchedulerConfig,
} from '../types.js';
import {
  LookAheadScheduler,
  type SchedulerDiagnostics,
} from './lookahead-scheduler.js';

export interface PlaybackEngineDiagnostics {
  readonly state: PlaybackState;
  readonly loadedScoreId: string | null;
  readonly loadedRevisionId: string | null;
  readonly activeListenerCount: number;
  readonly scheduler: SchedulerDiagnostics;
  readonly renderer: RendererDiagnostics;
}

export class PianoPlaybackEngine {
  private state: PlaybackState = 'IDLE';
  private compiled: CompiledScoreData | null = null;
  private readonly scheduler: LookAheadScheduler;
  private readonly limits: PlaybackResourceLimits;
  private readonly schedulerConfig: SchedulerConfig;
  private readonly velocityPolicy: DefaultVelocityPolicy;
  private readonly enforcePianoOnly: boolean;

  private readonly listeners: {
    [K in keyof PlaybackEventMap]: Set<PlaybackEventListener<K>>;
  } = {
    stateChange: new Set(),
    position: new Set(),
    tempoChange: new Set(),
    loopWrap: new Set(),
    ended: new Set(),
    warning: new Set(),
    error: new Set(),
  };

  constructor(
    private readonly clock: AudioClockPort,
    private readonly renderer: PianoAudioRenderer,
    options?: PlaybackEngineOptions,
  ) {
    this.limits = {
      ...DEFAULT_PLAYBACK_RESOURCE_LIMITS,
      ...options?.limits,
    };
    this.schedulerConfig = {
      ...DEFAULT_SCHEDULER_CONFIG,
      ...options?.scheduler,
    };
    this.velocityPolicy = {
      ...DEFAULT_VELOCITY_POLICY,
      ...options?.velocityPolicy,
    };
    this.enforcePianoOnly = options?.enforcePianoOnly ?? true;

    this.scheduler = new LookAheadScheduler(
      this.clock,
      this.renderer,
      this.schedulerConfig,
      this.limits,
      this.velocityPolicy,
      {
        onTempoChange: (payload) => this.emit('tempoChange', payload),
        onLoopWrap: (payload) => this.emit('loopWrap', payload),
        onPosition: () => this.emit('position', this.getCurrentPosition()),
        onWarning: (payload) => this.emit('warning', payload),
        onEnded: (payload) => {
          if (this.state === 'PLAYING') {
            this.transitionTo('STOPPED');
            this.emit('ended', payload);
          }
        },
      },
    );
  }

  /**
   * Validates and loads a Canonical Music IR v1.0.0 score directly for playback.
   * Rejects invalid, unsupported-version, or oversized documents BEFORE scheduling.
   */
  async load(score: MusicIrScoreDocument): Promise<void> {
    this.assertNotDisposed('load');

    const validation = validateMusicIr(score, {
      maxDocumentBytes: this.limits.maxDocumentBytes,
      maxNotesPerScore: this.limits.maxNotes,
      enforcePianoOnly: this.enforcePianoOnly,
    });
    if (!validation.valid) {
      const tooLarge = validation.issues.some(
        (i) =>
          i.code === 'DOCUMENT_TOO_LARGE' ||
          i.code === 'TOO_MANY_NOTES' ||
          i.code === 'TOO_MANY_TRACKS',
      );
      throw new PlaybackValidationError(
        tooLarge ? 'RESOURCE_LIMIT_EXCEEDED' : 'INVALID_MUSIC_IR',
        `Cannot load invalid Music IR document (${validation.issues.length} issue(s)): ${validation.issues[0]?.code ?? 'UNKNOWN'} — ${validation.issues[0]?.message ?? ''}`,
        validation.issues,
      );
    }

    // Stop any existing playback cleanly without leaving dangling voices or timers
    if (this.state === 'PLAYING' || this.state === 'PAUSED') {
      this.scheduler.stop();
    }

    const timeline = new PlaybackTimeline({
      ppq: score.ppq,
      durationTicks: score.duration_ticks,
      tempoMap: score.tempo_map,
      timeSignatureMap: score.time_signature_map,
    });

    const compiled = compileScoreEvents(score, timeline, {
      maxNotes: this.limits.maxNotes,
      maxCompiledEvents: this.limits.maxCompiledEvents,
    });

    await this.renderer.initialize();
    this.compiled = compiled;
    this.scheduler.load(compiled);
    this.transitionTo('READY');
    this.emit('position', this.getCurrentPosition());
  }

  /**
   * Starts playback from current tick (READY/STOPPED/PAUSED -> PLAYING).
   */
  async play(): Promise<void> {
    this.assertNotDisposed('play');
    if (this.state === 'IDLE' || !this.compiled) {
      throw new PlaybackStateError(
        this.state,
        'play',
        'Cannot call play() before a valid Music IR score has been loaded.',
      );
    }
    if (this.state === 'PLAYING') {
      throw new PlaybackStateError(this.state, 'play', 'Playback is already PLAYING.');
    }

    await this.clock.resume();

    // If restarting after natural end, wrap back to loopStart or tick 0
    let startTick = this.scheduler.getCurrentScoreTimeAndTick().tick;
    const loop = this.scheduler.getLoop();
    if (this.state === 'STOPPED' && startTick >= this.compiled.timeline.durationTicks) {
      startTick = loop ? loop.startTick : 0;
    } else if (loop && (startTick < loop.startTick || startTick >= loop.endTick)) {
      startTick = loop.startTick;
    }

    this.transitionTo('PLAYING');
    this.scheduler.start(startTick);
    this.emit('position', this.getCurrentPosition());
  }

  /**
   * Pauses active playback without losing exact musical tick position (PLAYING -> PAUSED).
   */
  pause(): void {
    this.assertNotDisposed('pause');
    if (this.state !== 'PLAYING') {
      throw new PlaybackStateError(
        this.state,
        'pause',
        `Cannot pause() while in state '${this.state}'; expected 'PLAYING'.`,
      );
    }
    this.scheduler.pause();
    this.transitionTo('PAUSED');
    this.emit('position', this.getCurrentPosition());
  }

  /**
   * Resumes playback from exact paused position (PAUSED -> PLAYING).
   */
  async resume(): Promise<void> {
    this.assertNotDisposed('resume');
    if (this.state !== 'PAUSED' || !this.compiled) {
      throw new PlaybackStateError(
        this.state,
        'resume',
        `Cannot resume() while in state '${this.state}'; expected 'PAUSED'.`,
      );
    }
    await this.clock.resume();
    const resumeTick = this.scheduler.getCurrentScoreTimeAndTick().tick;
    this.transitionTo('PLAYING');
    this.scheduler.start(resumeTick);
    this.emit('position', this.getCurrentPosition());
  }

  /**
   * Stops playback, releases all active/sustained voices, and resets position to tick 0.
   */
  stop(): void {
    this.assertNotDisposed('stop');
    if (this.state === 'IDLE' || !this.compiled) {
      throw new PlaybackStateError(
        this.state,
        'stop',
        'Cannot stop() before a score is loaded.',
      );
    }
    this.scheduler.stop();
    if (this.state !== 'STOPPED') {
      this.transitionTo('STOPPED');
    }
    this.emit('position', this.getCurrentPosition());
  }

  /**
   * Seeks playback to an arbitrary musical tick `[0, durationTicks]`.
   */
  seek(tick: number): void {
    this.assertNotDisposed('seek');
    if (this.state === 'IDLE' || !this.compiled) {
      throw new PlaybackStateError(
        this.state,
        'seek',
        'Cannot seek() before a score is loaded.',
      );
    }
    if (!Number.isFinite(tick) || tick < 0) {
      throw new PlaybackValidationError(
        'INVALID_SEEK_TICK',
        `Seek tick must be a finite number >= 0 (got ${String(tick)}).`,
      );
    }
    const maxTick = this.compiled.timeline.durationTicks;
    if (tick > maxTick) {
      throw new PlaybackValidationError(
        'INVALID_SEEK_TICK',
        `Seek tick (${tick}) exceeds score duration_ticks (${maxTick}).`,
      );
    }
    this.scheduler.seek(Math.round(tick));
    this.emit('position', this.getCurrentPosition());
  }

  /**
   * Configures a tick-exact loop range `[startTick, endTick)`.
   */
  setLoop(startTick: number, endTick: number): void {
    this.assertNotDisposed('setLoop');
    if (this.state === 'IDLE' || !this.compiled) {
      throw new PlaybackStateError(
        this.state,
        'setLoop',
        'Cannot setLoop() before a score is loaded.',
      );
    }
    if (
      !Number.isInteger(startTick) ||
      !Number.isInteger(endTick) ||
      startTick < 0 ||
      endTick <= startTick
    ) {
      throw new PlaybackValidationError(
        'INVALID_LOOP_RANGE',
        `Invalid loop range [${startTick}, ${endTick}): requires integers 0 <= startTick < endTick.`,
      );
    }
    if (endTick > this.compiled.timeline.durationTicks) {
      throw new PlaybackValidationError(
        'INVALID_LOOP_RANGE',
        `Loop endTick (${endTick}) exceeds score duration_ticks (${this.compiled.timeline.durationTicks}).`,
      );
    }
    this.scheduler.setLoop({ startTick, endTick });
    this.emit('position', this.getCurrentPosition());
  }

  /** Clears any active loop range. */
  clearLoop(): void {
    this.assertNotDisposed('clearLoop');
    this.scheduler.setLoop(null);
    if (this.compiled) {
      this.emit('position', this.getCurrentPosition());
    }
  }

  /**
   * Dynamically updates the playback tempo map (safe during active playback; never mutates Music IR).
   */
  updateTempoMap(nextTempoMap: readonly MusicIrTempoEvent[]): void {
    this.assertNotDisposed('updateTempoMap');
    if (this.state === 'IDLE' || !this.compiled) {
      throw new PlaybackStateError(
        this.state,
        'updateTempoMap',
        'Cannot updateTempoMap() before a score is loaded.',
      );
    }
    this.scheduler.updateTempoMap(nextTempoMap);
    this.emit('position', this.getCurrentPosition());
  }

  /**
   * Adjusts playback rate multiplier (0.25x .. 4.0x) seamlessly without losing position.
   */
  setPlaybackRate(rate: number): void {
    this.assertNotDisposed('setPlaybackRate');
    if (!Number.isFinite(rate) || rate < 0.25 || rate > 4.0) {
      throw new PlaybackValidationError(
        'INVALID_PLAYBACK_RATE',
        `Playback rate (${String(rate)}) must be finite within [0.25, 4.0].`,
      );
    }
    this.scheduler.setPlaybackRate(rate);
  }

  getCurrentPosition(): PlaybackPosition {
    if (!this.compiled) {
      return {
        tick: 0,
        seconds: 0,
        durationTicks: 0,
        durationSeconds: 0,
        bpm: 120,
        barBeat: null,
        progress: 0,
        loop: null,
      };
    }
    const timeline = this.compiled.timeline;
    const { tick, seconds } = this.scheduler.getCurrentScoreTimeAndTick();
    const durationTicks = timeline.durationTicks;
    const progress =
      durationTicks > 0 ? Math.max(0, Math.min(1, tick / durationTicks)) : 0;

    return {
      tick,
      seconds,
      durationTicks,
      durationSeconds: timeline.durationSeconds,
      bpm: timeline.getTempoAtTick(tick),
      barBeat: timeline.getBarBeatAtTick(tick),
      progress,
      loop: this.scheduler.getLoop(),
    };
  }

  getPlaybackState(): PlaybackState {
    return this.state;
  }

  /** Returns the configured renderer-side fallback policy applied when Music IR `velocity === null`. */
  getVelocityPolicy(): Readonly<DefaultVelocityPolicy> {
    return { ...this.velocityPolicy };
  }

  getDiagnostics(): PlaybackEngineDiagnostics {
    const activeListenerCount = Object.values(this.listeners).reduce(
      (sum, set) => sum + set.size,
      0,
    );
    return {
      state: this.state,
      loadedScoreId: this.compiled?.scoreId ?? null,
      loadedRevisionId: this.compiled?.revisionId ?? null,
      activeListenerCount,
      scheduler: this.scheduler.getDiagnostics(),
      renderer: this.renderer.getDiagnostics(),
    };
  }

  on<K extends keyof PlaybackEventMap>(
    event: K,
    listener: PlaybackEventListener<K>,
  ): () => void {
    this.assertNotDisposed('on');
    this.listeners[event].add(listener);
    return () => {
      this.off(event, listener);
    };
  }

  off<K extends keyof PlaybackEventMap>(
    event: K,
    listener: PlaybackEventListener<K>,
  ): void {
    this.listeners[event].delete(listener);
  }

  /**
   * Permanently stops playback, cancels timers, disposes audio renderer & owned clock,
   * and clears all event listeners to guarantee zero memory leaks. Idempotent.
   */
  async dispose(): Promise<void> {
    if (this.state === 'DISPOSED') return;
    this.scheduler.dispose();
    this.compiled = null;
    this.transitionTo('DISPOSED');

    await this.renderer.dispose();
    await this.clock.dispose();

    for (const set of Object.values(this.listeners)) {
      set.clear();
    }
  }

  private assertNotDisposed(action: string): void {
    if (this.state === 'DISPOSED') {
      throw new PlaybackStateError(
        'DISPOSED',
        action,
        `Cannot call '${action}' on a disposed PianoPlaybackEngine.`,
      );
    }
  }

  private transitionTo(nextState: PlaybackState): void {
    const prev = this.state;
    if (prev === nextState) return;
    this.state = nextState;
    this.emit('stateChange', { previousState: prev, state: nextState });
  }

  private emit<K extends keyof PlaybackEventMap>(
    event: K,
    payload: PlaybackEventMap[K],
  ): void {
    for (const listener of [...this.listeners[event]]) {
      listener(payload);
    }
  }
}
