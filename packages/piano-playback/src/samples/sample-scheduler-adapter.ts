/**
 * Piano Sample Scheduler Adapter (`PianoSampleSchedulerAdapter`), Persistent Cache API Adapter,
 * and Browser Factory (`createSampleBackedPlaybackEngine`).
 *
 * Bridges `SamplePianoRenderer` cleanly with `PianoPlaybackEngine` WITHOUT modifying
 * `LookAheadScheduler` or Canonical Music IR v1.0.0:
 * - Validates and loads Music IR via `PianoPlaybackEngine.load(score)`.
 * - Lazy-preloads ONLY the piano zones needed by the score (or opening tick window).
 * - Surfaces loading progress and degraded/fallback health status for UI consumption.
 * - Provides an optional Web Cache API persistent storage adapter (never uses localStorage/sessionStorage).
 */

import type { MusicIrScoreDocument } from '@mis/music-ir';
import { WebAudioClockAdapter } from '../adapters/audio-clock.js';
import {
  WebAudioPianoSynthesizer,
  type WebAudioPianoSynthOptions,
} from '../audio/web-audio-piano-synthesizer.js';
import { PianoPlaybackEngine } from '../scheduler/playback-engine.js';
import type { PlaybackEngineOptions } from '../types.js';
import {
  PianoSampleCache,
  type DecodedSampleLike,
  type PersistentSampleStoragePort,
  type PianoSampleCacheOptions,
} from './sample-cache.js';
import type { SampleFetchPort, SampleLoadProgress } from './sample-loader.js';
import type { PianoSampleManifest, SampleUrlSecurityPolicy } from './sample-manifest.js';
import {
  WebAudioSampleGraphAdapter,
  type PianoVoiceManagerOptions,
} from './piano-voice-manager.js';
import {
  SamplePianoRenderer,
  type RendererHealthChangeEvent,
  type SampleFallbackMode,
} from './sample-piano-renderer.js';

export interface SampleScoreLoadOptions {
  /** Only preload notes inside the first N ticks (lazy-loads remaining notes on demand/background). */
  readonly initialPreloadWindowTicks?: number;
  /** Maximum distinct zones to preload before resolving `loadScore` (default unlimited for score). */
  readonly maxInitialZones?: number;
  /** Skip preloading entirely and rely purely on lazy/on-demand loading. */
  readonly skipPreload?: boolean;
  readonly signal?: AbortSignal;
}

export class PianoSampleSchedulerAdapter<TBuffer extends DecodedSampleLike = AudioBuffer> {
  constructor(
    readonly engine: PianoPlaybackEngine,
    readonly renderer: SamplePianoRenderer<TBuffer>,
  ) {}

  /**
   * Loads a Canonical Music IR v1.0.0 score into `PianoPlaybackEngine` (3-layer validation gate)
   * and lazy-preloads only the acoustic sample zones used by that score.
   */
  async loadScore(
    score: MusicIrScoreDocument,
    options?: SampleScoreLoadOptions,
  ): Promise<{ loadedZoneIds: string[]; failedZoneIds: string[] }> {
    // 1. Always validate & compile Music IR first before issuing any sample network requests!
    await this.engine.load(score);

    if (options?.skipPreload) {
      return { loadedZoneIds: [], failedZoneIds: [] };
    }

    // 2. Lazy-preload only the sample zones referenced by this score (aligned with engine velocityPolicy!)
    return this.renderer.preloadForScore(score, {
      windowTicks: options?.initialPreloadWindowTicks,
      defaultVelocity: this.engine.getVelocityPolicy().defaultMidiVelocity,
      maxZones: options?.maxInitialZones,
      signal: options?.signal,
    });
  }

  onProgress(listener: (progress: SampleLoadProgress) => void): () => void {
    return this.renderer.onProgress(listener);
  }

  onHealthChange(listener: (event: RendererHealthChangeEvent) => void): () => void {
    return this.renderer.onHealthChange(listener);
  }

  async dispose(): Promise<void> {
    await this.engine.dispose();
  }
}

/**
 * Optional Persistent Browser Cache API Adapter (`BrowserCacheApiSampleStorage`).
 *
 * Stores verified raw sample responses in the browser's Origin Cache Storage (`caches.open`)
 * keyed by versioned synthetic cache URLs — NEVER uses `localStorage` or `sessionStorage`.
 * Always embeds `sampleVersion` and `sha256` headers so `PianoSampleLoader` re-verifies SHA-256
 * on read and purges obsolete versions automatically when `sampleVersion` changes.
 */
export class BrowserCacheApiSampleStorage implements PersistentSampleStoragePort {
  private readonly cacheName: string;

  constructor(cacheName = 'mis-piano-samples-v1') {
    this.cacheName = cacheName;
  }

  async get(
    cacheKey: string,
  ): Promise<{ bytes: ArrayBuffer; sha256: string; sampleVersion: string } | null> {
    if (typeof globalThis.caches === 'undefined') return null;
    try {
      const cache = await globalThis.caches.open(this.cacheName);
      const resp = await cache.match(this.toRequestKey(cacheKey));
      if (!resp) return null;
      const sha256 = resp.headers.get('x-mis-sample-sha256') ?? '';
      const sampleVersion = resp.headers.get('x-mis-sample-version') ?? '';
      const bytes = await resp.arrayBuffer();
      return { bytes, sha256, sampleVersion };
    } catch {
      return null;
    }
  }

  async put(
    cacheKey: string,
    payload: { bytes: ArrayBuffer; sha256: string; sampleVersion: string },
  ): Promise<void> {
    if (typeof globalThis.caches === 'undefined') return;
    try {
      const cache = await globalThis.caches.open(this.cacheName);
      const resp = new Response(payload.bytes, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'x-mis-sample-sha256': payload.sha256,
          'x-mis-sample-version': payload.sampleVersion,
        },
      });
      await cache.put(this.toRequestKey(cacheKey), resp);
    } catch {
      // Quota or private-browsing Cache API failures must never break playback
    }
  }

  async delete(cacheKey: string): Promise<void> {
    if (typeof globalThis.caches === 'undefined') return;
    try {
      const cache = await globalThis.caches.open(this.cacheName);
      await cache.delete(this.toRequestKey(cacheKey));
    } catch {
      // Ignore storage cleanup errors
    }
  }

  async deleteByManifestExceptVersion(
    manifestId: string,
    activeSampleVersion: string,
  ): Promise<number> {
    if (typeof globalThis.caches === 'undefined') return 0;
    try {
      const cache = await globalThis.caches.open(this.cacheName);
      const keys = await cache.keys();
      const prefix = `https://mis-sample-cache.invalid/${encodeURIComponent(manifestId)}@`;
      const activePrefix = `${prefix}${encodeURIComponent(activeSampleVersion)}:`;
      let removed = 0;
      for (const req of keys) {
        if (req.url.startsWith(prefix) && !req.url.startsWith(activePrefix)) {
          await cache.delete(req);
          removed += 1;
        }
      }
      return removed;
    } catch {
      return 0;
    }
  }

  private toRequestKey(cacheKey: string): string {
    const atIdx = cacheKey.indexOf('@');
    const colonIdx = cacheKey.indexOf(':', Math.max(0, atIdx));
    if (atIdx > 0 && colonIdx > atIdx) {
      const manifestId = cacheKey.slice(0, atIdx);
      const version = cacheKey.slice(atIdx + 1, colonIdx);
      const assetKey = cacheKey.slice(colonIdx + 1);
      return `https://mis-sample-cache.invalid/${encodeURIComponent(manifestId)}@${encodeURIComponent(version)}:${encodeURIComponent(assetKey)}`;
    }
    return `https://mis-sample-cache.invalid/${encodeURIComponent(cacheKey)}`;
  }
}

/**
 * Convenience browser factory wiring a real Web Audio `AudioContext` (or `OfflineAudioContext`)
 * into `SamplePianoRenderer` + `WebAudioPianoSynthesizer` fallback + `PianoPlaybackEngine`
 * + `PianoSampleSchedulerAdapter`.
 */
export function createSampleBackedPlaybackEngine(params: {
  manifest: PianoSampleManifest;
  urlPolicy: SampleUrlSecurityPolicy;
  audioContext?: BaseAudioContext;
  ownsAudioContext?: boolean;
  cache?: PianoSampleCache<AudioBuffer>;
  cacheOptions?: PianoSampleCacheOptions;
  voiceOptions?: PianoVoiceManagerOptions;
  fallbackMode?: SampleFallbackMode;
  fallbackFailureThreshold?: number;
  codecSupported?: boolean;
  fallbackSynthOptions?: WebAudioPianoSynthOptions;
  persistentStorage?: PersistentSampleStoragePort;
  fetchImpl?: SampleFetchPort;
  timeoutMs?: number;
  maxRetries?: number;
  maxConcurrentLoads?: number;
  engineOptions?: PlaybackEngineOptions;
  onHealthChange?: (event: RendererHealthChangeEvent) => void;
  onProgress?: (progress: SampleLoadProgress) => void;
}): {
  adapter: PianoSampleSchedulerAdapter<AudioBuffer>;
  engine: PianoPlaybackEngine;
  clock: WebAudioClockAdapter;
  renderer: SamplePianoRenderer<AudioBuffer>;
  fallbackRenderer: WebAudioPianoSynthesizer;
} {
  const owns = params.audioContext ? (params.ownsAudioContext ?? false) : true;
  let ctx: BaseAudioContext;
  if (params.audioContext) {
    ctx = params.audioContext;
  } else {
    const AudioCtxCtor =
      globalThis.AudioContext ??
      (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtxCtor) {
      throw new Error('Web Audio API AudioContext is not available in this runtime.');
    }
    ctx = new AudioCtxCtor();
  }

  const clock = new WebAudioClockAdapter(ctx, owns);
  const graph = new WebAudioSampleGraphAdapter(ctx);
  const fallbackRenderer = new WebAudioPianoSynthesizer(ctx, {
    maxPolyphony:
      params.voiceOptions?.maxPolyphony ??
      params.engineOptions?.limits?.maxPolyphony ??
      params.fallbackSynthOptions?.maxPolyphony,
    maxAuditionPolyphony:
      params.voiceOptions?.maxAuditionPolyphony ??
      params.fallbackSynthOptions?.maxAuditionPolyphony,
    masterGain: params.fallbackSynthOptions?.masterGain,
  });

  const renderer = new SamplePianoRenderer<AudioBuffer>({
    manifest: params.manifest,
    urlPolicy: params.urlPolicy,
    graph,
    cache: params.cache,
    cacheOptions: params.cacheOptions,
    voiceOptions: {
      maxPolyphony:
        params.voiceOptions?.maxPolyphony ?? params.engineOptions?.limits?.maxPolyphony,
      ...params.voiceOptions,
    },
    fallbackRenderer,
    fallbackMode: params.fallbackMode ?? 'fallback_on_error',
    fallbackFailureThreshold: params.fallbackFailureThreshold,
    codecSupported: params.codecSupported,
    loaderOptions: {
      fetchImpl: params.fetchImpl,
      decodeImpl: (bytes) => ctx.decodeAudioData(bytes),
      persistentStorage: params.persistentStorage,
      timeoutMs: params.timeoutMs,
      maxRetries: params.maxRetries,
      maxConcurrentLoads: params.maxConcurrentLoads,
    },
    onHealthChange: params.onHealthChange,
    onProgress: params.onProgress,
  });

  const engine = new PianoPlaybackEngine(clock, renderer, params.engineOptions);
  const adapter = new PianoSampleSchedulerAdapter(engine, renderer);

  return { adapter, engine, clock, renderer, fallbackRenderer };
}
