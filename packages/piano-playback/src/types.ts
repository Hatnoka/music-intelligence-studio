/**
 * Core Types, State Machine Definitions, Resource Limits & Error Classes
 * for @mis/piano-playback (Phase 05.5).
 *
 * Strictly UI-independent (zero React/Next.js/NestJS/Prisma imports) and directly
 * driven by Canonical Music IR v1.0.0 (`@mis/music-ir`).
 */

import type { BarBeatPosition, MusicIrTempoEvent, MusicIrValidationIssue } from '@mis/music-ir';

export type PlaybackState = 'IDLE' | 'READY' | 'PLAYING' | 'PAUSED' | 'STOPPED' | 'DISPOSED';

export type VelocitySource = 'music_ir' | 'renderer_default';

/** Distinguishes scheduled score playback voices from live keyboard audition preview voices. */
export type VoiceOwner = 'playback' | 'audition';

/** Distinguishes active acoustic sample synthesis from synthetic fallback and test recording renderers. */
export type RendererKind = 'acoustic_sample' | 'synthetic_fallback' | 'test_recording';

/** Default dedicated polyphony pool reserved strictly for live keyboard audition voices. */
export const DEFAULT_MAX_AUDITION_POLYPHONY = 16;

export interface PlaybackLoopRange {
  startTick: number;
  endTick: number;
}

export interface PlaybackPosition {
  /** Current musical timeline position in integer ticks. */
  tick: number;
  /** Current real-time score position in seconds (mapped through tempo_map). */
  seconds: number;
  /** Total score length in ticks (0 when IDLE). */
  durationTicks: number;
  /** Total score length in seconds (0 when IDLE). */
  durationSeconds: number;
  /** Active tempo BPM at the current tick. */
  bpm: number;
  /** Musical bar/beat position at the current tick (null when IDLE). */
  barBeat: BarBeatPosition | null;
  /** Normalized progress ratio in [0, 1]. */
  progress: number;
  /** Active loop range if enabled. */
  loop: PlaybackLoopRange | null;
}

export interface PlaybackResourceLimits {
  /** Maximum serialized Music IR bytes accepted into the playback engine (default 10 MiB). */
  maxDocumentBytes: number;
  /** Maximum total note count accepted into playback (default 250,000). */
  maxNotes: number;
  /** Maximum total compiled events allowed (note_on + note_off + control + tempo; default 600,000). */
  maxCompiledEvents: number;
  /** Maximum events dispatched inside a single look-ahead scheduler window (default 512). */
  maxEventsPerLookaheadWindow: number;
  /** Maximum simultaneous active audio voices in the renderer (default 64). */
  maxPolyphony: number;
}

export const DEFAULT_PLAYBACK_RESOURCE_LIMITS: Readonly<PlaybackResourceLimits> = {
  maxDocumentBytes: 10 * 1024 * 1024, // 10 MiB
  maxNotes: 250_000,
  maxCompiledEvents: 600_000,
  maxEventsPerLookaheadWindow: 512,
  maxPolyphony: 64,
};

export interface DefaultVelocityPolicy {
  /** MIDI velocity (1..127) applied ONLY by the renderer when Music IR velocity is null. */
  defaultMidiVelocity: number;
}

export const DEFAULT_VELOCITY_POLICY: Readonly<DefaultVelocityPolicy> = {
  defaultMidiVelocity: 80, // Moderate mezzo-forte renderer playback default (never written back to Music IR)
};

export interface SchedulerConfig {
  /** Look-ahead scheduling horizon in seconds (default 0.12s = 120ms). */
  lookaheadSeconds: number;
  /** Polling timer interval in milliseconds (default 25ms). */
  scheduleIntervalMs: number;
  /** Position emission throttle interval in milliseconds (default 40ms). */
  positionEmitIntervalMs: number;
  /** Initial playback speed multiplier (default 1.0, range 0.25..4.0). */
  playbackRate: number;
}

export const DEFAULT_SCHEDULER_CONFIG: Readonly<SchedulerConfig> = {
  lookaheadSeconds: 0.12,
  scheduleIntervalMs: 25,
  positionEmitIntervalMs: 40,
  playbackRate: 1.0,
};

export interface PlaybackEngineOptions {
  scheduler?: Partial<SchedulerConfig>;
  limits?: Partial<PlaybackResourceLimits>;
  velocityPolicy?: Partial<DefaultVelocityPolicy>;
  /** When true, only piano/electric_piano tracks are permitted on load (default true for Phase 05.5). */
  enforcePianoOnly?: boolean;
}

export type PlaybackEventType = 'note_on' | 'note_off' | 'control_change' | 'tempo_change';

interface BaseCompiledEvent {
  readonly eventId: string;
  readonly type: PlaybackEventType;
  readonly tick: number;
  /** Exact score time in seconds computed via piecewise tempo integration. */
  scoreTimeSec: number;
  /** Deterministic tie-break priority at identical ticks: tempo(0) < control(1) < note_off(2) < note_on(3). */
  readonly sortPriority: number;
}

export interface CompiledNoteOnEvent extends BaseCompiledEvent {
  readonly type: 'note_on';
  readonly sortPriority: 3;
  readonly trackId: string;
  readonly noteId: string;
  readonly midiPitch: number;
  /** Raw nullable velocity from Music IR — NEVER mutated or fabricated at compilation time. */
  readonly rawVelocity: number | null;
  readonly durationTicks: number;
  readonly endTick: number;
  readonly channel: number;
}

export interface CompiledNoteOffEvent extends BaseCompiledEvent {
  readonly type: 'note_off';
  readonly sortPriority: 2;
  readonly trackId: string;
  readonly noteId: string;
  readonly midiPitch: number;
  readonly releaseVelocity: number | null;
  readonly channel: number;
}

export interface CompiledControlChangeEvent extends BaseCompiledEvent {
  readonly type: 'control_change';
  readonly sortPriority: 1;
  readonly trackId: string;
  readonly controlType: 'sustain_pedal' | 'volume' | 'expression' | 'pitch_bend' | 'midi_cc';
  readonly controllerNumber: number | null;
  readonly value: number;
  readonly channel: number;
}

export interface CompiledTempoChangeEvent extends BaseCompiledEvent {
  readonly type: 'tempo_change';
  readonly sortPriority: 0;
  readonly bpm: number;
  readonly source: string | null;
}

export type CompiledPlaybackEvent =
  | CompiledNoteOnEvent
  | CompiledNoteOffEvent
  | CompiledControlChangeEvent
  | CompiledTempoChangeEvent;

export interface PlaybackEventMap {
  stateChange: { previousState: PlaybackState; state: PlaybackState };
  position: PlaybackPosition;
  tempoChange: { tick: number; bpm: number; audioTime: number; tempoMap: readonly MusicIrTempoEvent[] };
  loopWrap: { iteration: number; loopStartTick: number; loopEndTick: number; audioTime: number };
  ended: { finalTick: number; durationTicks: number };
  warning: { code: string; message: string; details?: Record<string, unknown> };
  error: { code: string; message: string };
}

export type PlaybackEventListener<K extends keyof PlaybackEventMap> = (
  payload: PlaybackEventMap[K],
) => void;

export class PlaybackStateError extends Error {
  readonly code = 'INVALID_PLAYBACK_STATE_TRANSITION' as const;
  constructor(
    readonly currentState: PlaybackState,
    readonly attemptedAction: string,
    message?: string,
  ) {
    super(
      message ??
        `Invalid playback operation '${attemptedAction}' while engine is in state '${currentState}'.`,
    );
    this.name = 'PlaybackStateError';
  }
}

export class PlaybackValidationError extends Error {
  constructor(
    readonly code:
      | 'INVALID_MUSIC_IR'
      | 'RESOURCE_LIMIT_EXCEEDED'
      | 'INVALID_SEEK_TICK'
      | 'INVALID_LOOP_RANGE'
      | 'INVALID_TEMPO_MAP'
      | 'INVALID_PLAYBACK_RATE'
      | 'UNTRUSTED_AUDIO_ASSET_URL',
    message: string,
    readonly issues?: readonly MusicIrValidationIssue[],
  ) {
    super(message);
    this.name = 'PlaybackValidationError';
  }
}
