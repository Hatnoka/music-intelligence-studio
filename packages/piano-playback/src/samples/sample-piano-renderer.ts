/**
 * Sample-Based Acoustic Piano Renderer (`SamplePianoRenderer`) with Explicit Health Diagnostics
 * and Controlled Fallback to `WebAudioPianoSynthesizer`.
 *
 * Implements the existing Phase 05.5 `PianoAudioRenderer` interface directly so `LookAheadScheduler`
 * and `PianoPlaybackEngine` require ZERO rewrites.
 *
 * Explicit Fallback vs Hard Error Policy (Section 8):
 * - **Hard Error (Never Masked by Fallback):** Invalid manifest schema, unverified/non-commercial
 *   license, untrusted URL origin/protocol, embedded credentials, or unsafe asset keys throw
 *   `SampleManifestValidationError` at construction time.
 * - **Controlled Runtime Degradation / Fallback:** Network outage, HTTP 404/5xx, timeout, checksum
 *   mismatch on downloaded bytes, decode failure, or cold cache miss during live `noteOn`:
 *   - NEVER blocks main thread or crashes `LookAheadScheduler`.
 *   - Triggers non-blocking lazy background loading on cache miss.
 *   - Routes missed/failed notes to the fallback renderer (`WebAudioPianoSynthesizer`) when
 *     `fallbackMode: 'fallback_on_error'` (default), and transitions health to `'degraded'` or
 *     `'fallback_active'` (once consecutive failures reach `fallbackFailureThreshold`).
 *   - ALWAYS emits structured `healthChange` events & exposes full `PianoRendererDiagnostics`
 *     (never silently switches renderers without notifying UI / diagnostics!).
 */

import type { MusicIrScoreDocument } from '@mis/music-ir';
import {
  redactSensitiveUrlText,
  toVoiceKey,
  type AllNotesOffOptions,
  type PianoAudioRenderer,
  type RendererDiagnostics,
  type ScheduledControlCommand,
  type ScheduledNoteOffCommand,
  type ScheduledNoteOnCommand,
} from '../audio/piano-audio-renderer.js';
import {
  buildSampleCacheKey,
  PianoSampleCache,
  type DecodedSampleLike,
  type PianoSampleCacheDiagnostics,
  type PianoSampleCacheOptions,
} from './sample-cache.js';
import {
  PianoSampleLoader,
  SampleLoadError,
  type PianoSampleLoaderDiagnostics,
  type PianoSampleLoaderOptions,
  type SampleLoadProgress,
} from './sample-loader.js';
import {
  assertValidPianoSampleManifest,
  resolveSampleZoneForNote,
  type PianoSampleManifest,
  type SampleUrlSecurityPolicy,
} from './sample-manifest.js';
import {
  PianoVoiceManager,
  type PianoVoiceManagerOptions,
  type SampleAudioGraphPort,
} from './piano-voice-manager.js';

export type SampleRendererHealthStatus =
  | 'initializing'
  | 'loading'
  | 'ready'
  | 'degraded'
  | 'fallback_active'
  | 'failed'
  | 'disposed';

export type SampleFallbackMode = 'fallback_on_error' | 'strict';

export type SampleFailureCategory =
  | 'none'
  | 'sample_load_failure'
  | 'checksum_mismatch'
  | 'codec_unsupported'
  | 'timeout'
  | 'zone_unmapped'
  | 'cache_miss';

export interface RendererHealthChangeEvent {
  readonly previousStatus: SampleRendererHealthStatus;
  readonly status: SampleRendererHealthStatus;
  readonly fallbackActive: boolean;
  readonly reasonCode: string | null;
  readonly message: string;
}

export interface PianoRendererSampleDiagnostics {
  readonly healthStatus: SampleRendererHealthStatus;
  /** Identifies which sound engine is currently serving new notes. */
  readonly activeRendererKind: 'acoustic_sample' | 'synthetic_fallback' | 'none';
  /** Normalized failure classification separating load errors, checksum mismatches, and unsupported codecs. */
  readonly failureCategory: SampleFailureCategory;
  readonly codecSupported: boolean;
  readonly manifestId: string;
  readonly instrumentName: string;
  readonly sampleVersion: string;
  readonly accessScope: PianoSampleManifest['accessScope'];
  readonly licenseSpdxId: string;
  readonly hasMultiVelocityLayers: boolean;
  readonly velocityLayerCount: number;
  readonly fallbackMode: SampleFallbackMode;
  readonly fallbackActive: boolean;
  readonly fallbackRendererName: string | null;
  readonly degradedReasonCode: string | null;
  readonly degradedMessage: string | null;
  readonly sampleNotesPlayed: number;
  readonly fallbackNotesPlayed: number;
  readonly strictDroppedNotes: number;
  readonly cacheMissLazyLoadsTriggered: number;
  readonly consecutiveLoadFailures: number;
  readonly cache: PianoSampleCacheDiagnostics;
  readonly loader: PianoSampleLoaderDiagnostics;
}

export interface PianoRendererDiagnostics extends RendererDiagnostics {
  readonly sampleDiagnostics: PianoRendererSampleDiagnostics;
}

export interface SamplePianoRendererOptions<TBuffer extends DecodedSampleLike = AudioBuffer> {
  readonly manifest: PianoSampleManifest;
  readonly urlPolicy: SampleUrlSecurityPolicy;
  readonly graph: SampleAudioGraphPort<TBuffer>;
  readonly loaderOptions: Omit<PianoSampleLoaderOptions<TBuffer>, 'urlPolicy'>;
  readonly cache?: PianoSampleCache<TBuffer>;
  readonly cacheOptions?: PianoSampleCacheOptions;
  readonly voiceOptions?: PianoVoiceManagerOptions;
  /** Built-in fallback renderer (typically `WebAudioPianoSynthesizer`). */
  readonly fallbackRenderer?: PianoAudioRenderer | null;
  /** 'fallback_on_error' (default) gracefully degrades with events; 'strict' never invokes fallback. */
  readonly fallbackMode?: SampleFallbackMode;
  /** Consecutive sample load failures before latching `fallback_active` (default 3). */
  readonly fallbackFailureThreshold?: number;
  /**
   * Set to `false` when `selectCompatibleSampleManifest().supported` is `false` so the renderer
   * immediately enters explicit `CODEC_UNSUPPORTED` fallback/failure without issuing doomed fetches.
   */
  readonly codecSupported?: boolean;
  readonly onHealthChange?: (event: RendererHealthChangeEvent) => void;
  readonly onProgress?: (progress: SampleLoadProgress) => void;
}

export class SamplePianoRenderer<TBuffer extends DecodedSampleLike = AudioBuffer>
  implements PianoAudioRenderer
{
  readonly name: string;

  readonly manifest: PianoSampleManifest;
  readonly cache: PianoSampleCache<TBuffer>;
  readonly loader: PianoSampleLoader<TBuffer>;

  private readonly voiceManager: PianoVoiceManager<TBuffer>;
  private readonly fallbackRenderer: PianoAudioRenderer | null;
  private readonly fallbackMode: SampleFallbackMode;
  private readonly fallbackFailureThreshold: number;
  private readonly codecSupported: boolean;
  private readonly healthListeners = new Set<(event: RendererHealthChangeEvent) => void>();

  // Track which backend actually owns each active namespaced voiceKey (`${owner}:${noteId}`) so noteOff routes accurately!
  private readonly noteRouteById = new Map<string, 'sample' | 'fallback'>();

  private healthStatus: SampleRendererHealthStatus = 'initializing';
  private fallbackActive = false;
  private fallbackInitialized = false;
  private degradedReasonCode: string | null = null;
  private degradedMessage: string | null = null;
  private consecutiveLoadFailures = 0;

  private sampleNotesPlayed = 0;
  private fallbackNotesPlayed = 0;
  private strictDroppedNotes = 0;
  private cacheMissLazyLoadsTriggered = 0;
  private disposed = false;

  constructor(options: SamplePianoRendererOptions<TBuffer>) {
    // Hard security & license validation gate — ALWAYS throws on invalid manifest/license/URL!
    this.manifest = assertValidPianoSampleManifest(options.manifest, options.urlPolicy);
    this.name = `sample-piano-renderer:${this.manifest.manifestId}@${this.manifest.sampleVersion}`;

    this.cache = options.cache ?? new PianoSampleCache<TBuffer>(options.cacheOptions);
    this.loader = new PianoSampleLoader<TBuffer>(this.manifest, this.cache, {
      ...options.loaderOptions,
      urlPolicy: options.urlPolicy,
      onProgress: options.onProgress,
    });
    this.voiceManager = new PianoVoiceManager<TBuffer>(options.graph, this.cache, {
      defaultAttackSeconds: this.manifest.defaults.attackSeconds,
      defaultReleaseSeconds: this.manifest.defaults.releaseSeconds,
      ...options.voiceOptions,
    });

    this.fallbackRenderer = options.fallbackRenderer ?? null;
    this.fallbackMode = options.fallbackMode ?? 'fallback_on_error';
    this.fallbackFailureThreshold = Math.max(1, Math.floor(options.fallbackFailureThreshold ?? 3));
    this.codecSupported = options.codecSupported ?? true;

    if (options.onHealthChange) {
      this.healthListeners.add(options.onHealthChange);
    }

    if (!this.codecSupported) {
      if (this.fallbackMode === 'fallback_on_error' && this.fallbackRenderer) {
        this.activateFallback(
          'CODEC_UNSUPPORTED',
          `Runtime does not support required audio codec (${this.manifest.defaults.format}); using synthetic fallback ${this.fallbackRenderer.name}.`,
        );
      } else {
        this.setHealth(
          'failed',
          'CODEC_UNSUPPORTED',
          `Runtime does not support required audio codec (${this.manifest.defaults.format}); fallback unavailable or strict mode enabled.`,
        );
      }
    }
  }

  onHealthChange(listener: (event: RendererHealthChangeEvent) => void): () => void {
    this.healthListeners.add(listener);
    return () => {
      this.healthListeners.delete(listener);
    };
  }

  onProgress(listener: (progress: SampleLoadProgress) => void): () => void {
    return this.loader.onProgress(listener);
  }

  getHealthStatus(): SampleRendererHealthStatus {
    return this.healthStatus;
  }

  async initialize(): Promise<void> {
    if (this.disposed) return;
    this.voiceManager.initialize();
    if (this.healthStatus === 'initializing') {
      this.setHealth('ready', null, 'Sample renderer initialized (lazy sample loading enabled).');
    }
  }

  /**
   * Lazy-preloads ONLY the piano sample zones used by a Canonical Music IR v1.0.0 score.
   */
  async preloadForScore(
    score: MusicIrScoreDocument,
    options?: {
      windowTicks?: number;
      defaultVelocity?: number;
      maxZones?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ loadedZoneIds: string[]; failedZoneIds: string[] }> {
    if (this.disposed || !this.codecSupported) return { loadedZoneIds: [], failedZoneIds: [] };
    this.voiceManager.initialize();
    this.setHealth('loading', null, 'Preloading required piano sample zones for score.');

    const beforeDiag = this.loader.getDiagnostics();
    const res = await this.loader.preloadForScore(score, options);
    this.evaluatePreloadOutcome(res.loadedZoneIds.length, res.failedZoneIds.length, beforeDiag);
    return res;
  }

  /**
   * Lazy-preloads ONLY the sample zones covering `[minMidiPitch, maxMidiPitch]`.
   */
  async preloadMidiRange(
    minMidiPitch: number,
    maxMidiPitch: number,
    options?: { velocityHint?: number; signal?: AbortSignal },
  ): Promise<{ loadedZoneIds: string[]; failedZoneIds: string[] }> {
    if (this.disposed || !this.codecSupported) return { loadedZoneIds: [], failedZoneIds: [] };
    this.voiceManager.initialize();
    this.setHealth('loading', null, `Preloading piano sample zones for MIDI ${minMidiPitch}..${maxMidiPitch}.`);

    const beforeDiag = this.loader.getDiagnostics();
    const res = await this.loader.preloadMidiRange(minMidiPitch, maxMidiPitch, options);
    this.evaluatePreloadOutcome(res.loadedZoneIds.length, res.failedZoneIds.length, beforeDiag);
    return res;
  }

  /**
   * Explicitly resets latched fallback state so sample loading can be retried after network recovery.
   * No-op when `codecSupported === false` (unsupported codecs cannot recover via retry).
   */
  resetFallbackState(): void {
    if (this.disposed || !this.codecSupported) return;
    this.fallbackActive = false;
    this.consecutiveLoadFailures = 0;
    this.setHealth('ready', null, 'Fallback state cleared; resuming acoustic sample playback.');
  }

  noteOn(cmd: ScheduledNoteOnCommand): void {
    if (this.disposed) return;

    if (!this.codecSupported) {
      this.handleDegradedNoteOn(
        cmd,
        'CODEC_UNSUPPORTED',
        `Audio codec (${this.manifest.defaults.format}) is unsupported in this runtime.`,
      );
      return;
    }

    // If full fallback is latched, route immediately to fallback synthesizer without main-thread stall
    if (this.fallbackActive) {
      this.dispatchFallbackNoteOn(cmd, this.degradedReasonCode ?? 'FALLBACK_ACTIVE', this.degradedMessage ?? 'Fallback synthesizer active.');
      return;
    }

    const resolved = resolveSampleZoneForNote(this.manifest, cmd.midiPitch, cmd.resolvedVelocity);
    if (!resolved) {
      this.handleDegradedNoteOn(
        cmd,
        'SAMPLE_ZONE_NOT_MAPPED',
        `No sample zone mapped for MIDI pitch ${cmd.midiPitch}.`,
      );
      return;
    }

    const cacheKey = buildSampleCacheKey(
      this.manifest.manifestId,
      this.manifest.sampleVersion,
      resolved.zone.assetKey,
    );

    const cached = this.cache.get(cacheKey);
    if (cached) {
      const voiceKey = toVoiceKey(cmd.noteId, cmd.owner);
      this.releasePreviousCrossRoute(voiceKey, cmd, 'sample');
      this.consecutiveLoadFailures = 0;
      this.noteRouteById.set(voiceKey, 'sample');
      this.sampleNotesPlayed += 1;
      this.voiceManager.triggerSampleNoteOn(cmd, resolved, cached.buffer, cacheKey);
      return;
    }

    // Cache miss during live playback: NEVER block main thread!
    // Trigger background lazy fetch and immediately degrade THIS note cleanly.
    this.cacheMissLazyLoadsTriggered += 1;
    this.triggerBackgroundZoneLoad(resolved.zone.zoneId, () => this.loader.loadZone(resolved.zone));
    this.handleDegradedNoteOn(
      cmd,
      'SAMPLE_NOT_YET_LOADED',
      `Sample zone '${resolved.zone.zoneId}' not yet cached; triggered background lazy load.`,
    );
  }

  noteOff(cmd: ScheduledNoteOffCommand): void {
    if (this.disposed) return;
    const voiceKey = toVoiceKey(cmd.noteId, cmd.owner);
    const route = this.noteRouteById.get(voiceKey);
    this.noteRouteById.delete(voiceKey);

    if (route === 'fallback') {
      this.fallbackRenderer?.noteOff(cmd);
      return;
    }
    if (route === 'sample') {
      this.voiceManager.noteOff(cmd);
      return;
    }
    // Defensive forward if noteOff arrives without known route
    this.voiceManager.noteOff(cmd);
    if (this.fallbackInitialized) {
      this.fallbackRenderer?.noteOff(cmd);
    }
  }

  controlChange(cmd: ScheduledControlCommand): void {
    if (this.disposed) return;
    this.voiceManager.controlChange(cmd);
    if (this.fallbackInitialized) {
      this.fallbackRenderer?.controlChange(cmd);
    }
  }

  allNotesOff(audioTime?: number, options?: AllNotesOffOptions): void {
    if (this.disposed) return;
    const targetOwner = options?.owner;
    if (!targetOwner) {
      this.noteRouteById.clear();
    } else {
      const prefix = `${targetOwner}:`;
      for (const key of [...this.noteRouteById.keys()]) {
        if (key.startsWith(prefix)) {
          this.noteRouteById.delete(key);
        }
      }
    }
    this.voiceManager.allNotesOff(audioTime, options);
    if (this.fallbackInitialized) {
      this.fallbackRenderer?.allNotesOff(audioTime, options);
    }
  }

  /**
   * Idempotently resets MIDI controller state (CC64 OFF, CC7 -> 1.0, CC11 -> 1.0) on both the
   * sample voice manager and any initialized fallback renderer.
   */
  resetControllers(audioTime?: number): void {
    if (this.disposed) return;
    this.voiceManager.resetControllers(audioTime);
    if (this.fallbackInitialized && this.fallbackRenderer) {
      if (this.fallbackRenderer.resetControllers) {
        this.fallbackRenderer.resetControllers(audioTime);
      } else {
        this.fallbackRenderer.controlChange({
          audioTime: audioTime ?? 0,
          tick: 0,
          trackId: '__reset__',
          controlType: 'sustain_pedal',
          controllerNumber: 64,
          value: 0,
          channel: 0,
        });
      }
    }
  }

  getDiagnostics(): PianoRendererDiagnostics {
    const vm = this.voiceManager.getDiagnostics();
    const fb = this.fallbackInitialized && this.fallbackRenderer ? this.fallbackRenderer.getDiagnostics() : null;
    const activeRendererKind: PianoRendererSampleDiagnostics['activeRendererKind'] = this.disposed
      ? 'none'
      : this.fallbackActive
        ? this.fallbackRenderer
          ? 'synthetic_fallback'
          : 'none'
        : this.healthStatus === 'failed' && !this.fallbackRenderer
          ? 'none'
          : this.codecSupported
            ? 'acoustic_sample'
            : 'none';

    return {
      rendererName: this.name,
      rendererKind: this.fallbackActive ? 'synthetic_fallback' : 'acoustic_sample',
      activeVoiceCount: vm.activeVoiceCount + (fb?.activeVoiceCount ?? 0),
      playbackVoiceCount: vm.playbackVoiceCount + (fb?.playbackVoiceCount ?? 0),
      auditionVoiceCount: vm.auditionVoiceCount + (fb?.auditionVoiceCount ?? 0),
      sustainedVoiceCount: vm.sustainedVoiceCount + (fb?.sustainedVoiceCount ?? 0),
      pedalDown: vm.pedalDown || (fb?.pedalDown ?? false),
      totalNotesTriggered: vm.totalNotesTriggered + (fb?.totalNotesTriggered ?? 0),
      totalVoicesStolen: vm.totalVoicesStolen + (fb?.totalVoicesStolen ?? 0),
      totalNodesCreated: vm.totalNodesCreated + (fb?.totalNodesCreated ?? 0),
      totalNodesDisposed: vm.totalNodesDisposed + (fb?.totalNodesDisposed ?? 0),
      disposed: this.disposed,
      sampleDiagnostics: {
        healthStatus: this.healthStatus,
        activeRendererKind,
        failureCategory: classifyFailureCategory(this.degradedReasonCode),
        codecSupported: this.codecSupported,
        manifestId: this.manifest.manifestId,
        instrumentName: this.manifest.instrumentName,
        sampleVersion: this.manifest.sampleVersion,
        accessScope: this.manifest.accessScope,
        licenseSpdxId: this.manifest.license.spdxId,
        hasMultiVelocityLayers: this.manifest.velocityLayers.length > 1,
        velocityLayerCount: this.manifest.velocityLayers.length,
        fallbackMode: this.fallbackMode,
        fallbackActive: this.fallbackActive,
        fallbackRendererName: this.fallbackRenderer?.name ?? null,
        degradedReasonCode: this.degradedReasonCode,
        degradedMessage: this.degradedMessage,
        sampleNotesPlayed: this.sampleNotesPlayed,
        fallbackNotesPlayed: this.fallbackNotesPlayed,
        strictDroppedNotes: this.strictDroppedNotes,
        cacheMissLazyLoadsTriggered: this.cacheMissLazyLoadsTriggered,
        consecutiveLoadFailures: this.consecutiveLoadFailures,
        cache: this.cache.getDiagnostics(),
        loader: this.loader.getDiagnostics(),
      },
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.noteRouteById.clear();
    this.loader.dispose();
    this.voiceManager.dispose();
    if (this.fallbackInitialized && this.fallbackRenderer) {
      await this.fallbackRenderer.dispose();
    }
    this.setHealth('disposed', null, 'Sample piano renderer disposed cleanly.');
    this.healthListeners.clear();
  }

  private evaluatePreloadOutcome(
    loadedCount: number,
    failedCount: number,
    beforeDiag: PianoSampleLoaderDiagnostics,
  ): void {
    if (this.disposed) return;
    if (failedCount === 0) {
      this.consecutiveLoadFailures = 0;
      this.fallbackActive = false;
      this.setHealth('ready', null, `Preloaded ${loadedCount} piano sample zone(s) successfully.`);
      return;
    }

    const afterDiag = this.loader.getDiagnostics();
    const specificCode =
      afterDiag.totalChecksumFailures > beforeDiag.totalChecksumFailures
        ? 'INVALID_CHECKSUM'
        : afterDiag.totalDecodeFailures > beforeDiag.totalDecodeFailures
          ? 'SAMPLE_DECODE_FAILED'
          : afterDiag.totalTimeouts > beforeDiag.totalTimeouts
            ? 'SAMPLE_TIMEOUT'
            : loadedCount === 0
              ? 'SAMPLE_PRELOAD_FAILED'
              : 'PARTIAL_SAMPLE_LOAD_FAILURE';

    this.consecutiveLoadFailures += failedCount;
    if (loadedCount === 0 && this.fallbackMode === 'fallback_on_error' && this.fallbackRenderer) {
      this.activateFallback(
        specificCode,
        `All ${failedCount} requested piano sample zone(s) failed to load (${specificCode}); falling back to ${this.fallbackRenderer.name}.`,
      );
    } else if (loadedCount === 0 && this.fallbackMode === 'strict') {
      this.setHealth(
        'failed',
        specificCode,
        `All ${failedCount} requested piano sample zone(s) failed to load (${specificCode}, strict mode, no fallback).`,
      );
    } else {
      this.setHealth(
        'degraded',
        specificCode,
        `Loaded ${loadedCount} zone(s), failed ${failedCount} zone(s) (${specificCode}); missing notes will degrade explicitly.`,
      );
    }
  }

  private triggerBackgroundZoneLoad(_zoneId: string, loadFn: () => Promise<TBuffer>): void {
    void loadFn()
      .then(() => {
        if (this.disposed) return;
        this.consecutiveLoadFailures = 0;
        if (this.healthStatus === 'degraded' && !this.fallbackActive) {
          this.setHealth('ready', null, 'Background sample load recovered.');
        }
      })
      .catch((err: unknown) => {
        if (this.disposed) return;
        const code = err instanceof SampleLoadError ? err.code : 'SAMPLE_LOAD_FAILED';
        if (code === 'SAMPLE_CANCELLED') return;

        this.consecutiveLoadFailures += 1;
        const msg = redactSensitiveUrlText(err instanceof Error ? err.message : String(err));

        if (
          this.fallbackMode === 'fallback_on_error' &&
          this.fallbackRenderer &&
          this.consecutiveLoadFailures >= this.fallbackFailureThreshold
        ) {
          this.activateFallback(
            code,
            `Reached ${this.consecutiveLoadFailures} consecutive sample load failures (${msg}); switched to fallback ${this.fallbackRenderer.name}.`,
          );
        } else if (this.fallbackMode === 'strict') {
          this.setHealth('failed', code, `Sample load failed in strict mode: ${msg}`);
        } else {
          this.setHealth('degraded', code, `Background sample load failed: ${msg}`);
        }
      });
  }

  private handleDegradedNoteOn(
    cmd: ScheduledNoteOnCommand,
    reasonCode: string,
    message: string,
  ): void {
    if (this.fallbackMode === 'fallback_on_error' && this.fallbackRenderer) {
      if (!this.fallbackActive && this.healthStatus !== 'degraded') {
        this.setHealth('degraded', reasonCode, message);
      }
      this.dispatchFallbackNoteOn(cmd, reasonCode, message);
      return;
    }

    this.strictDroppedNotes += 1;
    this.setHealth('failed', reasonCode, `${message} (strict mode: fallback disabled).`);
  }

  private releasePreviousCrossRoute(
    voiceKey: string,
    cmd: ScheduledNoteOnCommand,
    nextRoute: 'sample' | 'fallback',
  ): void {
    const prevRoute = this.noteRouteById.get(voiceKey);
    if (!prevRoute || prevRoute === nextRoute) return;
    this.noteRouteById.delete(voiceKey);
    const offCmd: ScheduledNoteOffCommand = {
      audioTime: cmd.audioTime,
      tick: cmd.tick,
      trackId: cmd.trackId,
      noteId: cmd.noteId,
      midiPitch: cmd.midiPitch,
      releaseVelocity: null,
      channel: cmd.channel,
      owner: cmd.owner,
    };
    if (prevRoute === 'sample') {
      this.voiceManager.noteOff(offCmd);
    } else {
      this.fallbackRenderer?.noteOff(offCmd);
    }
  }

  private ensureFallbackInitialized(audioTime: number): void {
    if (!this.fallbackRenderer || this.fallbackInitialized) return;
    this.fallbackInitialized = true;
    void this.fallbackRenderer.initialize();
    // Mirror active playback sustain pedal state so a mid-pedal fallback note sustains & releases in lockstep
    if (this.voiceManager.getDiagnostics().pedalDown) {
      this.fallbackRenderer.controlChange({
        audioTime,
        tick: 0,
        trackId: '__sync__',
        controlType: 'sustain_pedal',
        controllerNumber: 64,
        value: 127,
        channel: 0,
      });
    }
  }

  private dispatchFallbackNoteOn(
    cmd: ScheduledNoteOnCommand,
    _reasonCode: string,
    _message: string,
  ): void {
    if (!this.fallbackRenderer) {
      this.strictDroppedNotes += 1;
      return;
    }
    this.ensureFallbackInitialized(cmd.audioTime);
    const voiceKey = toVoiceKey(cmd.noteId, cmd.owner);
    this.releasePreviousCrossRoute(voiceKey, cmd, 'fallback');
    this.noteRouteById.set(voiceKey, 'fallback');
    this.fallbackNotesPlayed += 1;
    this.fallbackRenderer.noteOn(cmd);
  }

  private activateFallback(reasonCode: string, message: string): void {
    this.fallbackActive = true;
    this.ensureFallbackInitialized(0);
    this.setHealth('fallback_active', reasonCode, message);
  }

  private setHealth(
    nextStatus: SampleRendererHealthStatus,
    reasonCode: string | null,
    message: string,
  ): void {
    const prev = this.healthStatus;
    const reasonChanged = reasonCode !== this.degradedReasonCode;
    this.healthStatus = nextStatus;
    this.degradedReasonCode = reasonCode;
    this.degradedMessage = message;

    if (prev !== nextStatus || reasonChanged) {
      const event: RendererHealthChangeEvent = {
        previousStatus: prev,
        status: nextStatus,
        fallbackActive: this.fallbackActive,
        reasonCode,
        message,
      };
      for (const listener of [...this.healthListeners]) {
        listener(event);
      }
    }
  }
}

function classifyFailureCategory(reasonCode: string | null): SampleFailureCategory {
  if (!reasonCode) return 'none';
  if (reasonCode === 'INVALID_CHECKSUM') return 'checksum_mismatch';
  if (reasonCode === 'CODEC_UNSUPPORTED' || reasonCode === 'SAMPLE_DECODE_FAILED') {
    return 'codec_unsupported';
  }
  if (reasonCode === 'SAMPLE_TIMEOUT') return 'timeout';
  if (reasonCode === 'SAMPLE_ZONE_NOT_MAPPED') return 'zone_unmapped';
  if (reasonCode === 'SAMPLE_NOT_YET_LOADED') return 'cache_miss';
  return 'sample_load_failure';
}
