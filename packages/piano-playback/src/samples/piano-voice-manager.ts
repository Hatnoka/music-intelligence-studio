/**
 * Sample-Based Piano Voice Manager (`PianoVoiceManager`).
 *
 * Manages active and releasing sample voices on top of Web Audio (`AudioBufferSourceNode` ->
 * `BiquadFilterNode` -> `GainNode` -> channel/expression/master bus) OR a deterministic test graph:
 * - Keyed strictly by Music IR `note_id` so overlapping notes of the same pitch never collide.
 * - Full MIDI CC64 sustain pedal damper semantics via shared `SustainPedalController`.
 * - Bounded polyphony (`maxPolyphony`, configurable for 16, 32, 64, 96, 128+) with smart
 *   voice stealing: prefers (1) already-releasing voices, (2) oldest sustained (CC64) voice,
 *   (3) oldest held voice, with clean de-click ramp.
 * - Identity-checked voice map deletion (`this.voices.get(id) === voice`) + `releasingVoices` set
 *   to prevent async `onended` race leaks across rapid play/stop cycles.
 * - Pins active buffers in `PianoSampleCache` while sounding and unpins deterministically on cleanup.
 */

import {
  resolveVoiceOwner,
  toVoiceKey,
  type AllNotesOffOptions,
  type ScheduledControlCommand,
  type ScheduledNoteOffCommand,
  type ScheduledNoteOnCommand,
} from '../audio/piano-audio-renderer.js';
import { SustainPedalController } from '../events/sustain-pedal.js';
import { DEFAULT_MAX_AUDITION_POLYPHONY, type VoiceOwner } from '../types.js';
import type { DecodedSampleLike, PianoSampleCache } from './sample-cache.js';
import type { ResolvedSampleZone } from './sample-manifest.js';

export interface VoiceHandle {
  readonly nodeCount: number;
  start(when: number): void;
  scheduleRelease(when: number, releaseSeconds: number): void;
  stopImmediateAndDisconnect(): number;
}

export interface SampleAudioGraphPort<TBuffer extends DecodedSampleLike = AudioBuffer> {
  readonly currentTime: number;
  initializeBus(masterGain: number): number;
  setChannelVolume(normalizedVolume: number, when: number): void;
  setExpression(normalizedExpression: number, when: number): void;
  createSampleVoice(params: {
    buffer: TBuffer;
    when: number;
    playbackRate: number;
    peakGain: number;
    attackSeconds: number;
    brightnessHz: number;
    loopPoints?: { startSeconds: number; endSeconds: number } | null;
    onEnded: () => void;
  }): VoiceHandle;
  disposeBus(): number;
}

/**
 * Native Web Audio API graph adapter (`AudioBufferSourceNode -> BiquadFilterNode -> GainNode`).
 * Runs directly on Chromium/Safari/Firefox real-time C++ audio thread.
 */
export class WebAudioSampleGraphAdapter implements SampleAudioGraphPort<AudioBuffer> {
  private channelVolumeGain: GainNode | null = null;
  private expressionGain: GainNode | null = null;
  private masterGain: GainNode | null = null;

  constructor(private readonly context: BaseAudioContext) {}

  get currentTime(): number {
    return this.context.currentTime;
  }

  initializeBus(initialMasterGain: number): number {
    if (this.masterGain) return 0;
    this.channelVolumeGain = this.context.createGain();
    this.expressionGain = this.context.createGain();
    this.masterGain = this.context.createGain();

    const now = this.context.currentTime;
    this.channelVolumeGain.gain.setValueAtTime(1.0, now);
    this.expressionGain.gain.setValueAtTime(1.0, now);
    this.masterGain.gain.setValueAtTime(initialMasterGain, now);

    this.channelVolumeGain.connect(this.expressionGain);
    this.expressionGain.connect(this.masterGain);
    this.masterGain.connect(this.context.destination);
    return 3;
  }

  setChannelVolume(normalizedVolume: number, when: number): void {
    if (!this.channelVolumeGain) return;
    this.channelVolumeGain.gain.setValueAtTime(
      Math.max(0, Math.min(1, normalizedVolume)),
      Math.max(this.context.currentTime, when),
    );
  }

  setExpression(normalizedExpression: number, when: number): void {
    if (!this.expressionGain) return;
    this.expressionGain.gain.setValueAtTime(
      Math.max(0, Math.min(1, normalizedExpression)),
      Math.max(this.context.currentTime, when),
    );
  }

  createSampleVoice(params: {
    buffer: AudioBuffer;
    when: number;
    playbackRate: number;
    peakGain: number;
    attackSeconds: number;
    brightnessHz: number;
    loopPoints?: { startSeconds: number; endSeconds: number } | null;
    onEnded: () => void;
  }): VoiceHandle {
    if (!this.channelVolumeGain) {
      this.initializeBus(0.75);
    }

    const source = this.context.createBufferSource();
    const filter = this.context.createBiquadFilter();
    const envelope = this.context.createGain();

    source.buffer = params.buffer;
    source.playbackRate.setValueAtTime(params.playbackRate, params.when);
    if (params.loopPoints) {
      source.loop = true;
      source.loopStart = params.loopPoints.startSeconds;
      source.loopEnd = params.loopPoints.endSeconds;
    }

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(params.brightnessHz, params.when);
    filter.Q.setValueAtTime(0.6, params.when);

    const attack = Math.max(0.001, params.attackSeconds);
    envelope.gain.setValueAtTime(0.0001, params.when);
    envelope.gain.linearRampToValueAtTime(params.peakGain, params.when + attack);

    source.connect(filter);
    filter.connect(envelope);
    envelope.connect(this.channelVolumeGain!);

    let disposed = false;
    source.onended = () => {
      params.onEnded();
    };

    const disconnectAll = (): number => {
      if (disposed) return 0;
      disposed = true;
      source.onended = null;
      try {
        source.disconnect();
      } catch {
        // Ignore already disconnected
      }
      try {
        filter.disconnect();
      } catch {
        // Ignore
      }
      try {
        envelope.disconnect();
      } catch {
        // Ignore
      }
      return 3;
    };

    return {
      nodeCount: 3,
      start: (when: number) => {
        source.start(when);
      },
      scheduleRelease: (when: number, releaseSeconds: number) => {
        if (disposed) return;
        const rel = Math.max(0.008, releaseSeconds);
        const stopAt = when + rel + 0.01;
        try {
          envelope.gain.cancelScheduledValues(when);
          envelope.gain.setTargetAtTime(0.0001, when, Math.max(0.004, rel / 3.5));
          source.stop(stopAt);
        } catch {
          // Source may already have ended
        }
      },
      stopImmediateAndDisconnect: () => {
        try {
          source.stop();
        } catch {
          // Ignore if already stopped or not started
        }
        return disconnectAll();
      },
    };
  }

  disposeBus(): number {
    let count = 0;
    for (const node of [this.channelVolumeGain, this.expressionGain, this.masterGain]) {
      if (node) {
        try {
          node.disconnect();
        } catch {
          // Ignore
        }
        count += 1;
      }
    }
    this.channelVolumeGain = null;
    this.expressionGain = null;
    this.masterGain = null;
    return count;
  }
}

interface ActiveSampleVoice {
  readonly voiceKey: string;
  readonly owner: VoiceOwner;
  readonly noteId: string;
  readonly midiPitch: number;
  readonly zoneId: string;
  readonly cacheKey: string;
  readonly startedAt: number;
  readonly releaseSeconds: number;
  readonly handle: VoiceHandle;
  sustained: boolean;
  released: boolean;
  disposed: boolean;
}

export interface PianoVoiceManagerOptions {
  /** Maximum simultaneous score playback voices (default 64). */
  readonly maxPolyphony?: number;
  /** Dedicated maximum simultaneous live audition voices, strictly isolated from playback (default 16). */
  readonly maxAuditionPolyphony?: number;
  readonly masterGain?: number;
  readonly defaultAttackSeconds?: number;
  readonly defaultReleaseSeconds?: number;
}

export interface PianoVoiceManagerDiagnostics {
  readonly activeVoiceCount: number;
  readonly playbackVoiceCount: number;
  readonly auditionVoiceCount: number;
  readonly releasingVoiceCount: number;
  readonly sustainedVoiceCount: number;
  readonly pedalDown: boolean;
  readonly maxPolyphony: number;
  readonly maxAuditionPolyphony: number;
  readonly totalNotesTriggered: number;
  readonly totalVoicesStolen: number;
  readonly totalNodesCreated: number;
  readonly totalNodesDisposed: number;
  readonly disposed: boolean;
}

export class PianoVoiceManager<TBuffer extends DecodedSampleLike = AudioBuffer> {
  private readonly maxPolyphony: number;
  private readonly maxAuditionPolyphony: number;
  private readonly initialMasterGain: number;
  private readonly defaultAttackSeconds: number;
  private readonly defaultReleaseSeconds: number;

  private readonly pedal = new SustainPedalController();
  private readonly voices = new Map<string, ActiveSampleVoice>();
  private readonly releasingVoices = new Set<ActiveSampleVoice>();

  private initialized = false;
  private disposed = false;
  private totalNotesTriggered = 0;
  private totalVoicesStolen = 0;
  private totalNodesCreated = 0;
  private totalNodesDisposed = 0;

  constructor(
    private readonly graph: SampleAudioGraphPort<TBuffer>,
    private readonly cache: PianoSampleCache<TBuffer>,
    options?: PianoVoiceManagerOptions,
  ) {
    this.maxPolyphony = Math.max(4, Math.min(256, Math.floor(options?.maxPolyphony ?? 64)));
    this.maxAuditionPolyphony = Math.max(
      1,
      Math.min(64, Math.floor(options?.maxAuditionPolyphony ?? DEFAULT_MAX_AUDITION_POLYPHONY)),
    );
    this.initialMasterGain = Math.max(0.05, Math.min(1.0, options?.masterGain ?? 0.72));
    this.defaultAttackSeconds = Math.max(0.001, options?.defaultAttackSeconds ?? 0.003);
    this.defaultReleaseSeconds = Math.max(0.015, options?.defaultReleaseSeconds ?? 0.14);
  }

  initialize(): void {
    if (this.disposed || this.initialized) return;
    this.totalNodesCreated += this.graph.initializeBus(this.initialMasterGain);
    this.initialized = true;
  }

  triggerSampleNoteOn(
    cmd: ScheduledNoteOnCommand,
    resolved: ResolvedSampleZone,
    buffer: TBuffer,
    cacheKey: string,
  ): void {
    if (this.disposed) return;
    if (!this.initialized) {
      this.initialize();
    }

    const when = Math.max(this.graph.currentTime, cmd.audioTime);
    const owner = resolveVoiceOwner(cmd.owner);
    const voiceKey = toVoiceKey(cmd.noteId, owner);

    // If an active voice with identical voiceKey in the same owner namespace already exists, release cleanly first
    const existing = this.voices.get(voiceKey);
    if (existing) {
      if (owner === 'playback') this.pedal.remove(voiceKey);
      this.releaseVoice(existing, when, 0.015);
    }

    // Enforce partitioned bounded polyphony: audition and playback can NEVER steal each other's voices!
    const ownerLimit = owner === 'audition' ? this.maxAuditionPolyphony : this.maxPolyphony;
    if (this.countVoicesByOwner(owner) >= ownerLimit) {
      this.stealVoice(owner, when);
    }

    // Compute velocity gain:
    // - Multi-layer packs: apply gentle intra-layer gain scaling (layer timbre already varies).
    // - Single-layer packs: apply wider dynamic amplitude + lowpass hammer-brightness scaling.
    const velNorm = Math.max(0.05, Math.min(1.0, cmd.resolvedVelocity / 127.0));
    const gainDbMult =
      resolved.zone.gainDb !== undefined ? Math.pow(10, resolved.zone.gainDb / 20) : 1.0;

    let peakGain: number;
    let brightnessHz: number;
    if (resolved.hasMultiVelocityLayers) {
      const layerSpan = Math.max(1, resolved.velocityLayer.maxVelocity - resolved.velocityLayer.minVelocity);
      const intraLayer = (cmd.resolvedVelocity - resolved.velocityLayer.minVelocity) / layerSpan;
      peakGain = Math.min(0.65, (0.28 + 0.18 * velNorm + 0.08 * intraLayer) * gainDbMult);
      brightnessHz = Math.min(18_000, 6_000 + velNorm * 12_000);
    } else {
      peakGain = Math.min(0.65, 0.42 * Math.pow(velNorm, 1.45) * gainDbMult);
      brightnessHz = Math.min(16_000, 1_400 + Math.pow(velNorm, 1.3) * 14_600);
    }

    const attackSeconds = resolved.zone.attackSeconds ?? this.defaultAttackSeconds;
    const releaseSeconds = resolved.zone.releaseSeconds ?? this.defaultReleaseSeconds;

    // Pin cached buffer while voice is active/releasing
    this.cache.pin(cacheKey);

    let voiceRef: ActiveSampleVoice | null = null;
    const handle = this.graph.createSampleVoice({
      buffer,
      when,
      playbackRate: resolved.playbackRate,
      peakGain,
      attackSeconds,
      brightnessHz,
      loopPoints: resolved.zone.loopPoints ?? null,
      onEnded: () => {
        if (voiceRef) {
          this.cleanupVoice(voiceRef);
        }
      },
    });
    this.totalNodesCreated += handle.nodeCount;

    const voice: ActiveSampleVoice = {
      voiceKey,
      owner,
      noteId: cmd.noteId,
      midiPitch: cmd.midiPitch,
      zoneId: resolved.zone.zoneId,
      cacheKey,
      startedAt: when,
      releaseSeconds,
      handle,
      sustained: false,
      released: false,
      disposed: false,
    };
    voiceRef = voice;

    this.voices.set(voiceKey, voice);
    if (owner === 'playback') {
      this.pedal.noteOn(voiceKey);
    }
    this.totalNotesTriggered += 1;

    handle.start(when);
  }

  noteOff(cmd: ScheduledNoteOffCommand): void {
    if (this.disposed) return;
    const when = Math.max(this.graph.currentTime, cmd.audioTime);
    const owner = resolveVoiceOwner(cmd.owner);
    const voiceKey = toVoiceKey(cmd.noteId, owner);

    // Audition voices bypass score CC64 sustain pedal so live preview keys always release cleanly
    if (owner === 'audition') {
      const voice = this.voices.get(voiceKey);
      if (voice) {
        this.releaseVoice(voice, when, voice.releaseSeconds);
      }
      return;
    }

    const toRelease = this.pedal.noteOff(voiceKey);

    if (toRelease.length === 0) {
      // Note transitioned to sustained state under CC64
      const v = this.voices.get(voiceKey);
      if (v) v.sustained = true;
      return;
    }

    for (const key of toRelease) {
      const voice = this.voices.get(key);
      if (voice) {
        this.releaseVoice(voice, when, voice.releaseSeconds);
      }
    }
  }

  controlChange(cmd: ScheduledControlCommand): void {
    if (this.disposed) return;
    const when = Math.max(this.graph.currentTime, cmd.audioTime);

    if (cmd.controlType === 'sustain_pedal') {
      const toRelease = this.pedal.setPedalValue(cmd.value);
      for (const id of toRelease) {
        const voice = this.voices.get(id);
        if (voice) {
          this.releaseVoice(voice, when, Math.max(0.06, voice.releaseSeconds));
        }
      }
      return;
    }

    if (cmd.controlType === 'volume') {
      this.graph.setChannelVolume(cmd.value / 127.0, when);
      return;
    }

    if (cmd.controlType === 'expression') {
      this.graph.setExpression(cmd.value / 127.0, when);
    }
  }

  allNotesOff(audioTime?: number, options?: AllNotesOffOptions): void {
    if (this.disposed) return;
    const when = Math.max(this.graph.currentTime, audioTime ?? this.graph.currentTime);
    const targetOwner = options?.owner;
    if (!targetOwner || targetOwner === 'playback') {
      this.pedal.releaseAll();
    }
    for (const voice of [...this.voices.values()]) {
      if (targetOwner && voice.owner !== targetOwner) continue;
      this.releaseVoice(voice, when, 0.025);
    }
  }

  /**
   * Idempotently resets MIDI controller state (CC64 OFF releasing sustained playback voices,
   * CC7 volume -> 1.0, CC11 expression -> 1.0) without killing held keys or audition voices.
   */
  resetControllers(audioTime?: number): void {
    if (this.disposed) return;
    const when = Math.max(this.graph.currentTime, audioTime ?? this.graph.currentTime);
    const toRelease = this.pedal.setPedalValue(0);
    for (const key of toRelease) {
      const voice = this.voices.get(key);
      if (voice) {
        this.releaseVoice(voice, when, 0.025);
      }
    }
    this.graph.setChannelVolume(1.0, when);
    this.graph.setExpression(1.0, when);
  }

  getDiagnostics(): PianoVoiceManagerDiagnostics {
    const playbackVoiceCount = this.countVoicesByOwner('playback');
    const auditionVoiceCount = this.voices.size - playbackVoiceCount;
    return {
      activeVoiceCount: this.voices.size,
      playbackVoiceCount,
      auditionVoiceCount,
      releasingVoiceCount: this.releasingVoices.size,
      sustainedVoiceCount: this.pedal.sustainedCount,
      pedalDown: this.pedal.isPedalDown,
      maxPolyphony: this.maxPolyphony,
      maxAuditionPolyphony: this.maxAuditionPolyphony,
      totalNotesTriggered: this.totalNotesTriggered,
      totalVoicesStolen: this.totalVoicesStolen,
      totalNodesCreated: this.totalNodesCreated,
      totalNodesDisposed: this.totalNodesDisposed,
      disposed: this.disposed,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pedal.releaseAll();

    const remaining = new Set<ActiveSampleVoice>([
      ...this.voices.values(),
      ...this.releasingVoices,
    ]);
    for (const voice of remaining) {
      this.cleanupVoice(voice);
    }
    this.voices.clear();
    this.releasingVoices.clear();

    if (this.initialized) {
      this.totalNodesDisposed += this.graph.disposeBus();
      this.initialized = false;
    }
  }

  private countVoicesByOwner(owner: VoiceOwner): number {
    let count = 0;
    for (const v of this.voices.values()) {
      if (v.owner === owner) count += 1;
    }
    return count;
  }

  private stealVoice(owner: VoiceOwner, when: number): void {
    // Strictly steals within `owner`'s dedicated pool: (1) oldest sustained, (2) oldest active
    let victim: ActiveSampleVoice | null = null;
    for (const v of this.voices.values()) {
      if (v.owner !== owner) continue;
      if (!victim) {
        victim = v;
        continue;
      }
      if (v.sustained && !victim.sustained) {
        victim = v;
      } else if (v.sustained === victim.sustained && v.startedAt < victim.startedAt) {
        victim = v;
      }
    }
    if (victim) {
      if (owner === 'playback') {
        this.pedal.remove(victim.voiceKey);
      }
      this.totalVoicesStolen += 1;
      this.releaseVoice(victim, when, 0.012);
    }
  }

  private releaseVoice(voice: ActiveSampleVoice, when: number, releaseSec: number): void {
    if (voice.disposed || voice.released) return;
    voice.released = true;
    if (this.voices.get(voice.voiceKey) === voice) {
      this.voices.delete(voice.voiceKey);
    }
    this.releasingVoices.add(voice);
    voice.handle.scheduleRelease(when, releaseSec);
  }

  private cleanupVoice(voice: ActiveSampleVoice): void {
    if (voice.disposed) return;
    voice.disposed = true;
    if (this.voices.get(voice.voiceKey) === voice) {
      this.voices.delete(voice.voiceKey);
    }
    this.releasingVoices.delete(voice);
    this.cache.unpin(voice.cacheKey);
    this.totalNodesDisposed += voice.handle.stopImmediateAndDisconnect();
  }
}
