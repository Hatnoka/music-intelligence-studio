/**
 * Drift-Free Web Audio Look-Ahead Scheduler (`LookAheadScheduler`).
 *
 * Implements the industry-standard two-tier Web Audio look-ahead pattern:
 * - JavaScript polling timer (`scheduleIntervalMs`, default 25ms) acts ONLY as a wake-up trigger
 *   and NEVER as the timing source for musical events.
 * - Every note_on, note_off, control_change, and tempo_change is scheduled onto the monotonic
 *   hardware audio clock (`AudioClockPort.currentTime`) within a bounded look-ahead window
 *   (`lookaheadSeconds`, default 120ms):
 *
 *     audioTime(event) = anchorAudioTimeSec + (event.scoreTimeSec - anchorScoreTimeSec) / playbackRate
 *
 * Key Guarantees:
 * - Zero cumulative timing drift across arbitrarily long scores (events are always anchored
 *   against exact piecewise-integrated tick-to-seconds timestamps, never incremental `+= dt`).
 * - Bounded per-window event dispatch cap (`maxEventsPerLookaheadWindow`) prevents UI freezes
 *   or browser audio-thread stalls on pathological scores.
 * - Seamless loop wrapping: releases voices at exact `loopEndAudioTime` and advances the anchor
 *   across the loop boundary inside the same look-ahead pass (zero inter-loop gap or drift).
 * - Live tempo map & playbackRate changes re-anchor seamlessly at the current musical tick.
 */

import type { MusicIrTempoEvent } from '@mis/music-ir';
import type { AudioClockPort, TimerHandle } from '../adapters/audio-clock.js';
import {
  resolveRendererVelocity,
  type PianoAudioRenderer,
} from '../audio/piano-audio-renderer.js';
import {
  collectEffectiveControlStateBeforeTick,
  findFirstEventIndexAtOrAfterTick,
  recomputeCompiledEventTimes,
  type CompiledScoreData,
} from '../events/event-compiler.js';
import type {
  DefaultVelocityPolicy,
  PlaybackLoopRange,
  PlaybackResourceLimits,
  SchedulerConfig,
} from '../types.js';

export interface SchedulerCallbacks {
  onTempoChange?: (payload: {
    tick: number;
    bpm: number;
    audioTime: number;
    tempoMap: readonly MusicIrTempoEvent[];
  }) => void;
  onLoopWrap?: (payload: {
    iteration: number;
    loopStartTick: number;
    loopEndTick: number;
    audioTime: number;
  }) => void;
  onEnded?: (payload: { finalTick: number; durationTicks: number }) => void;
  onPosition?: () => void;
  onWarning?: (payload: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  }) => void;
}

export interface SchedulerDiagnostics {
  readonly running: boolean;
  readonly timerActive: boolean;
  readonly eventCursor: number;
  readonly totalCompiledEvents: number;
  readonly totalEventsDispatched: number;
  readonly lookaheadPasses: number;
  readonly loopIterations: number;
  readonly windowCapWarnings: number;
}

export class LookAheadScheduler {
  private scoreData: CompiledScoreData | null = null;
  private timerHandle: TimerHandle | null = null;
  private running = false;

  // Drift-free anchor pair: at `anchorAudioTimeSec`, musical score position is `anchorScoreTimeSec`
  private anchorAudioTimeSec = 0;
  private anchorScoreTimeSec = 0;
  private pausedScoreTick = 0;
  private playbackRate: number;

  private eventCursor = 0;
  private loop: PlaybackLoopRange | null = null;
  private loopIterations = 0;

  // Track active sounding noteIds scheduled into the current window so loop-wrap can release cleanly
  private readonly scheduledActiveNotes = new Map<
    string,
    { trackId: string; midiPitch: number; channel: number }
  >();

  private lastPositionEmitAudioTime = -Infinity;
  private totalEventsDispatched = 0;
  private lookaheadPasses = 0;
  private windowCapWarnings = 0;

  constructor(
    private readonly clock: AudioClockPort,
    private readonly renderer: PianoAudioRenderer,
    private readonly config: SchedulerConfig,
    private readonly limits: PlaybackResourceLimits,
    private readonly velocityPolicy: DefaultVelocityPolicy,
    private readonly callbacks: SchedulerCallbacks = {},
  ) {
    this.playbackRate = config.playbackRate;
  }

  load(scoreData: CompiledScoreData): void {
    this.stopTimer();
    this.running = false;
    this.scoreData = scoreData;
    this.pausedScoreTick = 0;
    this.anchorScoreTimeSec = 0;
    this.anchorAudioTimeSec = this.clock.currentTime;
    this.eventCursor = 0;
    this.loop = null;
    this.loopIterations = 0;
    this.scheduledActiveNotes.clear();
    const diag = this.renderer.getDiagnostics();
    if (!diag.disposed) {
      this.resetPlaybackState(this.clock.currentTime);
    }
  }

  getPlaybackRate(): number {
    return this.playbackRate;
  }

  getLoop(): PlaybackLoopRange | null {
    return this.loop ? { ...this.loop } : null;
  }

  setLoop(range: PlaybackLoopRange | null): void {
    this.loop = range ? { ...range } : null;
    this.loopIterations = 0;
  }

  /**
   * Computes exact current musical position in seconds & integer ticks from `clock.currentTime`.
   */
  getCurrentScoreTimeAndTick(): { seconds: number; tick: number } {
    if (!this.scoreData) {
      return { seconds: 0, tick: 0 };
    }
    const timeline = this.scoreData.timeline;

    if (!this.running) {
      const clampedTick = Math.max(0, Math.min(timeline.durationTicks, this.pausedScoreTick));
      return {
        tick: clampedTick,
        seconds: timeline.tickToSeconds(clampedTick),
      };
    }

    const elapsedAudio = Math.max(0, this.clock.currentTime - this.anchorAudioTimeSec);
    let scoreSec = this.anchorScoreTimeSec + elapsedAudio * this.playbackRate;

    if (this.loop) {
      const loopStartSec = timeline.tickToSeconds(this.loop.startTick);
      const loopEndSec = timeline.tickToSeconds(this.loop.endTick);
      const loopDur = loopEndSec - loopStartSec;
      if (loopDur > 0 && scoreSec >= loopEndSec) {
        scoreSec = loopStartSec + ((scoreSec - loopStartSec) % loopDur);
      }
    } else if (scoreSec > timeline.durationSeconds) {
      scoreSec = timeline.durationSeconds;
    }

    const tick = Math.min(timeline.durationTicks, timeline.secondsToTick(scoreSec));
    return { seconds: scoreSec, tick };
  }

  /**
   * Starts or resumes look-ahead scheduling from `fromTick`.
   */
  start(fromTick: number): void {
    if (!this.scoreData) return;
    const timeline = this.scoreData.timeline;
    const startTick = Math.max(0, Math.min(timeline.durationTicks, Math.round(fromTick)));

    this.stopTimer();
    this.scheduledActiveNotes.clear();

    const nowAudio = this.clock.currentTime;
    this.anchorAudioTimeSec = nowAudio;
    this.anchorScoreTimeSec = timeline.tickToSeconds(startTick);
    this.pausedScoreTick = startTick;
    this.eventCursor = findFirstEventIndexAtOrAfterTick(this.scoreData.events, startTick);
    this.running = true;
    this.lastPositionEmitAudioTime = -Infinity;

    // Always clear stale controller state (CC64/CC7/CC11) before restoring effective prior controls
    // at `startTick` so a previous playback run can never bleed sustain pedal state forward.
    this.resetPlaybackControllers(nowAudio);
    if (startTick > 0) {
      this.applyEffectiveControlsAt(startTick, nowAudio);
    }

    // Immediate first look-ahead pass so notes at tick 0 play with minimal latency!
    this.tick();

    if (this.running) {
      this.timerHandle = this.clock.setInterval(() => {
        this.tick();
      }, this.config.scheduleIntervalMs);
    }
  }

  pause(): number {
    const { tick } = this.getCurrentScoreTimeAndTick();
    this.stopTimer();
    this.running = false;
    this.pausedScoreTick = tick;
    this.scheduledActiveNotes.clear();
    this.resetPlaybackState(this.clock.currentTime);
    return tick;
  }

  stop(): void {
    this.stopTimer();
    this.running = false;
    this.pausedScoreTick = 0;
    this.anchorScoreTimeSec = 0;
    this.anchorAudioTimeSec = this.clock.currentTime;
    this.eventCursor = 0;
    this.loopIterations = 0;
    this.scheduledActiveNotes.clear();
    this.resetPlaybackState(this.clock.currentTime);
  }

  seek(targetTick: number): number {
    if (!this.scoreData) return 0;
    const timeline = this.scoreData.timeline;
    const clamped = Math.max(0, Math.min(timeline.durationTicks, Math.round(targetTick)));
    const wasRunning = this.running;

    this.resetPlaybackState(this.clock.currentTime);
    this.scheduledActiveNotes.clear();
    this.pausedScoreTick = clamped;

    if (wasRunning) {
      this.start(clamped);
    } else {
      this.anchorScoreTimeSec = timeline.tickToSeconds(clamped);
      this.anchorAudioTimeSec = this.clock.currentTime;
      this.eventCursor = findFirstEventIndexAtOrAfterTick(this.scoreData.events, clamped);
    }
    return clamped;
  }

  /**
   * Updates tempo map dynamically — works seamlessly even while playback is actively running!
   */
  updateTempoMap(nextTempoMap: readonly MusicIrTempoEvent[]): void {
    if (!this.scoreData) return;
    const { tick: curTick } = this.getCurrentScoreTimeAndTick();
    const timeline = this.scoreData.timeline;

    timeline.updateTempoMap(nextTempoMap);
    recomputeCompiledEventTimes(this.scoreData.events, timeline);

    if (this.running) {
      const nowAudio = this.clock.currentTime;
      this.anchorAudioTimeSec = nowAudio;
      this.anchorScoreTimeSec = timeline.tickToSeconds(curTick);
      this.eventCursor = findFirstEventIndexAtOrAfterTick(this.scoreData.events, curTick);
      this.callbacks.onTempoChange?.({
        tick: curTick,
        bpm: timeline.getTempoAtTick(curTick),
        audioTime: nowAudio,
        tempoMap: timeline.getTempoMap(),
      });
      this.tick();
    } else {
      this.anchorScoreTimeSec = timeline.tickToSeconds(this.pausedScoreTick);
      this.eventCursor = findFirstEventIndexAtOrAfterTick(
        this.scoreData.events,
        this.pausedScoreTick,
      );
    }
  }

  setPlaybackRate(nextRate: number): void {
    if (!this.scoreData) {
      this.playbackRate = nextRate;
      return;
    }
    if (this.running) {
      const { seconds: curSec } = this.getCurrentScoreTimeAndTick();
      this.anchorAudioTimeSec = this.clock.currentTime;
      this.anchorScoreTimeSec = curSec;
    }
    this.playbackRate = nextRate;
  }

  /**
   * Single bounded look-ahead scheduling pass.
   * Exposed cleanly so both timer ticks and deterministic unit tests drive the exact same logic.
   */
  tick(): void {
    if (!this.running || !this.scoreData) return;
    this.lookaheadPasses += 1;

    const nowAudio = this.clock.currentTime;
    const horizonAudio = nowAudio + this.config.lookaheadSeconds;
    const timeline = this.scoreData.timeline;
    const events = this.scoreData.events;

    let dispatchedThisWindow = 0;
    const maxPerWindow = this.limits.maxEventsPerLookaheadWindow;

    // Loop-aware bounded look-ahead sweep
    let guardPasses = 0;
    const maxLoopWrapsPerTick = 4;

    while (this.running && guardPasses <= maxLoopWrapsPerTick) {
      guardPasses += 1;

      const loopActive = this.loop !== null;
      const loopStartTick = this.loop?.startTick ?? 0;
      const loopEndTick = this.loop?.endTick ?? timeline.durationTicks;
      const loopStartSec = loopActive ? timeline.tickToSeconds(loopStartTick) : 0;
      const loopEndSec = loopActive
        ? timeline.tickToSeconds(loopEndTick)
        : timeline.durationSeconds;

      // Score-time horizon corresponding to `horizonAudio`
      const horizonScoreSec =
        this.anchorScoreTimeSec + (horizonAudio - this.anchorAudioTimeSec) * this.playbackRate;

      const effectiveEndScoreSec = loopActive ? Math.min(horizonScoreSec, loopEndSec) : horizonScoreSec;

      while (this.eventCursor < events.length) {
        const evt = events[this.eventCursor]!;

        // Stop before loop boundary (boundary wrap handled explicitly below)
        if (loopActive && evt.tick >= loopEndTick) {
          break;
        }
        if (evt.scoreTimeSec > effectiveEndScoreSec + 1e-9) {
          break;
        }

        if (dispatchedThisWindow >= maxPerWindow) {
          this.windowCapWarnings += 1;
          this.callbacks.onWarning?.({
            code: 'LOOKAHEAD_WINDOW_EVENT_CAP_REACHED',
            message: `Reached per-window event dispatch cap (${maxPerWindow}); deferring remaining events to next look-ahead tick.`,
            details: { cursor: this.eventCursor, maxPerWindow },
          });
          break;
        }

        const targetAudioTime = Math.max(
          nowAudio,
          this.anchorAudioTimeSec +
            (evt.scoreTimeSec - this.anchorScoreTimeSec) / this.playbackRate,
        );

        this.dispatchCompiledEvent(evt, targetAudioTime);
        this.eventCursor += 1;
        dispatchedThisWindow += 1;
        this.totalEventsDispatched += 1;
      }

      // If we hit the per-window cap, pause scheduling until next interval
      if (dispatchedThisWindow >= maxPerWindow) {
        break;
      }

      // Handle seamless loop wrap when loopEndSec falls inside the current look-ahead window
      if (loopActive && horizonScoreSec >= loopEndSec - 1e-9) {
        const loopEndAudioTime = Math.max(
          nowAudio,
          this.anchorAudioTimeSec +
            (loopEndSec - this.anchorScoreTimeSec) / this.playbackRate,
        );

        // Release any active/sustained notes cleanly at the exact loop boundary
        this.releaseActiveScheduledNotes(loopEndTick, loopEndAudioTime);

        this.loopIterations += 1;
        this.anchorAudioTimeSec = loopEndAudioTime;
        this.anchorScoreTimeSec = loopStartSec;
        this.eventCursor = findFirstEventIndexAtOrAfterTick(events, loopStartTick);

        if (loopStartTick > 0) {
          this.applyEffectiveControlsAt(loopStartTick, loopEndAudioTime);
        }

        this.callbacks.onLoopWrap?.({
          iteration: this.loopIterations,
          loopStartTick,
          loopEndTick,
          audioTime: loopEndAudioTime,
        });

        // Continue loop in case events immediately after `loopStartTick` also fall within `horizonAudio`!
        continue;
      }

      // Handle natural end-of-score once the current audio clock reaches the score end
      const currentScoreSec =
        this.anchorScoreTimeSec + (nowAudio - this.anchorAudioTimeSec) * this.playbackRate;
      if (!loopActive && this.eventCursor >= events.length && currentScoreSec >= timeline.durationSeconds - 1e-6) {
        this.stopTimer();
        this.running = false;
        this.pausedScoreTick = timeline.durationTicks;
        this.resetPlaybackState(nowAudio);
        this.scheduledActiveNotes.clear();
        this.callbacks.onPosition?.();
        this.callbacks.onEnded?.({
          finalTick: timeline.durationTicks,
          durationTicks: timeline.durationTicks,
        });
        return;
      }

      break;
    }

    // Throttled position notification
    const emitMinDeltaSec = this.config.positionEmitIntervalMs / 1000.0;
    if (nowAudio - this.lastPositionEmitAudioTime >= emitMinDeltaSec - 1e-6) {
      this.lastPositionEmitAudioTime = nowAudio;
      this.callbacks.onPosition?.();
    }
  }

  getDiagnostics(): SchedulerDiagnostics {
    return {
      running: this.running,
      timerActive: this.timerHandle !== null,
      eventCursor: this.eventCursor,
      totalCompiledEvents: this.scoreData?.events.length ?? 0,
      totalEventsDispatched: this.totalEventsDispatched,
      lookaheadPasses: this.lookaheadPasses,
      loopIterations: this.loopIterations,
      windowCapWarnings: this.windowCapWarnings,
    };
  }

  dispose(): void {
    this.stopTimer();
    this.running = false;
    this.scoreData = null;
    this.scheduledActiveNotes.clear();
  }

  private stopTimer(): void {
    if (this.timerHandle !== null) {
      this.clock.clearInterval(this.timerHandle);
      this.timerHandle = null;
    }
  }

  private applyEffectiveControlsAt(targetTick: number, audioTime: number): void {
    if (!this.scoreData) return;
    const effective = collectEffectiveControlStateBeforeTick(this.scoreData.events, targetTick);
    for (const ctrl of effective) {
      this.renderer.controlChange({
        audioTime,
        tick: targetTick,
        trackId: ctrl.trackId,
        controlType: ctrl.controlType,
        controllerNumber: ctrl.controllerNumber,
        value: ctrl.value,
        channel: ctrl.channel,
      });
    }
  }

  /**
   * Explicitly resets controller state (CC64 OFF, CC7/CC11 default) without assuming
   * `allNotesOff` clears CC64 on custom renderer implementations.
   */
  private resetPlaybackControllers(audioTime: number): void {
    if (this.renderer.getDiagnostics().disposed) return;
    if (this.renderer.resetControllers) {
      this.renderer.resetControllers(audioTime);
      return;
    }
    this.renderer.controlChange({
      audioTime,
      tick: this.pausedScoreTick,
      trackId: '__reset__',
      controlType: 'sustain_pedal',
      controllerNumber: 64,
      value: 0,
      channel: 0,
    });
  }

  /**
   * Releases ONLY `'playback'` voices (preserving any actively held live `'audition'` keys)
   * and explicitly resets playback MIDI controllers (CC64/CC7/CC11).
   */
  private resetPlaybackState(audioTime: number): void {
    if (this.renderer.getDiagnostics().disposed) return;
    this.renderer.allNotesOff(audioTime, { owner: 'playback' });
    this.resetPlaybackControllers(audioTime);
  }

  private releaseActiveScheduledNotes(boundaryTick: number, boundaryAudioTime: number): void {
    // Release active playback notes and explicitly reset CC64 at loop boundary (preserving audition keys)
    for (const [noteId, info] of this.scheduledActiveNotes.entries()) {
      this.renderer.noteOff({
        audioTime: boundaryAudioTime,
        tick: boundaryTick,
        trackId: info.trackId,
        noteId,
        midiPitch: info.midiPitch,
        releaseVelocity: null,
        channel: info.channel,
        owner: 'playback',
      });
    }
    this.scheduledActiveNotes.clear();
    this.resetPlaybackState(boundaryAudioTime);
  }

  private dispatchCompiledEvent(
    evt: CompiledScoreData['events'][number],
    audioTime: number,
  ): void {
    switch (evt.type) {
      case 'note_on': {
        const { resolvedVelocity, velocitySource } = resolveRendererVelocity(
          evt.rawVelocity,
          this.velocityPolicy,
        );
        this.scheduledActiveNotes.set(evt.noteId, {
          trackId: evt.trackId,
          midiPitch: evt.midiPitch,
          channel: evt.channel,
        });
        this.renderer.noteOn({
          audioTime,
          tick: evt.tick,
          trackId: evt.trackId,
          noteId: evt.noteId,
          midiPitch: evt.midiPitch,
          rawVelocity: evt.rawVelocity,
          resolvedVelocity,
          velocitySource,
          channel: evt.channel,
          owner: 'playback',
        });
        break;
      }
      case 'note_off': {
        this.scheduledActiveNotes.delete(evt.noteId);
        this.renderer.noteOff({
          audioTime,
          tick: evt.tick,
          trackId: evt.trackId,
          noteId: evt.noteId,
          midiPitch: evt.midiPitch,
          releaseVelocity: evt.releaseVelocity,
          channel: evt.channel,
          owner: 'playback',
        });
        break;
      }
      case 'control_change': {
        this.renderer.controlChange({
          audioTime,
          tick: evt.tick,
          trackId: evt.trackId,
          controlType: evt.controlType,
          controllerNumber: evt.controllerNumber,
          value: evt.value,
          channel: evt.channel,
        });
        break;
      }
      case 'tempo_change': {
        if (this.scoreData) {
          this.callbacks.onTempoChange?.({
            tick: evt.tick,
            bpm: evt.bpm,
            audioTime,
            tempoMap: this.scoreData.timeline.getTempoMap(),
          });
        }
        break;
      }
    }
  }
}
