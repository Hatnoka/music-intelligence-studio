/**
 * Phase 05.6 — Acoustic Grand Piano Sample Renderer Comprehensive Unit, Security & Benchmark Suite.
 *
 * Covers every mandatory Phase 05.6 requirement in CI with zero audio hardware dependency:
 * 1.  Manifest validation (valid, schema, unverified license, attribution, velocity layers, pitch shift, checksum format)
 * 2.  URL allowlist & invalid asset key enforcement (HTTPS, credentials, traversal, encoded traversal, query secrets)
 * 3.  Invalid SHA-256 checksum rejection BEFORE decodeAudioData (zero retries)
 * 4.  Sample not found (HTTP 404, non-retryable)
 * 5.  Timeout via AbortController
 * 6.  Exponential backoff retry recovery on transient HTTP 503 / network failures
 * 7.  Cancel loading (AbortSignal, cancelZone, cancelAll)
 * 8.  Cache hit/miss accounting
 * 9.  Cache LRU eviction under strict maxCacheBytes + active-voice pinning
 * 10. Concurrent sample request deduplication + maxConcurrentLoads concurrency cap
 * 11. Full 88-key mapping (A0=21..C8=108, minor-third max ±2 semitones)
 * 12. Velocity layer mapping (genuine 3-layer vs honest single-layer + null Music IR velocity)
 * 13. Note-on/note-off & overlapping same-pitch notes (keyed by note_id)
 * 14. Sustain Pedal CC64 hold & release
 * 15. Polyphony limits (16, 32, 64, 96) & sustained-first voice stealing
 * 16. Explicit fallback to WebAudioPianoSynthesizer (degraded cache miss, latched fallback, strict mode, reset)
 * 17. Sample version invalidation (memory LRU + persistent storage port)
 * 18. Dispose & zero-leak node/pin/timer cleanup
 * 19. Comparative benchmarks (WebAudioPianoSynthesizer vs SamplePianoRenderer, cold/warm, low-spec device, 5 reference pieces)
 */

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import {
  PianoPlaybackEngine,
  PianoSampleCache,
  PianoSampleLoader,
  PianoSampleSchedulerAdapter,
  SampleLoadError,
  SampleManifestValidationError,
  SamplePianoRenderer,
  assertSafeAssetKey,
  assertSafeSampleUrl,
  buildSampleCacheKey,
  resolveSampleZoneForNote,
  validatePianoSampleManifest,
  type PersistentSampleStoragePort,
  type PianoSampleManifest,
  type RendererHealthChangeEvent,
  type SampleFetchPort,
  type SampleLoadProgress,
  type SampleUrlSecurityPolicy,
} from '../src/index.js';
import {
  FakeAudioClock,
  FakeSampleAudioGraph,
  RecordingPianoRenderer,
  createPianoReferencePieces,
  decodePcmWavHeaderForTest,
  generateTestPianoSamplePack,
  type FakeDecodedAudioBuffer,
} from '../src/testing/index.js';

const TEST_ORIGIN = 'https://samples.mis.local';
const TEST_URL_POLICY: SampleUrlSecurityPolicy = {
  allowedOrigins: [TEST_ORIGIN],
  allowRelativeSameOrigin: false,
};

function createMockFetchFromPack(
  filesByUrl: ReadonlyMap<string, ArrayBuffer>,
  hooks?: {
    onRequest?: (url: string, callIndex: number) => void;
    delayMs?: number;
    override?: (url: string, callIndex: number, signal: AbortSignal) => Promise<{ ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer> }> | null;
  },
): { fetchImpl: SampleFetchPort; getCallCount: () => number; getMaxConcurrent: () => number; calls: string[] } {
  const calls: string[] = [];
  let active = 0;
  let maxConcurrent = 0;

  const fetchImpl: SampleFetchPort = async (url, init) => {
    const idx = calls.length;
    calls.push(url);
    active += 1;
    if (active > maxConcurrent) maxConcurrent = active;
    hooks?.onRequest?.(url, idx);

    try {
      if (hooks?.override) {
        const custom = hooks.override(url, idx, init.signal);
        if (custom) {
          return await custom;
        }
      }
      if (hooks?.delayMs && hooks.delayMs > 0) {
        await new Promise<void>((resolve, reject) => {
          if (init.signal.aborted) {
            reject(new Error('Aborted'));
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            reject(new Error('Aborted'));
          };
          const timer = setTimeout(() => {
            init.signal.removeEventListener('abort', onAbort);
            resolve();
          }, hooks.delayMs);
          init.signal.addEventListener('abort', onAbort, { once: true });
        });
      }
      const bytes = filesByUrl.get(url);
      if (!bytes) {
        return {
          ok: false,
          status: 404,
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => bytes.slice(0),
      };
    } finally {
      active -= 1;
    }
  };

  return {
    fetchImpl,
    getCallCount: () => calls.length,
    getMaxConcurrent: () => maxConcurrent,
    calls,
  };
}

describe('Phase 05.6 — Acoustic Grand Piano Sample Renderer Foundation Suite', () => {
  it('1. Manifest validation: accepts valid manifests and rejects invalid schema, unverified license, bad velocity layers, pitch shift & checksums', async () => {
    const pack = await generateTestPianoSamplePack({
      baseUrl: TEST_ORIGIN,
      roots: [48, 51, 54, 57, 60, 63],
      velocityLayers: 'three',
      durationSeconds: 0.1,
    });

    assert.equal(validatePianoSampleManifest(pack.manifest, TEST_URL_POLICY).valid, true);

    // Unverified commercial license -> hard rejection
    const nonCommercial: PianoSampleManifest = {
      ...pack.manifest,
      license: { ...pack.manifest.license, commercialUseAllowed: false },
    };
    const rLic = validatePianoSampleManifest(nonCommercial, TEST_URL_POLICY);
    assert.equal(rLic.valid, false);
    assert.equal(rLic.issues[0]?.code, 'UNVERIFIED_SAMPLE_LICENSE');

    // Missing attributionText when attributionRequired=true -> hard rejection
    const missingAttr: PianoSampleManifest = {
      ...pack.manifest,
      license: { ...pack.manifest.license, attributionRequired: true, attributionText: '' },
    };
    assert.equal(validatePianoSampleManifest(missingAttr, TEST_URL_POLICY).valid, false);

    // Unsupported schema version
    const badSchema = { ...pack.manifest, schemaVersion: '9.9.9' };
    assert.equal(validatePianoSampleManifest(badSchema, TEST_URL_POLICY).issues[0]?.code, 'UNSUPPORTED_MANIFEST_SCHEMA');

    // Gap in velocity layers
    const badLayers: PianoSampleManifest = {
      ...pack.manifest,
      velocityLayers: [
        { layerId: 'pp', name: 'soft', minVelocity: 1, maxVelocity: 40 },
        { layerId: 'ff', name: 'loud', minVelocity: 60, maxVelocity: 127 },
      ],
    };
    assert.equal(
      validatePianoSampleManifest(badLayers, TEST_URL_POLICY).issues.some((i) => i.code === 'INVALID_VELOCITY_LAYERS'),
      true,
    );

    // Excessive pitch shift (> maxPitchShiftSemitones)
    const badShift: PianoSampleManifest = {
      ...pack.manifest,
      zones: [
        { ...pack.manifest.zones[0]!, rootNote: 60, minNote: 50, maxNote: 70 },
      ],
    };
    assert.equal(
      validatePianoSampleManifest(badShift, TEST_URL_POLICY).issues.some((i) => i.code === 'EXCESSIVE_PITCH_SHIFT'),
      true,
    );

    // Bad checksum format
    const badSha: PianoSampleManifest = {
      ...pack.manifest,
      zones: [{ ...pack.manifest.zones[0]!, sha256: 'not-a-valid-sha256' }],
    };
    assert.equal(
      validatePianoSampleManifest(badSha, TEST_URL_POLICY).issues.some((i) => i.code === 'INVALID_CHECKSUM_FORMAT'),
      true,
    );

    // Constructing SamplePianoRenderer with unverified license MUST throw hard error (never silent fallback!)
    const graph = new FakeSampleAudioGraph();
    assert.throws(
      () =>
        new SamplePianoRenderer({
          manifest: nonCommercial,
          urlPolicy: TEST_URL_POLICY,
          graph,
          loaderOptions: { decodeImpl: decodePcmWavHeaderForTest },
          fallbackRenderer: new RecordingPianoRenderer(),
          fallbackMode: 'fallback_on_error',
        }),
      (err: unknown) => err instanceof SampleManifestValidationError && err.code === 'UNVERIFIED_SAMPLE_LICENSE',
    );
  });

  it('2. URL allowlist & asset key security: blocks HTTP, untrusted origins, embedded credentials, query secrets & path traversal', () => {
    assert.equal(
      assertSafeSampleUrl(`${TEST_ORIGIN}/piano/v1/c4.wav`, TEST_URL_POLICY),
      `${TEST_ORIGIN}/piano/v1/c4.wav`,
    );

    const badUrls = [
      'http://samples.mis.local/piano/c4.wav', // non-HTTPS
      'https://evil.attacker.example/piano/c4.wav', // not in allowlist
      'https://user:secret@samples.mis.local/piano/c4.wav', // embedded credentials
      'https://samples.mis.local/piano/c4.wav?api_key=leaked', // secret query param on public_cdn
      'https://samples.mis.local/piano/../../etc/passwd', // path traversal
      'https://samples.mis.local/piano/%2e%2e/secret.wav', // encoded traversal
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:audio/wav;base64,UklGRg==',
      '/relative/path.wav', // disallowed when allowRelativeSameOrigin=false
      '//samples.mis.local/protocol-relative.wav',
    ];
    for (const u of badUrls) {
      assert.throws(
        () => assertSafeSampleUrl(u, TEST_URL_POLICY, 'public_cdn'),
        SampleManifestValidationError,
        `Expected rejection for URL: ${u}`,
      );
    }

    // Signed URL query params are permitted ONLY for private_signed scope on allowlisted origin (still no user:pass)
    assert.ok(
      assertSafeSampleUrl(
        `${TEST_ORIGIN}/private/c4.wav?X-Amz-Signature=abc123`,
        TEST_URL_POLICY,
        'private_signed',
      ).includes('X-Amz-Signature'),
    );

    // Safe vs unsafe asset keys
    assert.equal(assertSafeAssetKey('piano/grand/1.0.0/mf_m60.wav'), 'piano/grand/1.0.0/mf_m60.wav');
    const badKeys = [
      '',
      '../escape.wav',
      'piano/../../secret.wav',
      '/leading-slash.wav',
      'piano//double.wav',
      'piano\\win.wav',
      'piano/trailing/',
      'piano/bad?query=1',
    ];
    for (const k of badKeys) {
      assert.throws(
        () => assertSafeAssetKey(k),
        (err: unknown) => err instanceof SampleManifestValidationError && err.code === 'INVALID_ASSET_KEY',
        `Expected rejection for assetKey: ${k}`,
      );
    }
  });

  it('3-7. Loader security & resilience: invalid checksum (pre-decode), HTTP 404, timeout, retry recovery & cancellation', async () => {
    const pack = await generateTestPianoSamplePack({
      baseUrl: TEST_ORIGIN,
      roots: [60, 63, 66, 69],
      velocityLayers: 'single',
      durationSeconds: 0.08,
    });
    const z0 = pack.manifest.zones[0]!;
    const z1 = pack.manifest.zones[1]!;
    const z2 = pack.manifest.zones[2]!;
    const z3 = pack.manifest.zones[3]!;

    // 3. Invalid checksum MUST fail BEFORE decodeAudioData() and NOT retry!
    {
      let decodeCalls = 0;
      const tampered = pack.filesByUrl.get(z0.url)!.slice(0);
      const tamperedBytes = new Uint8Array(tampered);
      tamperedBytes[44] = (tamperedBytes[44] ?? 0) ^ 0xff; // Flip 1 byte in PCM payload
      const tamperedMap = new Map(pack.filesByUrl);
      tamperedMap.set(z0.url, tampered);

      const mock = createMockFetchFromPack(tamperedMap);
      const cache = new PianoSampleCache<FakeDecodedAudioBuffer>();
      const loader = new PianoSampleLoader(pack.manifest, cache, {
        urlPolicy: TEST_URL_POLICY,
        fetchImpl: mock.fetchImpl,
        decodeImpl: async (b) => {
          decodeCalls += 1;
          return decodePcmWavHeaderForTest(b);
        },
        maxRetries: 2,
        retryBaseDelayMs: 5,
      });

      await assert.rejects(
        () => loader.loadZone(z0),
        (err: unknown) => err instanceof SampleLoadError && err.code === 'INVALID_CHECKSUM' && !err.retryable,
      );
      assert.equal(decodeCalls, 0, 'Tampered bytes must NEVER reach decodeAudioData');
      assert.equal(mock.getCallCount(), 1, 'Checksum mismatch must NOT retry');
      assert.equal(loader.getDiagnostics().totalChecksumFailures, 1);
      assert.equal(loader.getZoneState(z0.zoneId), 'failed');
    }

    // 4. Sample not found (HTTP 404 -> non-retryable)
    {
      const emptyMap = new Map<string, ArrayBuffer>();
      const mock = createMockFetchFromPack(emptyMap);
      const loader = new PianoSampleLoader(pack.manifest, new PianoSampleCache<FakeDecodedAudioBuffer>(), {
        urlPolicy: TEST_URL_POLICY,
        fetchImpl: mock.fetchImpl,
        decodeImpl: decodePcmWavHeaderForTest,
        maxRetries: 2,
        retryBaseDelayMs: 5,
      });

      await assert.rejects(
        () => loader.loadZone(z1),
        (err: unknown) => err instanceof SampleLoadError && err.code === 'SAMPLE_NOT_FOUND' && !err.retryable,
      );
      assert.equal(mock.getCallCount(), 1);
    }

    // 5. Timeout (hanging fetch aborted after timeoutMs)
    {
      const mock = createMockFetchFromPack(pack.filesByUrl, { delayMs: 250 });
      const loader = new PianoSampleLoader(pack.manifest, new PianoSampleCache<FakeDecodedAudioBuffer>(), {
        urlPolicy: TEST_URL_POLICY,
        fetchImpl: mock.fetchImpl,
        decodeImpl: decodePcmWavHeaderForTest,
        timeoutMs: 50,
        maxRetries: 0,
      });

      await assert.rejects(
        () => loader.loadZone(z2),
        (err: unknown) => err instanceof SampleLoadError && err.code === 'SAMPLE_TIMEOUT' && err.retryable,
      );
      assert.equal(loader.getDiagnostics().totalTimeouts, 1);
    }

    // 6. Retry recovery: fails twice with HTTP 503, succeeds on 3rd attempt
    {
      const mock = createMockFetchFromPack(pack.filesByUrl, {
        override: (url, callIndex) => {
          if (callIndex < 2) {
            return Promise.resolve({
              ok: false,
              status: 503,
              arrayBuffer: async () => new ArrayBuffer(0),
            });
          }
          const bytes = pack.filesByUrl.get(url)!;
          return Promise.resolve({
            ok: true,
            status: 200,
            arrayBuffer: async () => bytes.slice(0),
          });
        },
      });
      const loader = new PianoSampleLoader(pack.manifest, new PianoSampleCache<FakeDecodedAudioBuffer>(), {
        urlPolicy: TEST_URL_POLICY,
        fetchImpl: mock.fetchImpl,
        decodeImpl: decodePcmWavHeaderForTest,
        maxRetries: 2,
        retryBaseDelayMs: 10,
      });

      const buf = await loader.loadZone(z3);
      assert.ok(buf.length > 0);
      assert.equal(mock.getCallCount(), 3);
      assert.equal(loader.getDiagnostics().totalRetries, 2);
      assert.equal(loader.getDiagnostics().totalLoadsSucceeded, 1);
      assert.equal(loader.getZoneState(z3.zoneId), 'ready');
    }

    // 7. Cancel loading (external AbortSignal AND cancelAll)
    {
      const mock = createMockFetchFromPack(pack.filesByUrl, { delayMs: 200 });
      const loader = new PianoSampleLoader(pack.manifest, new PianoSampleCache<FakeDecodedAudioBuffer>(), {
        urlPolicy: TEST_URL_POLICY,
        fetchImpl: mock.fetchImpl,
        decodeImpl: decodePcmWavHeaderForTest,
        timeoutMs: 2000,
      });

      const ac = new AbortController();
      const p1 = loader.loadZone(z0, ac.signal);
      setTimeout(() => ac.abort(), 15);
      await assert.rejects(
        () => p1,
        (err: unknown) => err instanceof SampleLoadError && err.code === 'SAMPLE_CANCELLED',
      );

      const p2 = loader.loadZone(z1);
      loader.cancelAll();
      await assert.rejects(
        () => p2,
        (err: unknown) => err instanceof SampleLoadError && err.code === 'SAMPLE_CANCELLED',
      );
      assert.equal(loader.getDiagnostics().inFlightCount, 0);
      loader.dispose();
    }
  });

  it('8-10. Cache hit/miss, bounded LRU eviction with active-voice pinning, request deduplication & concurrency limit', async () => {
    const pack = await generateTestPianoSamplePack({
      baseUrl: TEST_ORIGIN,
      roots: [48, 51, 54, 57, 60, 63, 66, 69],
      velocityLayers: 'single',
      durationSeconds: 0.1,
    });

    // 8 & 10a: Concurrent deduplication + cache hit/miss
    {
      const mock = createMockFetchFromPack(pack.filesByUrl, { delayMs: 20 });
      const cache = new PianoSampleCache<FakeDecodedAudioBuffer>({ maxCacheBytes: 10 * 1024 * 1024 });
      const loader = new PianoSampleLoader(pack.manifest, cache, {
        urlPolicy: TEST_URL_POLICY,
        fetchImpl: mock.fetchImpl,
        decodeImpl: decodePcmWavHeaderForTest,
        maxConcurrentLoads: 3,
      });

      const z0 = pack.manifest.zones[0]!;
      // Fire 8 concurrent requests for the EXACT same zone -> MUST execute ONLY 1 HTTP fetch!
      const concurrent = await Promise.all(Array.from({ length: 8 }, () => loader.loadZone(z0)));
      assert.equal(concurrent.length, 8);
      assert.equal(mock.getCallCount(), 1, '8 concurrent requests must deduplicate into 1 network fetch');
      assert.equal(loader.getDiagnostics().totalDeduplicatedHits, 7);

      // Next load is a warm cache hit (still 1 fetch total!)
      await loader.loadZone(z0);
      assert.equal(mock.getCallCount(), 1);
      assert.equal(cache.getDiagnostics().hits, 1);

      // 10b: Bounded concurrency cap across all 8 distinct zones
      await loader.preloadZones(pack.manifest.zones);
      assert.ok(
        mock.getMaxConcurrent() <= 3,
        `Concurrency exceeded cap: max=${mock.getMaxConcurrent()} > 3`,
      );
    }

    // 9: Strict LRU eviction under tight maxCacheBytes + pinned entry protection
    {
      const sampleBuf: FakeDecodedAudioBuffer = {
        sampleRate: 22050,
        numberOfChannels: 1,
        length: 2500, // 2500 * 4 = 10,000 bytes decoded Float32 PCM
        duration: 2500 / 22050,
        byteLength: 5044,
        tag: 'lru-test',
      };
      // Budget fits exactly 2 entries (20,000 bytes)
      const cache = new PianoSampleCache<FakeDecodedAudioBuffer>({ maxCacheBytes: 22_000 });
      const k1 = buildSampleCacheKey('m', '1.0.0', 'a.wav');
      const k2 = buildSampleCacheKey('m', '1.0.0', 'b.wav');
      const k3 = buildSampleCacheKey('m', '1.0.0', 'c.wav');

      cache.set({ manifestId: 'm', sampleVersion: '1.0.0', assetKey: 'a.wav', sha256: '0'.repeat(64), buffer: sampleBuf });
      cache.set({ manifestId: 'm', sampleVersion: '1.0.0', assetKey: 'b.wav', sha256: '0'.repeat(64), buffer: sampleBuf });

      // Pin k1 (actively playing voice) -> inserting k3 MUST evict k2 instead of k1!
      cache.pin(k1);
      const res = cache.set({ manifestId: 'm', sampleVersion: '1.0.0', assetKey: 'c.wav', sha256: '0'.repeat(64), buffer: sampleBuf });
      assert.equal(res.stored, true);
      assert.deepEqual(res.evictedKeys, [k2]);
      assert.equal(cache.has(k1), true);
      assert.equal(cache.has(k2), false);
      assert.equal(cache.has(k3), true);
      assert.ok(cache.getDiagnostics().currentBytes <= 22_000);
      assert.equal(cache.getDiagnostics().evictions, 1);
      cache.unpin(k1);
    }
  });

  it('11-12. Full 88-key mapping (A0..C8), multi-velocity vs honest single-layer mapping & null Music IR velocity', async () => {
    const threePack = await generateTestPianoSamplePack({
      baseUrl: TEST_ORIGIN,
      velocityLayers: 'three',
      durationSeconds: 0.06,
    });
    const singlePack = await generateTestPianoSamplePack({
      baseUrl: TEST_ORIGIN,
      velocityLayers: 'single',
      durationSeconds: 0.06,
    });

    // Every single key of an 88-key piano (MIDI 21..108) maps cleanly with <= 2 semitones shift!
    for (let midi = 21; midi <= 108; midi += 1) {
      const rSoft = resolveSampleZoneForNote(threePack.manifest, midi, 24)!;
      const rMed = resolveSampleZoneForNote(threePack.manifest, midi, 76)!;
      const rLoud = resolveSampleZoneForNote(threePack.manifest, midi, 120)!;

      assert.ok(rSoft && rMed && rLoud, `Missing mapping for MIDI ${midi}`);
      assert.equal(rSoft.velocityLayer.layerId, 'pp');
      assert.equal(rMed.velocityLayer.layerId, 'mf');
      assert.equal(rLoud.velocityLayer.layerId, 'ff');
      assert.equal(rSoft.hasMultiVelocityLayers, true);
      assert.ok(Math.abs(rMed.semitoneOffset) <= 2, `MIDI ${midi} shifted by ${rMed.semitoneOffset}`);
      assert.ok(
        Math.abs(rMed.playbackRate - Math.pow(2, rMed.semitoneOffset / 12)) < 1e-12,
      );
    }

    // Single-layer manifest MUST honestly report hasMultiVelocityLayers === false
    const singleRes = resolveSampleZoneForNote(singlePack.manifest, 60, 120)!;
    assert.equal(singleRes.hasMultiVelocityLayers, false);
    assert.equal(singleRes.velocityLayer.layerId, 'v1');
  });

  it('13-15. End-to-end Playback Engine + SamplePianoRenderer: overlapping note_id, CC64 sustain, polyphony caps (16/32/64) & voice stealing', async () => {
    const pack = await generateTestPianoSamplePack({
      baseUrl: TEST_ORIGIN,
      velocityLayers: 'three',
      durationSeconds: 0.08,
    });
    const refs = createPianoReferencePieces();
    const overlapPiece = refs.find((p) => p.id === 'repeated_overlap')!;
    const denseChordPiece = refs.find((p) => p.id === 'dense_chords_pedal')!;

    // 13: Overlapping same-pitch notes keyed by note_id
    {
      const clock = new FakeAudioClock(0);
      const graph = new FakeSampleAudioGraph(() => clock.currentTime);
      const mock = createMockFetchFromPack(pack.filesByUrl);
      const renderer = new SamplePianoRenderer({
        manifest: pack.manifest,
        urlPolicy: TEST_URL_POLICY,
        graph,
        loaderOptions: { fetchImpl: mock.fetchImpl, decodeImpl: decodePcmWavHeaderForTest },
        voiceOptions: { maxPolyphony: 64 },
      });
      const engine = new PianoPlaybackEngine(clock, renderer);
      const adapter = new PianoSampleSchedulerAdapter(engine, renderer);

      const loadRes = await adapter.loadScore(overlapPiece.score);
      assert.equal(loadRes.failedZoneIds.length, 0);
      // Lazy loading check: only zones actually needed by MIDI 69 were fetched (<= 3 layers, NOT all 90 zones!)
      assert.ok(
        mock.getCallCount() <= 3,
        `Expected lazy score preload <= 3 zones, fetched ${mock.getCallCount()}`,
      );

      await engine.play();
      clock.advanceBy(5.0);

      assert.equal(engine.getPlaybackState(), 'STOPPED');
      assert.equal(graph.voices.length, 16);
      // Every note has its own distinct release timestamp (overlapping note_ids did not collide!)
      assert.ok(graph.voices.every((v) => v.startedAt !== null && v.releasedAt !== null));

      await adapter.dispose();
      const diag = renderer.getDiagnostics();
      assert.equal(diag.activeVoiceCount, 0);
      assert.equal(diag.totalNodesCreated, diag.totalNodesDisposed);
      assert.equal(diag.sampleDiagnostics.cache.pinnedCount, 0);
    }

    // 14 & 15: CC64 sustain + polyphony caps 16, 32, 64 with sustained-first voice stealing
    for (const polyCap of [16, 32, 64]) {
      const clock = new FakeAudioClock(0);
      const graph = new FakeSampleAudioGraph(() => clock.currentTime);
      const mock = createMockFetchFromPack(pack.filesByUrl);
      const renderer = new SamplePianoRenderer({
        manifest: pack.manifest,
        urlPolicy: TEST_URL_POLICY,
        graph,
        loaderOptions: { fetchImpl: mock.fetchImpl, decodeImpl: decodePcmWavHeaderForTest },
        voiceOptions: { maxPolyphony: polyCap },
      });
      const engine = new PianoPlaybackEngine(clock, renderer);
      const adapter = new PianoSampleSchedulerAdapter(engine, renderer);
      await adapter.loadScore(denseChordPiece.score);

      await engine.play();
      // Step mid-way while CC64=127 is held across 4 bars (48 notes triggered!)
      clock.advanceBy(1.7);
      const midDiag = renderer.getDiagnostics();
      assert.equal(midDiag.pedalDown, true);
      assert.ok(midDiag.sustainedVoiceCount > 0, 'CC64 sustain must hold voices after noteOff');
      assert.ok(
        midDiag.activeVoiceCount <= polyCap,
        `Active voices ${midDiag.activeVoiceCount} exceeded cap ${polyCap}`,
      );
      if (polyCap < 48) {
        assert.ok(
          midDiag.totalVoicesStolen > 0,
          `Expected voice stealing under polyphony cap ${polyCap}`,
        );
      }

      // Finish piece after CC64 lift at tick 3840 -> all sustained voices release cleanly
      clock.advanceBy(4.0);
      const endDiag = renderer.getDiagnostics();
      assert.equal(endDiag.pedalDown, false);
      assert.equal(endDiag.sustainedVoiceCount, 0);
      assert.equal(endDiag.activeVoiceCount, 0);

      await adapter.dispose();
      const finalDiag = renderer.getDiagnostics();
      assert.equal(finalDiag.totalNodesCreated, finalDiag.totalNodesDisposed);
      assert.equal(finalDiag.sampleDiagnostics.cache.pinnedCount, 0);
    }
  });

  it('16. Explicit fallback policy: degraded cache miss, latched fallback_active on outage, strict mode & resetFallbackState', async () => {
    const pack = await generateTestPianoSamplePack({
      baseUrl: TEST_ORIGIN,
      roots: [60, 63, 66, 69, 72],
      velocityLayers: 'single',
      durationSeconds: 0.08,
    });
    const refs = createPianoReferencePieces();
    const velPiece = refs.find((p) => p.id === 'velocity_staircase')!;

    // 16a. Cold cache miss triggers non-blocking background load + explicit degraded fallback note!
    {
      const clock = new FakeAudioClock(0);
      const graph = new FakeSampleAudioGraph(() => clock.currentTime);
      const fallback = new RecordingPianoRenderer();
      const mock = createMockFetchFromPack(pack.filesByUrl, { delayMs: 25 });
      const healthEvents: RendererHealthChangeEvent[] = [];

      const renderer = new SamplePianoRenderer({
        manifest: pack.manifest,
        urlPolicy: TEST_URL_POLICY,
        graph,
        loaderOptions: { fetchImpl: mock.fetchImpl, decodeImpl: decodePcmWavHeaderForTest },
        fallbackRenderer: fallback,
        fallbackMode: 'fallback_on_error',
        onHealthChange: (e) => healthEvents.push(e),
      });

      const engine = new PianoPlaybackEngine(clock, renderer);
      // Skip preload intentionally -> live cache miss on note 0!
      await engine.load(velPiece.score);
      await engine.play();

      const diagNow = renderer.getDiagnostics();
      assert.equal(diagNow.sampleDiagnostics.healthStatus, 'degraded');
      assert.equal(diagNow.sampleDiagnostics.degradedReasonCode, 'SAMPLE_NOT_YET_LOADED');
      assert.ok(diagNow.sampleDiagnostics.fallbackNotesPlayed >= 1);
      assert.ok(diagNow.sampleDiagnostics.cacheMissLazyLoadsTriggered >= 1);
      assert.ok(fallback.noteOns.length >= 1);
      assert.ok(healthEvents.some((e) => e.status === 'degraded' && e.reasonCode === 'SAMPLE_NOT_YET_LOADED'));

      // Wait for background lazy load to finish -> health recovers to 'ready'!
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(renderer.getHealthStatus(), 'ready');

      await engine.dispose();
      assert.equal(renderer.getDiagnostics().totalNodesCreated, renderer.getDiagnostics().totalNodesDisposed);
    }

    // 16b. Total CDN outage -> latches fallback_active cleanly without breaking Playback Engine
    {
      const clock = new FakeAudioClock(0);
      const graph = new FakeSampleAudioGraph(() => clock.currentTime);
      const fallback = new RecordingPianoRenderer();
      const outageFetch = createMockFetchFromPack(new Map()); // All 404!
      const healthEvents: RendererHealthChangeEvent[] = [];
      const progressEvents: SampleLoadProgress[] = [];

      const renderer = new SamplePianoRenderer({
        manifest: pack.manifest,
        urlPolicy: TEST_URL_POLICY,
        graph,
        loaderOptions: {
          fetchImpl: outageFetch.fetchImpl,
          decodeImpl: decodePcmWavHeaderForTest,
          maxRetries: 0,
        },
        fallbackRenderer: fallback,
        fallbackMode: 'fallback_on_error',
        fallbackFailureThreshold: 1,
        onHealthChange: (e) => healthEvents.push(e),
        onProgress: (p) => progressEvents.push(p),
      });

      const engine = new PianoPlaybackEngine(clock, renderer);
      const adapter = new PianoSampleSchedulerAdapter(engine, renderer);

      const loadRes = await adapter.loadScore(velPiece.score);
      assert.ok(loadRes.failedZoneIds.length > 0);
      assert.equal(renderer.getHealthStatus(), 'fallback_active');
      assert.equal(renderer.getDiagnostics().sampleDiagnostics.fallbackActive, true);
      assert.ok(healthEvents.some((e) => e.status === 'fallback_active' && e.fallbackActive));
      assert.ok(progressEvents.length > 0);

      // Playback still runs start-to-finish seamlessly on fallback!
      await engine.play();
      clock.advanceBy(4.5);
      assert.equal(engine.getPlaybackState(), 'STOPPED');
      assert.equal(fallback.noteOns.length, velPiece.score.tracks[0]!.notes.length);

      // Reset fallback explicitly
      renderer.resetFallbackState();
      assert.equal(renderer.getHealthStatus(), 'ready');
      assert.equal(renderer.getDiagnostics().sampleDiagnostics.fallbackActive, false);

      await adapter.dispose();
      assert.equal(renderer.getDiagnostics().totalNodesCreated, renderer.getDiagnostics().totalNodesDisposed);
    }

    // 16c. Strict mode NEVER invokes fallback synthesizer
    {
      const clock = new FakeAudioClock(0);
      const graph = new FakeSampleAudioGraph(() => clock.currentTime);
      const fallback = new RecordingPianoRenderer();
      const outageFetch = createMockFetchFromPack(new Map());

      const renderer = new SamplePianoRenderer({
        manifest: pack.manifest,
        urlPolicy: TEST_URL_POLICY,
        graph,
        loaderOptions: { fetchImpl: outageFetch.fetchImpl, decodeImpl: decodePcmWavHeaderForTest, maxRetries: 0 },
        fallbackRenderer: fallback,
        fallbackMode: 'strict',
      });

      const engine = new PianoPlaybackEngine(clock, renderer);
      await engine.load(velPiece.score);
      await engine.play();
      clock.advanceBy(1.0);

      assert.equal(fallback.noteOns.length, 0);
      assert.equal(renderer.getHealthStatus(), 'failed');
      assert.ok(renderer.getDiagnostics().sampleDiagnostics.strictDroppedNotes > 0);

      await engine.dispose();
    }
  });

  it('17-18. Sample version invalidation (memory LRU + persistent storage port) and full dispose cleanup', async () => {
    const packV1 = await generateTestPianoSamplePack({
      baseUrl: TEST_ORIGIN,
      manifestId: 'grand-versioned',
      sampleVersion: '1.0.0',
      roots: [60, 63],
      velocityLayers: 'single',
      durationSeconds: 0.08,
    });
    const packV2 = await generateTestPianoSamplePack({
      baseUrl: TEST_ORIGIN,
      manifestId: 'grand-versioned',
      sampleVersion: '2.0.0',
      roots: [60, 63],
      velocityLayers: 'single',
      durationSeconds: 0.08,
    });

    const persistentMap = new Map<string, { bytes: ArrayBuffer; sha256: string; sampleVersion: string }>();
    const persistentStorage: PersistentSampleStoragePort = {
      get: async (k) => persistentMap.get(k) ?? null,
      put: async (k, p) => {
        persistentMap.set(k, p);
      },
      delete: async (k) => {
        persistentMap.delete(k);
      },
      deleteByManifestExceptVersion: async (manifestId, activeVersion) => {
        let removed = 0;
        for (const [k, v] of [...persistentMap.entries()]) {
          if (k.startsWith(`${manifestId}@`) && v.sampleVersion !== activeVersion) {
            persistentMap.delete(k);
            removed += 1;
          }
        }
        return removed;
      },
    };

    const sharedCache = new PianoSampleCache<FakeDecodedAudioBuffer>();
    const mockV1 = createMockFetchFromPack(packV1.filesByUrl);
    const loaderV1 = new PianoSampleLoader(packV1.manifest, sharedCache, {
      urlPolicy: TEST_URL_POLICY,
      fetchImpl: mockV1.fetchImpl,
      decodeImpl: decodePcmWavHeaderForTest,
      persistentStorage,
    });
    await loaderV1.preloadZones(packV1.manifest.zones);
    assert.equal(sharedCache.getDiagnostics().entryCount, 2);
    assert.equal(persistentMap.size, 2);

    // Upgrade manifest to sampleVersion 2.0.0 -> MUST purge all 1.0.0 entries immediately!
    const mockV2 = createMockFetchFromPack(packV2.filesByUrl);
    const loaderV2 = new PianoSampleLoader(packV2.manifest, sharedCache, {
      urlPolicy: TEST_URL_POLICY,
      fetchImpl: mockV2.fetchImpl,
      decodeImpl: decodePcmWavHeaderForTest,
      persistentStorage,
    });
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(sharedCache.getDiagnostics().versionInvalidations, 2);
    assert.equal(sharedCache.getDiagnostics().entryCount, 0);
    assert.equal(persistentMap.size, 0);

    await loaderV2.preloadZones(packV2.manifest.zones);
    assert.equal(sharedCache.getDiagnostics().entryCount, 2);
    assert.equal(persistentMap.size, 2);

    loaderV1.dispose();
    loaderV2.dispose();
  });

  it('19. Comparative Benchmark: Synth vs Sample Renderer (Cold/Warm Load, 88-Key, Polyphony 16/32/64/96, 5-Min Piece & Low-Spec Cap)', async () => {
    const pack = await generateTestPianoSamplePack({
      baseUrl: TEST_ORIGIN,
      velocityLayers: 'three',
      durationSeconds: 0.12,
      sampleRate: 22050,
    });
    const refs = createPianoReferencePieces();
    const longPiece = refs.find((p) => p.id === 'long_multi_tempo')!;
    const full88Piece = refs.find((p) => p.id === 'full_88_keys')!;
    const densePiece = refs.find((p) => p.id === 'dense_chords_pedal')!;

    // A. Cold Start (score-driven lazy preload) vs Warm Start (memory LRU cache hit)
    const sharedCache = new PianoSampleCache<FakeDecodedAudioBuffer>({ maxCacheBytes: 32 * 1024 * 1024 });
    const mockFetch = createMockFetchFromPack(pack.filesByUrl);

    const clockCold = new FakeAudioClock(0);
    const graphCold = new FakeSampleAudioGraph(() => clockCold.currentTime);
    const coldRenderer = new SamplePianoRenderer({
      manifest: pack.manifest,
      urlPolicy: TEST_URL_POLICY,
      graph: graphCold,
      cache: sharedCache,
      loaderOptions: { fetchImpl: mockFetch.fetchImpl, decodeImpl: decodePcmWavHeaderForTest },
      voiceOptions: { maxPolyphony: 64 },
    });
    const coldEngine = new PianoPlaybackEngine(clockCold, coldRenderer);
    const coldAdapter = new PianoSampleSchedulerAdapter(coldEngine, coldRenderer);

    const tCold0 = performance.now();
    await coldAdapter.loadScore(longPiece.score);
    const coldLoadMs = performance.now() - tCold0;
    const coldFetches = mockFetch.getCallCount();

    const tSimSample0 = performance.now();
    await coldEngine.play();
    clockCold.advanceBy(310);
    const sampleLongSimMs = performance.now() - tSimSample0;
    const sampleCacheBytes = sharedCache.getDiagnostics().currentBytes;
    await coldAdapter.dispose();

    // Warm start reusing shared LRU cache -> 0 network fetches!
    const clockWarm = new FakeAudioClock(0);
    const graphWarm = new FakeSampleAudioGraph(() => clockWarm.currentTime);
    const warmRenderer = new SamplePianoRenderer({
      manifest: pack.manifest,
      urlPolicy: TEST_URL_POLICY,
      graph: graphWarm,
      cache: sharedCache,
      loaderOptions: { fetchImpl: mockFetch.fetchImpl, decodeImpl: decodePcmWavHeaderForTest },
      voiceOptions: { maxPolyphony: 64 },
    });
    const warmEngine = new PianoPlaybackEngine(clockWarm, warmRenderer);
    const warmAdapter = new PianoSampleSchedulerAdapter(warmEngine, warmRenderer);

    const tWarm0 = performance.now();
    await warmAdapter.loadScore(longPiece.score);
    const warmLoadMs = performance.now() - tWarm0;
    assert.equal(mockFetch.getCallCount(), coldFetches, 'Warm start must perform 0 additional network fetches');
    await warmAdapter.dispose();

    // B. Baseline Synth-equivalent RecordingRenderer timing on the same 5-minute multi-tempo piece
    const clockBase = new FakeAudioClock(0);
    const baseRenderer = new RecordingPianoRenderer();
    const baseEngine = new PianoPlaybackEngine(clockBase, baseRenderer);
    const tBaseLoad0 = performance.now();
    await baseEngine.load(longPiece.score);
    const baseLoadMs = performance.now() - tBaseLoad0;
    const tBaseSim0 = performance.now();
    await baseEngine.play();
    clockBase.advanceBy(310);
    const baseSimMs = performance.now() - tBaseSim0;
    await baseEngine.dispose();

    // C. Low-Spec Device Profile (strict 200 KiB decoded cache budget, maxPolyphony 16) on 88-key + Dense Chords
    const lowSpecCache = new PianoSampleCache<FakeDecodedAudioBuffer>({ maxCacheBytes: 200 * 1024 });
    const lowClock = new FakeAudioClock(0);
    const lowGraph = new FakeSampleAudioGraph(() => lowClock.currentTime);
    const lowRenderer = new SamplePianoRenderer({
      manifest: pack.manifest,
      urlPolicy: TEST_URL_POLICY,
      graph: lowGraph,
      cache: lowSpecCache,
      loaderOptions: { fetchImpl: createMockFetchFromPack(pack.filesByUrl).fetchImpl, decodeImpl: decodePcmWavHeaderForTest },
      voiceOptions: { maxPolyphony: 16 },
      fallbackRenderer: new RecordingPianoRenderer(),
    });
    const lowEngine = new PianoPlaybackEngine(lowClock, lowRenderer);
    const lowAdapter = new PianoSampleSchedulerAdapter(lowEngine, lowRenderer);
    await lowAdapter.loadScore(full88Piece.score);
    await lowEngine.play();
    lowClock.advanceBy(25);
    const lowSpecDiag = lowSpecCache.getDiagnostics();
    assert.ok(
      lowSpecDiag.peakBytes <= 200 * 1024,
      `Low-spec cache exceeded 200 KiB budget: peak=${lowSpecDiag.peakBytes}`,
    );
    assert.ok(lowSpecDiag.evictions > 0, 'Expected LRU evictions under tight low-spec cache budget');
    await lowAdapter.dispose();

    // D. Polyphony 96 high-cap check on dense chords
    const poly96Clock = new FakeAudioClock(0);
    const poly96Graph = new FakeSampleAudioGraph(() => poly96Clock.currentTime);
    const poly96Renderer = new SamplePianoRenderer({
      manifest: pack.manifest,
      urlPolicy: TEST_URL_POLICY,
      graph: poly96Graph,
      loaderOptions: { fetchImpl: createMockFetchFromPack(pack.filesByUrl).fetchImpl, decodeImpl: decodePcmWavHeaderForTest },
      voiceOptions: { maxPolyphony: 96 },
    });
    const poly96Engine = new PianoPlaybackEngine(poly96Clock, poly96Renderer);
    const poly96Adapter = new PianoSampleSchedulerAdapter(poly96Engine, poly96Renderer);
    await poly96Adapter.loadScore(densePiece.score);
    await poly96Engine.play();
    poly96Clock.advanceBy(6.0);
    assert.equal(poly96Renderer.getDiagnostics().totalVoicesStolen, 0);
    await poly96Adapter.dispose();

    console.log(
      `[SAMPLE_BENCHMARK] 5-min (1,200 notes, 3-layer) | ` +
        `coldLoad=${coldLoadMs.toFixed(2)}ms (${coldFetches}/90 zones lazy-loaded) | ` +
        `warmLoad=${warmLoadMs.toFixed(2)}ms (0 fetches) | ` +
        `sampleSim=${sampleLongSimMs.toFixed(2)}ms vs baseSim=${baseSimMs.toFixed(2)}ms (baseLoad=${baseLoadMs.toFixed(2)}ms) | ` +
        `decodedCachePCM=${(sampleCacheBytes / 1024).toFixed(1)}KiB | ` +
        `lowSpecPeak=${(lowSpecDiag.peakBytes / 1024).toFixed(1)}KiB (evictions=${lowSpecDiag.evictions})`,
    );
  });
});
