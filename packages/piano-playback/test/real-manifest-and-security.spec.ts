/**
 * Phase 05.7 — Real Salamander Manifest Integrity, Dual-Codec Selection &
 * Section 10 Security / Reliability Verification Suite (CI-Safe, Zero Network).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  PianoPlaybackEngine,
  PianoSampleCache,
  PianoSampleLoader,
  PianoSampleSchedulerAdapter,
  SampleLoadError,
  SampleManifestValidationError,
  SamplePianoRenderer,
  assertValidPianoSampleManifest,
  bindManifestToCdnOrigin,
  detectBrowserAudioCodecCapabilities,
  resolveSampleZoneForNote,
  selectCompatibleSampleManifest,
  validatePianoSampleManifest,
  type PersistentSampleStoragePort,
  type PianoSampleManifest,
  type SampleFetchPort,
  type SampleUrlSecurityPolicy,
} from '../src/index.js';
import {
  FakeAudioClock,
  FakeSampleAudioGraph,
  RecordingPianoRenderer,
  createAcousticListeningReferencePieces,
  decodePcmWavHeaderForTest,
  generateTestPianoSamplePack,
  type FakeDecodedAudioBuffer,
} from '../src/testing/index.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
// Works from both src/test and dist-test/test
const MANIFEST_DIR = resolve(__dirname, __dirname.includes('dist-test') ? '../../manifests' : '../manifests');

const PROD_CDN_ORIGIN = 'https://cdn.musicintelligencestudio.com';
const PROD_POLICY: SampleUrlSecurityPolicy = {
  allowedOrigins: [PROD_CDN_ORIGIN],
  allowRelativeSameOrigin: false,
};

function loadCommittedManifest(fileName: string): PianoSampleManifest {
  const raw = readFileSync(resolve(MANIFEST_DIR, fileName), 'utf8');
  return JSON.parse(raw) as PianoSampleManifest;
}

describe('Phase 05.7 — Real Salamander Manifests, Codec Selection & Section 10 Security Suite', () => {
  it('1. Validates committed real Salamander Grand Piano V3 Opus & AAC manifests (all 88 keys, 3 layers, CC-BY-3.0)', () => {
    const opus = loadCommittedManifest('salamander-grand-v3-web-3layer.opus.manifest.json');
    const aac = loadCommittedManifest('salamander-grand-v3-web-3layer.aac.manifest.json');

    for (const [label, manifest, expectedFormat] of [
      ['opus', opus, 'audio/ogg'],
      ['aac', aac, 'audio/mp4'],
    ] as const) {
      assertValidPianoSampleManifest(manifest, PROD_POLICY);
      assert.equal(manifest.zones.length, 90, `${label}: expected 30 roots × 3 layers = 90 zones`);
      assert.equal(manifest.velocityLayers.length, 3);
      assert.equal(manifest.defaults.format, expectedFormat);
      assert.equal(manifest.defaults.sampleRate, 48000);
      assert.equal(manifest.defaults.maxPitchShiftSemitones, 2);
      assert.equal(manifest.license.spdxId, 'CC-BY-3.0');
      assert.equal(manifest.license.author, 'Alexander Holm');
      assert.equal(manifest.license.commercialUseAllowed, true);
      assert.equal(manifest.license.attributionRequired, true);
      assert.ok(manifest.license.attributionText?.includes('Alexander Holm'));
      assert.ok(manifest.license.attributionText?.includes('creativecommons.org/licenses/by/3.0'));

      // Verify ZERO gaps & ZERO overlaps across all 88 piano keys (21..108) for every velocity layer
      for (const layer of manifest.velocityLayers) {
        const coveredPitches = new Set<number>();
        const layerZones = manifest.zones.filter((z) => z.velocityLayerId === layer.layerId);
        assert.equal(layerZones.length, 30);
        for (const z of layerZones) {
          for (let p = z.minNote; p <= z.maxNote; p += 1) {
            assert.equal(
              coveredPitches.has(p),
              false,
              `${label}/${layer.layerId}: overlapping zone coverage on MIDI ${p}`,
            );
            coveredPitches.add(p);
          }
        }
        for (let midi = 21; midi <= 108; midi += 1) {
          assert.equal(
            coveredPitches.has(midi),
            true,
            `${label}/${layer.layerId}: missing coverage for MIDI ${midi}`,
          );
          const resolved = resolveSampleZoneForNote(
            manifest,
            midi,
            Math.round((layer.minVelocity + layer.maxVelocity) / 2),
          )!;
          assert.equal(resolved.velocityLayer.layerId, layer.layerId);
          assert.ok(Math.abs(resolved.semitoneOffset) <= 2);
          assert.equal(resolved.pitchShiftExceededLimit, false);
        }
      }
    }
  });

  it('2. Browser codec selector picks Opus/OGG on Chrome/Firefox and M4A/AAC on Safari/iOS', () => {
    const opus = loadCommittedManifest('salamander-grand-v3-web-3layer.opus.manifest.json');
    const aac = loadCommittedManifest('salamander-grand-v3-web-3layer.aac.manifest.json');

    const chromeProbe = {
      canPlayType: (m: string) =>
        m.includes('opus') || m.includes('mp4a') ? ('probably' as const) : ('' as const),
    };
    const safariProbe = {
      canPlayType: (m: string) => (m.includes('mp4a') ? ('probably' as const) : ('' as const)),
    };

    const resChrome = selectCompatibleSampleManifest({
      opusManifest: opus,
      aacManifest: aac,
      probe: chromeProbe,
    });
    assert.equal(resChrome.selectedCodec, 'opus');
    assert.equal(resChrome.manifest.manifestId, opus.manifestId);

    const resSafari = selectCompatibleSampleManifest({
      opusManifest: opus,
      aacManifest: aac,
      probe: safariProbe,
    });
    assert.equal(resSafari.selectedCodec, 'aac');
    assert.equal(resSafari.manifest.manifestId, aac.manifestId);

    // Conservative SSR/Node fallback (no DOM probe) -> AAC
    const noDom = detectBrowserAudioCodecCapabilities(null);
    assert.equal(noDom.preferredCodec, 'aac');

    // Origin re-binding still enforces URL allowlist strictly
    assert.throws(
      () =>
        bindManifestToCdnOrigin(opus, 'https://evil.untrusted.example', PROD_POLICY),
      SampleManifestValidationError,
    );
  });

  it('3. Section 10 Security: expired manifest, unauthorized private asset (403), cache poisoning recovery, quota exceeded & retry storm dedup', async () => {
    const origin = 'https://samples.mis.local';
    const policy: SampleUrlSecurityPolicy = {
      allowedOrigins: [origin],
      allowRelativeSameOrigin: false,
    };
    const pack = await generateTestPianoSamplePack({
      baseUrl: origin,
      roots: [60, 63, 66],
      velocityLayers: 'single',
      durationSeconds: 0.08,
    });

    // 3a. Expired manifest MUST be hard-rejected with MANIFEST_EXPIRED
    const expiredManifest: PianoSampleManifest = {
      ...pack.manifest,
      expiresAt: '2020-01-01T00:00:00Z',
    };
    const expCheck = validatePianoSampleManifest(expiredManifest, policy);
    assert.equal(expCheck.valid, false);
    assert.equal(expCheck.issues[0]?.code, 'MANIFEST_EXPIRED');
    assert.throws(
      () => assertValidPianoSampleManifest(expiredManifest, policy),
      (err: unknown) => err instanceof SampleManifestValidationError && err.code === 'MANIFEST_EXPIRED',
    );

    // 3b. Unauthorized private asset (HTTP 403) MUST fail non-retryably (1 attempt, 0 retries)
    {
      let calls = 0;
      const privateManifest: PianoSampleManifest = {
        ...pack.manifest,
        accessScope: 'private_signed',
      };
      const fetch403: SampleFetchPort = async () => {
        calls += 1;
        return { ok: false, status: 403, arrayBuffer: async () => new ArrayBuffer(0) };
      };
      const loader = new PianoSampleLoader(
        privateManifest,
        new PianoSampleCache<FakeDecodedAudioBuffer>(),
        {
          urlPolicy: policy,
          fetchImpl: fetch403,
          decodeImpl: decodePcmWavHeaderForTest,
          maxRetries: 3,
          retryBaseDelayMs: 5,
        },
      );
      await assert.rejects(
        () => loader.loadZone(privateManifest.zones[0]!),
        (err: unknown) => err instanceof SampleLoadError && !err.retryable,
      );
      assert.equal(calls, 1, 'HTTP 403 unauthorized private asset must NOT retry');
    }

    // 3c. Cache poisoning: corrupted bytes in PersistentSampleStoragePort MUST fail SHA-256 check,
    // delete poisoned entry, and transparently recover from authentic origin!
    {
      const z0 = pack.manifest.zones[0]!;
      const validBytes = pack.filesByUrl.get(z0.url)!;
      const poisonedBytes = validBytes.slice(0);
      const pv = new Uint8Array(poisonedBytes);
      pv[44] = (pv[44] ?? 0) ^ 0xff;

      let deletedPoisonKey: string | null = null;
      let originFetches = 0;
      const poisonedStore: PersistentSampleStoragePort = {
        get: async () => ({
          bytes: poisonedBytes.slice(0),
          sha256: z0.sha256, // Attacker lied about stored checksum header!
          sampleVersion: pack.manifest.sampleVersion,
        }),
        put: async () => undefined,
        delete: async (k) => {
          deletedPoisonKey = k;
        },
        deleteByManifestExceptVersion: async () => 0,
      };

      const loader = new PianoSampleLoader(
        pack.manifest,
        new PianoSampleCache<FakeDecodedAudioBuffer>(),
        {
          urlPolicy: policy,
          fetchImpl: async () => {
            originFetches += 1;
            return { ok: true, status: 200, arrayBuffer: async () => validBytes.slice(0) };
          },
          decodeImpl: decodePcmWavHeaderForTest,
          persistentStorage: poisonedStore,
        },
      );

      const recovered = await loader.loadZone(z0);
      assert.ok(recovered.length > 0);
      assert.ok(deletedPoisonKey !== null, 'Poisoned cache entry must be purged immediately');
      assert.equal(originFetches, 1, 'Must transparently re-fetch verified bytes from origin');
    }

    // 3d. Persistent Cache Quota Exceeded MUST NEVER break loading or playback!
    {
      const z0 = pack.manifest.zones[0]!;
      const validBytes = pack.filesByUrl.get(z0.url)!;
      const quotaThrowingStore: PersistentSampleStoragePort = {
        get: async () => null,
        put: async () => {
          throw new Error('QuotaExceededError: Storage quota exhausted');
        },
        delete: async () => undefined,
        deleteByManifestExceptVersion: async () => 0,
      };
      const loader = new PianoSampleLoader(
        pack.manifest,
        new PianoSampleCache<FakeDecodedAudioBuffer>(),
        {
          urlPolicy: policy,
          fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => validBytes.slice(0) }),
          decodeImpl: decodePcmWavHeaderForTest,
          persistentStorage: quotaThrowingStore,
        },
      );
      // Note: put() rejection must be swallowed cleanly without unhandled rejection or load failure
      const okBuf = await loader.loadZone(z0);
      assert.ok(okBuf.length > 0);
    }

    // 3e. Retry storm prevention: 12 concurrent callers hitting transient 503 share ONE bounded retry chain!
    {
      const z0 = pack.manifest.zones[0]!;
      let networkAttempts = 0;
      const stormFetch: SampleFetchPort = async () => {
        networkAttempts += 1;
        return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) };
      };
      const loader = new PianoSampleLoader(
        pack.manifest,
        new PianoSampleCache<FakeDecodedAudioBuffer>(),
        {
          urlPolicy: policy,
          fetchImpl: stormFetch,
          decodeImpl: decodePcmWavHeaderForTest,
          maxRetries: 2,
          retryBaseDelayMs: 5,
        },
      );
      const settled = await Promise.allSettled(
        Array.from({ length: 12 }, () => loader.loadZone(z0)),
      );
      assert.equal(settled.filter((s) => s.status === 'rejected').length, 12);
      assert.equal(
        networkAttempts,
        3, // 1 initial + 2 retries TOTAL across all 12 concurrent callers (NOT 36!)
        `Retry storm detected: expected 3 deduplicated attempts, got ${networkAttempts}`,
      );
      assert.equal(loader.getDiagnostics().totalDeduplicatedHits, 11);
    }
  });

  it('4. Reliability: 12 Reference Listening Pieces, Continuous Seek Stress & Multi-Project Shared Cache Cleanup', async () => {
    const pieces = createAcousticListeningReferencePieces();
    assert.equal(pieces.length, 12, 'Must provide all 12 standardized listening reference pieces');

    const origin = 'https://samples.mis.local';
    const policy: SampleUrlSecurityPolicy = {
      allowedOrigins: [origin],
      allowRelativeSameOrigin: false,
    };
    const pack = await generateTestPianoSamplePack({
      baseUrl: origin,
      velocityLayers: 'three',
      durationSeconds: 0.08,
    });

    // Shared bounded cache across 3 simultaneously open projects!
    const sharedCache = new PianoSampleCache<FakeDecodedAudioBuffer>({ maxCacheBytes: 1024 * 1024 });
    let totalFetches = 0;
    const fetchImpl: SampleFetchPort = async (url) => {
      totalFetches += 1;
      const b = pack.filesByUrl.get(url);
      if (!b) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      return { ok: true, status: 200, arrayBuffer: async () => b.slice(0) };
    };

    const projectAdapters = [];
    for (let i = 0; i < 3; i += 1) {
      const clock = new FakeAudioClock(0);
      const graph = new FakeSampleAudioGraph(() => clock.currentTime);
      const renderer = new SamplePianoRenderer({
        manifest: pack.manifest,
        urlPolicy: policy,
        graph,
        cache: sharedCache,
        loaderOptions: { fetchImpl, decodeImpl: decodePcmWavHeaderForTest },
        fallbackRenderer: new RecordingPianoRenderer(),
      });
      const engine = new PianoPlaybackEngine(clock, renderer);
      const adapter = new PianoSampleSchedulerAdapter(engine, renderer);
      await adapter.loadScore(pieces[i]!.score);
      projectAdapters.push({ clock, adapter, engine, renderer });
    }

    // Continuous rapid seeking across project 0 while playing -> zero leaks, zero crashes!
    const p0 = projectAdapters[0]!;
    await p0.engine.play();
    for (let s = 0; s < 20; s += 1) {
      p0.clock.advanceBy(0.15);
      const targetTick = ((s * 733) % Math.max(1, pieces[0]!.score.duration_ticks - 100));
      p0.engine.seek(targetTick);
    }
    p0.engine.stop();

    // Dispose all 3 projects cleanly -> 100% node & pin cleanup across every project
    for (const proj of projectAdapters) {
      await proj.adapter.dispose();
      const diag = proj.renderer.getDiagnostics();
      assert.equal(diag.activeVoiceCount, 0);
      assert.equal(diag.totalNodesCreated, diag.totalNodesDisposed);
    }
    assert.equal(sharedCache.getDiagnostics().pinnedCount, 0);
    assert.ok(totalFetches > 0 && totalFetches < 90, `Expected shared lazy caching, totalFetches=${totalFetches}`);
  });
});
