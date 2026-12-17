/**
 * Secure, Lazy, Deduplicated, Checksum-Verified Piano Sample Loader (`PianoSampleLoader`).
 *
 * Design Guarantees (Phase 05.6):
 * - Lazy loading by zone, MIDI range, or Music IR score usage (never downloads unused keys).
 * - Deduplicates concurrent requests for the same zone into a single in-flight fetch/decode promise.
 * - Bounded concurrency queue (`maxConcurrentLoads`) to avoid saturating main-thread decoding or HTTP.
 * - Per-attempt timeout via `AbortController`, exponential backoff retry for transient errors ONLY,
 *   and explicit cancellation (`AbortSignal`, `cancelZone`, `cancelAll`).
 * - Verifies SHA-256 checksum on raw downloaded bytes BEFORE passing data to `decodeAudioData`.
 * - Rejects non-retryable security errors immediately (`INVALID_CHECKSUM`, `HTTP 403/404`,
 *   `SAMPLE_SIZE_LIMIT_EXCEEDED`, `UNTRUSTED_AUDIO_ASSET_URL`).
 * - Emits structured progress updates for UI loading indicators without coupling to any UI framework.
 */

import type { MusicIrScoreDocument } from '@mis/music-ir';
import { redactSensitiveUrlText } from '../audio/piano-audio-renderer.js';
import { DEFAULT_VELOCITY_POLICY } from '../types.js';
import {
  buildSampleCacheKey,
  type DecodedSampleLike,
  type PersistentSampleStoragePort,
  type PianoSampleCache,
} from './sample-cache.js';
import {
  assertSafeSampleUrl,
  resolveSampleZoneForNote,
  type PianoSampleManifest,
  type PianoSampleZone,
  type SampleUrlSecurityPolicy,
} from './sample-manifest.js';

export type SampleAssetLoadState = 'idle' | 'loading' | 'ready' | 'failed' | 'cancelled';

export type SampleLoadErrorCode =
  | 'SAMPLE_NOT_FOUND'
  | 'SAMPLE_TIMEOUT'
  | 'SAMPLE_CANCELLED'
  | 'INVALID_CHECKSUM'
  | 'SAMPLE_SIZE_LIMIT_EXCEEDED'
  | 'SAMPLE_DECODE_FAILED'
  | 'SAMPLE_NETWORK_ERROR'
  | 'UNTRUSTED_AUDIO_ASSET_URL';

export class SampleLoadError extends Error {
  constructor(
    readonly code: SampleLoadErrorCode,
    message: string,
    readonly zoneId: string,
    readonly retryable: boolean,
    readonly causeError?: unknown,
  ) {
    super(message);
    this.name = 'SampleLoadError';
  }
}

export interface SampleFetchResult {
  readonly ok: boolean;
  readonly status: number;
  readonly arrayBuffer: () => Promise<ArrayBuffer>;
}

export type SampleFetchPort = (
  url: string,
  init: { signal: AbortSignal; mode: 'cors'; credentials: 'omit' | 'same-origin' },
) => Promise<SampleFetchResult>;

export type AudioDecodePort<TBuffer extends DecodedSampleLike = AudioBuffer> = (
  bytes: ArrayBuffer,
) => Promise<TBuffer>;

export interface SampleLoadProgress {
  readonly manifestId: string;
  readonly sampleVersion: string;
  readonly totalZones: number;
  readonly readyCount: number;
  readonly loadingCount: number;
  readonly failedCount: number;
  readonly loadedBytes: number;
  readonly totalExpectedBytes: number;
  readonly fraction: number;
  readonly status: 'idle' | 'loading' | 'ready' | 'degraded' | 'failed';
}

export interface PianoSampleLoaderOptions<TBuffer extends DecodedSampleLike = AudioBuffer> {
  readonly urlPolicy: SampleUrlSecurityPolicy;
  readonly fetchImpl?: SampleFetchPort;
  readonly decodeImpl: AudioDecodePort<TBuffer>;
  readonly persistentStorage?: PersistentSampleStoragePort;
  /** Per-attempt HTTP fetch timeout in ms (default 10,000 ms). */
  readonly timeoutMs?: number;
  /** Maximum retries on retryable failures (default 2 -> up to 3 total attempts). */
  readonly maxRetries?: number;
  /** Base exponential backoff delay in ms (default 150 ms). */
  readonly retryBaseDelayMs?: number;
  /** Maximum concurrent fetches/decodes (default 6). */
  readonly maxConcurrentLoads?: number;
  /** Maximum accepted single sample payload in bytes (default 25 MiB). */
  readonly maxSampleBytes?: number;
  readonly onProgress?: (progress: SampleLoadProgress) => void;
}

export interface PianoSampleLoaderDiagnostics {
  readonly inFlightCount: number;
  readonly queuedCount: number;
  readonly totalLoadsStarted: number;
  readonly totalLoadsSucceeded: number;
  readonly totalLoadsFailed: number;
  readonly totalRetries: number;
  readonly totalChecksumFailures: number;
  readonly totalDecodeFailures: number;
  readonly totalTimeouts: number;
  readonly totalCancelled: number;
  readonly totalDeduplicatedHits: number;
}

interface InFlightRequest<TBuffer extends DecodedSampleLike> {
  readonly zoneId: string;
  readonly cacheKey: string;
  readonly controller: AbortController;
  readonly promise: Promise<TBuffer>;
  refCount: number;
}

export async function computeSha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto subtle.digest is required for SHA-256 sample integrity verification.');
  }
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // Copy into a clean ArrayBuffer slice to satisfy strict TypeScript BufferSource typing
  const clean = new Uint8Array(view.byteLength);
  clean.set(view);
  const digest = await subtle.digest('SHA-256', clean.buffer);
  const out = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < out.length; i += 1) {
    hex += out[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export class PianoSampleLoader<TBuffer extends DecodedSampleLike = AudioBuffer> {
  private readonly fetchImpl: SampleFetchPort;
  private readonly decodeImpl: AudioDecodePort<TBuffer>;
  private readonly persistentStorage?: PersistentSampleStoragePort;
  private readonly urlPolicy: SampleUrlSecurityPolicy;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxConcurrentLoads: number;
  private readonly maxSampleBytes: number;
  private readonly progressListeners = new Set<(progress: SampleLoadProgress) => void>();

  private readonly inFlight = new Map<string, InFlightRequest<TBuffer>>();
  private readonly zoneStates = new Map<string, SampleAssetLoadState>();
  private readonly waitQueue: Array<() => void> = [];
  private activeSlots = 0;
  private disposed = false;

  // Diagnostics counters
  private totalLoadsStarted = 0;
  private totalLoadsSucceeded = 0;
  private totalLoadsFailed = 0;
  private totalRetries = 0;
  private totalChecksumFailures = 0;
  private totalDecodeFailures = 0;
  private totalTimeouts = 0;
  private totalCancelled = 0;
  private totalDeduplicatedHits = 0;

  constructor(
    private readonly manifest: PianoSampleManifest,
    private readonly cache: PianoSampleCache<TBuffer>,
    options: PianoSampleLoaderOptions<TBuffer>,
  ) {
    this.urlPolicy = options.urlPolicy;
    this.decodeImpl = options.decodeImpl;
    this.persistentStorage = options.persistentStorage;
    this.timeoutMs = Math.max(50, Math.floor(options.timeoutMs ?? 10_000));
    this.maxRetries = Math.max(0, Math.min(5, Math.floor(options.maxRetries ?? 2)));
    this.retryBaseDelayMs = Math.max(5, Math.floor(options.retryBaseDelayMs ?? 150));
    this.maxConcurrentLoads = Math.max(1, Math.min(16, Math.floor(options.maxConcurrentLoads ?? 6)));
    this.maxSampleBytes = Math.max(1024, Math.floor(options.maxSampleBytes ?? 25 * 1024 * 1024));
    this.fetchImpl =
      options.fetchImpl ??
      ((url, init) => {
        if (typeof globalThis.fetch !== 'function') {
          return Promise.reject(new Error('Global fetch() is unavailable in this runtime.'));
        }
        return globalThis.fetch(url, init);
      });
    if (options.onProgress) {
      this.progressListeners.add(options.onProgress);
    }

    // Invalidate any stale cached versions belonging to this manifest immediately
    this.cache.invalidateStaleVersions(manifest.manifestId, manifest.sampleVersion);
    if (this.persistentStorage) {
      void this.persistentStorage
        .deleteByManifestExceptVersion(manifest.manifestId, manifest.sampleVersion)
        .catch(() => undefined);
    }
  }

  onProgress(listener: (progress: SampleLoadProgress) => void): () => void {
    this.progressListeners.add(listener);
    return () => {
      this.progressListeners.delete(listener);
    };
  }

  getZoneState(zoneId: string): SampleAssetLoadState {
    const zone = this.manifest.zones.find((z) => z.zoneId === zoneId);
    if (zone) {
      const key = buildSampleCacheKey(
        this.manifest.manifestId,
        this.manifest.sampleVersion,
        zone.assetKey,
      );
      if (this.cache.peek(key)) return 'ready';
    }
    return this.zoneStates.get(zoneId) ?? 'idle';
  }

  /**
   * Loads and decodes a single manifest zone with deduplication, timeout, retries, and SHA-256 verification.
   */
  async loadZone(zone: PianoSampleZone, externalSignal?: AbortSignal): Promise<TBuffer> {
    if (this.disposed) {
      throw new SampleLoadError('SAMPLE_CANCELLED', 'Loader has been disposed.', zone.zoneId, false);
    }
    if (externalSignal?.aborted) {
      this.totalCancelled += 1;
      this.zoneStates.set(zone.zoneId, 'cancelled');
      throw new SampleLoadError('SAMPLE_CANCELLED', 'Sample load aborted before start.', zone.zoneId, false);
    }

    const cacheKey = buildSampleCacheKey(
      this.manifest.manifestId,
      this.manifest.sampleVersion,
      zone.assetKey,
    );

    // 1. Fast path: memory LRU cache hit
    const cached = this.cache.get(cacheKey);
    if (cached) {
      this.zoneStates.set(zone.zoneId, 'ready');
      return cached.buffer;
    }

    // 2. Concurrent deduplication: attach to existing in-flight load for the same cacheKey
    const existing = this.inFlight.get(cacheKey);
    if (existing) {
      this.totalDeduplicatedHits += 1;
      existing.refCount += 1;
      return this.awaitWithExternalAbort(existing, externalSignal);
    }

    // 3. Launch new managed fetch + verify + decode pipeline
    const controller = new AbortController();
    this.zoneStates.set(zone.zoneId, 'loading');
    this.totalLoadsStarted += 1;
    this.emitProgress();

    const promise = this.executeZonePipeline(zone, cacheKey, controller.signal)
      .then((buffer) => {
        this.inFlight.delete(cacheKey);
        this.zoneStates.set(zone.zoneId, 'ready');
        this.totalLoadsSucceeded += 1;
        this.emitProgress();
        return buffer;
      })
      .catch((err: unknown) => {
        this.inFlight.delete(cacheKey);
        const isCancel = err instanceof SampleLoadError && err.code === 'SAMPLE_CANCELLED';
        this.zoneStates.set(zone.zoneId, isCancel ? 'cancelled' : 'failed');
        if (!isCancel) {
          this.totalLoadsFailed += 1;
        }
        this.emitProgress();
        throw err;
      });

    const req: InFlightRequest<TBuffer> = {
      zoneId: zone.zoneId,
      cacheKey,
      controller,
      promise,
      refCount: 1,
    };
    this.inFlight.set(cacheKey, req);
    return this.awaitWithExternalAbort(req, externalSignal);
  }

  /**
   * Lazy-preloads ONLY the zones covering `[minMidiPitch, maxMidiPitch]` (and optional velocity hint).
   */
  async preloadMidiRange(
    minMidiPitch: number,
    maxMidiPitch: number,
    options?: { velocityHint?: number; signal?: AbortSignal },
  ): Promise<{ loadedZoneIds: string[]; failedZoneIds: string[] }> {
    const zones = new Map<string, PianoSampleZone>();
    const lo = Math.max(21, Math.min(108, Math.round(minMidiPitch)));
    const hi = Math.max(lo, Math.min(108, Math.round(maxMidiPitch)));

    for (let pitch = lo; pitch <= hi; pitch += 1) {
      if (options?.velocityHint !== undefined) {
        const res = resolveSampleZoneForNote(this.manifest, pitch, options.velocityHint);
        if (res) zones.set(res.zone.zoneId, res.zone);
      } else {
        for (const layer of this.manifest.velocityLayers) {
          const midVel = Math.round((layer.minVelocity + layer.maxVelocity) / 2);
          const res = resolveSampleZoneForNote(this.manifest, pitch, midVel);
          if (res) zones.set(res.zone.zoneId, res.zone);
        }
      }
    }

    return this.preloadZones([...zones.values()], options?.signal);
  }

  /**
   * Inspects a Canonical Music IR v1.0.0 score (read-only) and preloads ONLY the zones
   * actually referenced by its notes (optionally restricted to an initial tick window).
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
    const zones = new Map<string, PianoSampleZone>();
    const rawDefaultVel = options?.defaultVelocity ?? DEFAULT_VELOCITY_POLICY.defaultMidiVelocity;
    const defaultVel = Math.max(
      1,
      Math.min(
        127,
        Math.round(Number.isFinite(rawDefaultVel) ? rawDefaultVel : DEFAULT_VELOCITY_POLICY.defaultMidiVelocity),
      ),
    );
    const maxTick = options?.windowTicks;
    const maxZones = options?.maxZones ?? Infinity;

    for (const track of score.tracks) {
      if (track.mute) continue;
      for (const note of track.notes) {
        if (maxTick !== undefined && note.onset_ticks > maxTick) continue;
        const vel = note.velocity ?? defaultVel;
        const res = resolveSampleZoneForNote(this.manifest, note.pitch_midi, vel);
        if (res && !zones.has(res.zone.zoneId)) {
          zones.set(res.zone.zoneId, res.zone);
          if (zones.size >= maxZones) break;
        }
      }
      if (zones.size >= maxZones) break;
    }

    return this.preloadZones([...zones.values()], options?.signal);
  }

  async preloadZones(
    zones: readonly PianoSampleZone[],
    signal?: AbortSignal,
  ): Promise<{ loadedZoneIds: string[]; failedZoneIds: string[] }> {
    const loadedZoneIds: string[] = [];
    const failedZoneIds: string[] = [];

    const results = await Promise.allSettled(
      zones.map(async (z) => {
        await this.loadZone(z, signal);
        return z.zoneId;
      }),
    );

    for (let i = 0; i < results.length; i += 1) {
      const r = results[i]!;
      const zoneId = zones[i]!.zoneId;
      if (r.status === 'fulfilled') {
        loadedZoneIds.push(zoneId);
      } else {
        failedZoneIds.push(zoneId);
      }
    }

    return { loadedZoneIds, failedZoneIds };
  }

  /**
   * Cancels a specific in-flight zone load if active.
   */
  cancelZone(zoneId: string): boolean {
    for (const [key, req] of this.inFlight.entries()) {
      if (req.zoneId === zoneId) {
        req.controller.abort();
        this.inFlight.delete(key);
        this.zoneStates.set(zoneId, 'cancelled');
        this.totalCancelled += 1;
        this.emitProgress();
        return true;
      }
    }
    return false;
  }

  /**
   * Cancels every in-flight sample fetch cleanly (used on score switch or dispose).
   */
  cancelAll(): void {
    for (const req of this.inFlight.values()) {
      req.controller.abort();
      this.zoneStates.set(req.zoneId, 'cancelled');
      this.totalCancelled += 1;
    }
    this.inFlight.clear();
    // Unblock any queued waiters so they exit cleanly on abort
    while (this.waitQueue.length > 0) {
      const wake = this.waitQueue.shift();
      wake?.();
    }
    this.emitProgress();
  }

  getProgress(): SampleLoadProgress {
    let readyCount = 0;
    let loadingCount = 0;
    let failedCount = 0;
    let loadedBytes = 0;
    let totalExpectedBytes = 0;

    for (const z of this.manifest.zones) {
      totalExpectedBytes += z.byteLength;
      const st = this.getZoneState(z.zoneId);
      if (st === 'ready') {
        readyCount += 1;
        loadedBytes += z.byteLength;
      } else if (st === 'loading') {
        loadingCount += 1;
      } else if (st === 'failed') {
        failedCount += 1;
      }
    }

    const totalZones = this.manifest.zones.length;
    const fraction = totalZones > 0 ? readyCount / totalZones : 1;

    let status: SampleLoadProgress['status'] = 'idle';
    if (loadingCount > 0) {
      status = 'loading';
    } else if (readyCount === totalZones && totalZones > 0) {
      status = 'ready';
    } else if (failedCount > 0 && readyCount > 0) {
      status = 'degraded';
    } else if (failedCount > 0 && readyCount === 0) {
      status = 'failed';
    }

    return {
      manifestId: this.manifest.manifestId,
      sampleVersion: this.manifest.sampleVersion,
      totalZones,
      readyCount,
      loadingCount,
      failedCount,
      loadedBytes,
      totalExpectedBytes,
      fraction,
      status,
    };
  }

  getDiagnostics(): PianoSampleLoaderDiagnostics {
    return {
      inFlightCount: this.inFlight.size,
      queuedCount: this.waitQueue.length,
      totalLoadsStarted: this.totalLoadsStarted,
      totalLoadsSucceeded: this.totalLoadsSucceeded,
      totalLoadsFailed: this.totalLoadsFailed,
      totalRetries: this.totalRetries,
      totalChecksumFailures: this.totalChecksumFailures,
      totalDecodeFailures: this.totalDecodeFailures,
      totalTimeouts: this.totalTimeouts,
      totalCancelled: this.totalCancelled,
      totalDeduplicatedHits: this.totalDeduplicatedHits,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelAll();
    this.progressListeners.clear();
  }

  private async awaitWithExternalAbort(
    req: InFlightRequest<TBuffer>,
    externalSignal?: AbortSignal,
  ): Promise<TBuffer> {
    if (!externalSignal) {
      return req.promise.finally(() => {
        req.refCount = Math.max(0, req.refCount - 1);
      });
    }

    return new Promise<TBuffer>((resolve, reject) => {
      const onAbort = () => {
        req.refCount = Math.max(0, req.refCount - 1);
        this.totalCancelled += 1;
        if (req.refCount === 0) {
          req.controller.abort();
          this.inFlight.delete(req.cacheKey);
        }
        reject(
          new SampleLoadError('SAMPLE_CANCELLED', 'Sample load cancelled by caller.', req.zoneId, false),
        );
      };

      if (externalSignal.aborted) {
        onAbort();
        return;
      }

      externalSignal.addEventListener('abort', onAbort, { once: true });
      req.promise.then(
        (buf) => {
          externalSignal.removeEventListener('abort', onAbort);
          req.refCount = Math.max(0, req.refCount - 1);
          resolve(buf);
        },
        (err: unknown) => {
          externalSignal.removeEventListener('abort', onAbort);
          req.refCount = Math.max(0, req.refCount - 1);
          reject(err);
        },
      );
    });
  }

  private async acquireSlot(signal: AbortSignal, zoneId: string): Promise<void> {
    if (signal.aborted || this.disposed) {
      throw new SampleLoadError('SAMPLE_CANCELLED', 'Sample load cancelled while queued.', zoneId, false);
    }
    if (this.activeSlots < this.maxConcurrentLoads) {
      this.activeSlots += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);
    });
    if (signal.aborted || this.disposed) {
      throw new SampleLoadError('SAMPLE_CANCELLED', 'Sample load cancelled while queued.', zoneId, false);
    }
    this.activeSlots += 1;
  }

  private releaseSlot(): void {
    this.activeSlots = Math.max(0, this.activeSlots - 1);
    const next = this.waitQueue.shift();
    if (next) next();
  }

  private async executeZonePipeline(
    zone: PianoSampleZone,
    cacheKey: string,
    signal: AbortSignal,
  ): Promise<TBuffer> {
    // Re-validate URL against security policy right before any network I/O
    let safeUrl: string;
    try {
      safeUrl = assertSafeSampleUrl(zone.url, this.urlPolicy, this.manifest.accessScope);
    } catch (err) {
      throw new SampleLoadError(
        'UNTRUSTED_AUDIO_ASSET_URL',
        err instanceof Error ? redactSensitiveUrlText(err.message) : 'Untrusted sample URL.',
        zone.zoneId,
        false,
        err,
      );
    }

    await this.acquireSlot(signal, zone.zoneId);
    try {
      // Optional persistent browser cache lookup (still strictly verified by SHA-256 & sampleVersion!)
      let rawBytes: ArrayBuffer | null = null;
      if (this.persistentStorage) {
        const persisted = await this.persistentStorage.get(cacheKey);
        if (
          persisted &&
          persisted.sampleVersion === this.manifest.sampleVersion &&
          persisted.bytes.byteLength <= this.maxSampleBytes
        ) {
          const actualDigest = await computeSha256Hex(persisted.bytes);
          if (actualDigest === zone.sha256) {
            rawBytes = persisted.bytes;
          } else {
            await this.persistentStorage.delete(cacheKey);
          }
        }
      }

      if (!rawBytes) {
        rawBytes = await this.fetchWithRetry(zone, safeUrl, signal);
        // Persist verified bytes if persistent browser storage adapter is configured
        if (this.persistentStorage) {
          void this.persistentStorage
            .put(cacheKey, {
              bytes: rawBytes.slice(0),
              sha256: zone.sha256,
              sampleVersion: this.manifest.sampleVersion,
            })
            .catch(() => undefined);
        }
      }

      if (signal.aborted || this.disposed) {
        throw new SampleLoadError('SAMPLE_CANCELLED', 'Sample load cancelled before decode.', zone.zoneId, false);
      }

      // Decode audio on browser/Web Audio decoder (pass copy so detached buffers never break callers)
      let decoded: TBuffer;
      try {
        decoded = await this.decodeImpl(rawBytes.slice(0));
      } catch (err) {
        this.totalDecodeFailures += 1;
        throw new SampleLoadError(
          'SAMPLE_DECODE_FAILED',
          `Failed to decode audio sample '${zone.zoneId}': ${redactSensitiveUrlText(err instanceof Error ? err.message : String(err))}`,
          zone.zoneId,
          false,
          err,
        );
      }

      const cacheResult = this.cache.set({
        manifestId: this.manifest.manifestId,
        sampleVersion: this.manifest.sampleVersion,
        assetKey: zone.assetKey,
        sha256: zone.sha256,
        buffer: decoded,
      });
      if (!cacheResult.stored) {
        throw new SampleLoadError(
          'SAMPLE_SIZE_LIMIT_EXCEEDED',
          `Decoded sample '${zone.zoneId}' exceeds configured sample cache ceiling (${this.cache.maxCacheBytes} bytes).`,
          zone.zoneId,
          false,
        );
      }

      return decoded;
    } finally {
      this.releaseSlot();
    }
  }

  private async fetchWithRetry(
    zone: PianoSampleZone,
    safeUrl: string,
    outerSignal: AbortSignal,
  ): Promise<ArrayBuffer> {
    let lastError: SampleLoadError | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (outerSignal.aborted || this.disposed) {
        throw new SampleLoadError('SAMPLE_CANCELLED', 'Sample fetch cancelled.', zone.zoneId, false);
      }
      if (attempt > 0) {
        this.totalRetries += 1;
        const backoffMs = this.retryBaseDelayMs * Math.pow(2, attempt - 1);
        await this.delayWithAbort(backoffMs, outerSignal, zone.zoneId);
      }

      try {
        return await this.fetchSingleAttempt(zone, safeUrl, outerSignal);
      } catch (err) {
        const loadErr =
          err instanceof SampleLoadError
            ? err
            : new SampleLoadError(
                'SAMPLE_NETWORK_ERROR',
                `Network failure fetching '${zone.zoneId}': ${redactSensitiveUrlText(err instanceof Error ? err.message : String(err))}`,
                zone.zoneId,
                true,
                err,
              );
        lastError = loadErr;
        if (!loadErr.retryable || attempt >= this.maxRetries) {
          throw loadErr;
        }
      }
    }

    throw (
      lastError ??
      new SampleLoadError('SAMPLE_NETWORK_ERROR', `Failed to fetch '${zone.zoneId}'.`, zone.zoneId, false)
    );
  }

  private async fetchSingleAttempt(
    zone: PianoSampleZone,
    safeUrl: string,
    outerSignal: AbortSignal,
  ): Promise<ArrayBuffer> {
    const attemptController = new AbortController();
    let timedOut = false;

    const onOuterAbort = () => attemptController.abort();
    outerSignal.addEventListener('abort', onOuterAbort, { once: true });

    const timeoutId = globalThis.setTimeout(() => {
      timedOut = true;
      attemptController.abort();
    }, this.timeoutMs);

    try {
      const resp = await this.fetchImpl(safeUrl, {
        signal: attemptController.signal,
        mode: 'cors',
        credentials: 'omit',
      });

      if (!resp.ok) {
        if (resp.status === 404 || resp.status === 410) {
          throw new SampleLoadError(
            'SAMPLE_NOT_FOUND',
            `Sample '${zone.zoneId}' not found (HTTP ${resp.status}).`,
            zone.zoneId,
            false,
          );
        }
        const retryable = resp.status === 408 || resp.status === 429 || resp.status >= 500;
        throw new SampleLoadError(
          'SAMPLE_NETWORK_ERROR',
          `Sample '${zone.zoneId}' HTTP error ${resp.status}.`,
          zone.zoneId,
          retryable,
        );
      }

      const bytes = await resp.arrayBuffer();
      if (bytes.byteLength === 0 || bytes.byteLength > this.maxSampleBytes) {
        throw new SampleLoadError(
          'SAMPLE_SIZE_LIMIT_EXCEEDED',
          `Sample '${zone.zoneId}' byte size (${bytes.byteLength}) outside permitted bounds (1..${this.maxSampleBytes}).`,
          zone.zoneId,
          false,
        );
      }

      // Mandatory cryptographic integrity verification BEFORE audio decoding!
      const actualSha256 = await computeSha256Hex(bytes);
      if (actualSha256 !== zone.sha256) {
        this.totalChecksumFailures += 1;
        throw new SampleLoadError(
          'INVALID_CHECKSUM',
          `SHA-256 mismatch for sample '${zone.zoneId}' (expected ${zone.sha256}, got ${actualSha256}).`,
          zone.zoneId,
          false,
        );
      }

      return bytes;
    } catch (err) {
      if (err instanceof SampleLoadError) {
        throw err;
      }
      if (timedOut) {
        this.totalTimeouts += 1;
        throw new SampleLoadError(
          'SAMPLE_TIMEOUT',
          `Sample '${zone.zoneId}' timed out after ${this.timeoutMs}ms.`,
          zone.zoneId,
          true,
          err,
        );
      }
      if (outerSignal.aborted || attemptController.signal.aborted) {
        throw new SampleLoadError('SAMPLE_CANCELLED', `Sample '${zone.zoneId}' load cancelled.`, zone.zoneId, false, err);
      }
      throw new SampleLoadError(
        'SAMPLE_NETWORK_ERROR',
        `Network error loading '${zone.zoneId}': ${redactSensitiveUrlText(err instanceof Error ? err.message : String(err))}`,
        zone.zoneId,
        true,
        err,
      );
    } finally {
      globalThis.clearTimeout(timeoutId);
      outerSignal.removeEventListener('abort', onOuterAbort);
    }
  }

  private async delayWithAbort(
    ms: number,
    signal: AbortSignal,
    zoneId: string,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new SampleLoadError('SAMPLE_CANCELLED', 'Cancelled during retry backoff.', zoneId, false));
        return;
      }
      const onAbort = () => {
        globalThis.clearTimeout(timer);
        reject(new SampleLoadError('SAMPLE_CANCELLED', 'Cancelled during retry backoff.', zoneId, false));
      };
      const timer = globalThis.setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private emitProgress(): void {
    if (this.progressListeners.size === 0) return;
    const snap = this.getProgress();
    for (const listener of [...this.progressListeners]) {
      listener(snap);
    }
  }
}
