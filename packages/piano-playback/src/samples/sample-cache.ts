/**
 * Bounded LRU In-Memory Piano Sample Cache (`PianoSampleCache`) with Version Invalidation
 * and Optional Persistent Browser Cache Port.
 *
 * Design Guarantees (Phase 05.6):
 * - Keys every cached decoded audio buffer by `${manifestId}@${sampleVersion}:${assetKey}` so
 *   upgrading `sampleVersion` immediately isolates and invalidates stale sample versions.
 * - Enforces a strict total decoded PCM memory ceiling (`maxCacheBytes`, default 64 MiB) and
 *   evicts Least-Recently-Used (LRU) unpinned entries automatically.
 * - NEVER stores binary audio samples in `localStorage` or `sessionStorage`.
 * - Exposes a clean, optional `PersistentSampleStoragePort` (e.g., for Cache API / IndexedDB in
 *   browser deployments) while keeping the core cache zero-DOM-coupled and CI-testable.
 */

export interface DecodedSampleLike {
  readonly sampleRate: number;
  readonly length: number;
  readonly numberOfChannels: number;
  readonly duration: number;
}

export interface CachedSampleEntry<TBuffer extends DecodedSampleLike = AudioBuffer> {
  readonly cacheKey: string;
  readonly manifestId: string;
  readonly sampleVersion: string;
  readonly assetKey: string;
  readonly sha256: string;
  readonly buffer: TBuffer;
  readonly byteSize: number;
  readonly insertedAtMs: number;
  lastAccessedAtMs: number;
}

export interface PianoSampleCacheOptions {
  /** Maximum total decoded PCM memory in bytes (default 64 MiB). */
  readonly maxCacheBytes?: number;
  /** Maximum number of distinct cached sample buffers (default 512). */
  readonly maxEntries?: number;
}

export interface PianoSampleCacheDiagnostics {
  readonly entryCount: number;
  readonly currentBytes: number;
  readonly maxBytes: number;
  readonly peakBytes: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly versionInvalidations: number;
  readonly pinnedCount: number;
}

/**
 * Optional persistent browser storage port (for Cache API or IndexedDB adapters).
 * Implementations MUST verify `sampleVersion` and `sha256` before trusting cached bytes,
 * and MUST NEVER use `localStorage` or `sessionStorage`.
 */
export interface PersistentSampleStoragePort {
  get(cacheKey: string): Promise<{ bytes: ArrayBuffer; sha256: string; sampleVersion: string } | null>;
  put(cacheKey: string, payload: { bytes: ArrayBuffer; sha256: string; sampleVersion: string }): Promise<void>;
  delete(cacheKey: string): Promise<void>;
  deleteByManifestExceptVersion(manifestId: string, activeSampleVersion: string): Promise<number>;
}

const DEFAULT_MAX_CACHE_BYTES = 64 * 1024 * 1024; // 64 MiB decoded Float32 PCM
const DEFAULT_MAX_ENTRIES = 512;

export function buildSampleCacheKey(
  manifestId: string,
  sampleVersion: string,
  assetKey: string,
): string {
  return `${manifestId}@${sampleVersion}:${assetKey}`;
}

export function estimateDecodedAudioBufferBytes(buffer: DecodedSampleLike): number {
  // Web Audio stores decoded AudioBuffer samples internally as 32-bit IEEE floats per channel
  const channels = Math.max(1, buffer.numberOfChannels);
  const frames = Math.max(0, buffer.length);
  return channels * frames * 4;
}

export class PianoSampleCache<TBuffer extends DecodedSampleLike = AudioBuffer> {
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  // JS Map preserves insertion order; we delete & re-insert on access for O(1) true LRU
  private readonly entries = new Map<string, CachedSampleEntry<TBuffer>>();
  private readonly pinCounts = new Map<string, number>();

  private currentBytes = 0;
  private peakBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private versionInvalidations = 0;

  constructor(options?: PianoSampleCacheOptions) {
    this.maxBytes = Math.max(1024, Math.floor(options?.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES));
    this.maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? DEFAULT_MAX_ENTRIES));
  }

  get maxCacheBytes(): number {
    return this.maxBytes;
  }

  has(cacheKey: string): boolean {
    return this.entries.has(cacheKey);
  }

  get(cacheKey: string): CachedSampleEntry<TBuffer> | null {
    const entry = this.entries.get(cacheKey);
    if (!entry) {
      this.misses += 1;
      return null;
    }
    this.hits += 1;
    entry.lastAccessedAtMs = Date.now();
    // Refresh LRU recency in O(1)
    this.entries.delete(cacheKey);
    this.entries.set(cacheKey, entry);
    return entry;
  }

  /**
   * Peek without affecting hit/miss counters or LRU order (useful for diagnostics/status checks).
   */
  peek(cacheKey: string): CachedSampleEntry<TBuffer> | null {
    return this.entries.get(cacheKey) ?? null;
  }

  /**
   * Pins an actively playing sample key so LRU eviction prefers idle buffers first.
   */
  pin(cacheKey: string): void {
    this.pinCounts.set(cacheKey, (this.pinCounts.get(cacheKey) ?? 0) + 1);
  }

  unpin(cacheKey: string): void {
    const cur = this.pinCounts.get(cacheKey) ?? 0;
    if (cur <= 1) {
      this.pinCounts.delete(cacheKey);
    } else {
      this.pinCounts.set(cacheKey, cur - 1);
    }
  }

  /**
   * Inserts or updates a decoded sample buffer, evicting LRU entries as needed to stay within `maxBytes`.
   * Returns whether the entry was stored (false only if a single sample itself exceeds `maxBytes`).
   */
  set(params: {
    manifestId: string;
    sampleVersion: string;
    assetKey: string;
    sha256: string;
    buffer: TBuffer;
    byteSizeOverride?: number;
  }): { stored: boolean; evictedKeys: string[]; cacheKey: string } {
    const cacheKey = buildSampleCacheKey(params.manifestId, params.sampleVersion, params.assetKey);
    const byteSize = Math.max(
      1,
      params.byteSizeOverride ?? estimateDecodedAudioBufferBytes(params.buffer),
    );
    const evictedKeys: string[] = [];

    // Single sample larger than total cache ceiling cannot be cached without violating budget
    if (byteSize > this.maxBytes) {
      return { stored: false, evictedKeys, cacheKey };
    }

    const existing = this.entries.get(cacheKey);
    if (existing) {
      this.currentBytes -= existing.byteSize;
      this.entries.delete(cacheKey);
    }

    // Evict LRU unpinned entries first until both byte and count budgets fit
    this.evictToFit(byteSize, evictedKeys, false);
    // If pinned entries still prevent fitting, enforce hard ceiling strictly
    if (this.currentBytes + byteSize > this.maxBytes || this.entries.size >= this.maxEntries) {
      this.evictToFit(byteSize, evictedKeys, true);
    }

    const now = Date.now();
    const entry: CachedSampleEntry<TBuffer> = {
      cacheKey,
      manifestId: params.manifestId,
      sampleVersion: params.sampleVersion,
      assetKey: params.assetKey,
      sha256: params.sha256,
      buffer: params.buffer,
      byteSize,
      insertedAtMs: now,
      lastAccessedAtMs: now,
    };

    this.entries.set(cacheKey, entry);
    this.currentBytes += byteSize;
    if (this.currentBytes > this.peakBytes) {
      this.peakBytes = this.currentBytes;
    }

    return { stored: true, evictedKeys, cacheKey };
  }

  delete(cacheKey: string): boolean {
    const existing = this.entries.get(cacheKey);
    if (!existing) return false;
    this.entries.delete(cacheKey);
    this.pinCounts.delete(cacheKey);
    this.currentBytes -= existing.byteSize;
    return true;
  }

  /**
   * Invalidates and removes all cached entries belonging to `manifestId` whose `sampleVersion`
   * differs from `activeSampleVersion`.
   */
  invalidateStaleVersions(manifestId: string, activeSampleVersion: string): number {
    let removed = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.manifestId === manifestId && entry.sampleVersion !== activeSampleVersion) {
        this.entries.delete(key);
        this.pinCounts.delete(key);
        this.currentBytes -= entry.byteSize;
        this.versionInvalidations += 1;
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
    this.pinCounts.clear();
    this.currentBytes = 0;
  }

  getDiagnostics(): PianoSampleCacheDiagnostics {
    return {
      entryCount: this.entries.size,
      currentBytes: this.currentBytes,
      maxBytes: this.maxBytes,
      peakBytes: this.peakBytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      versionInvalidations: this.versionInvalidations,
      pinnedCount: this.pinCounts.size,
    };
  }

  private evictToFit(incomingBytes: number, evictedKeys: string[], allowPinned: boolean): void {
    for (const [key, entry] of [...this.entries.entries()]) {
      if (this.currentBytes + incomingBytes <= this.maxBytes && this.entries.size < this.maxEntries) {
        break;
      }
      if (!allowPinned && (this.pinCounts.get(key) ?? 0) > 0) {
        continue;
      }
      this.entries.delete(key);
      this.pinCounts.delete(key);
      this.currentBytes -= entry.byteSize;
      this.evictions += 1;
      evictedKeys.push(key);
    }
  }
}
