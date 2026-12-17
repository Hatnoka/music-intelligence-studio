# Acoustic Grand Piano Sample Renderer Architecture — Music Intelligence Studio (Phase 05.6)

**Module:** [`@mis/piano-playback/samples`](file:///d:/music/packages/piano-playback/src/samples/index.ts)  
**Single Musical Source of Truth:** Canonical Music IR v1.0.0 ([`@mis/music-ir`](file:///d:/music/packages/music-ir/src/index.ts))  
**Status:** **Foundation Complete** *(NOT Beta Ready for Acoustic Realism / NOT Production GA — real commercial studio/Salamander Grand CDN sample ingestion and controlled human listening evaluation remain pending)*  
**Related Documents:**
- [PIANO_SAMPLE_ASSET_POLICY.md](file:///d:/music/docs/PIANO_SAMPLE_ASSET_POLICY.md)
- [PIANO_SAMPLE_MANIFEST_SPECIFICATION.md](file:///d:/music/docs/PIANO_SAMPLE_MANIFEST_SPECIFICATION.md)
- [ADR-011-ACOUSTIC-PIANO-SAMPLE-RENDERER.md](file:///d:/music/docs/architecture/ADR-011-ACOUSTIC-PIANO-SAMPLE-RENDERER.md)
- [PLAYBACK_ENGINE_ARCHITECTURE.md](file:///d:/music/docs/PLAYBACK_ENGINE_ARCHITECTURE.md)

---

## 1. Architectural Integration (Zero Scheduler / Music IR Rewrites)

`SamplePianoRenderer` implements the existing Phase 05.5 [`PianoAudioRenderer`](file:///d:/music/packages/piano-playback/src/audio/piano-audio-renderer.ts) port directly. Neither Canonical Music IR v1.0.0 nor [`LookAheadScheduler`](file:///d:/music/packages/piano-playback/src/scheduler/lookahead-scheduler.ts) was rewritten or coupled to sample URLs or sample-mapping rules.

```mermaid
flowchart LR
    IR["Canonical Music IR v1.0.0\n(@mis/music-ir)"]
    ENG["PianoPlaybackEngine\n& LookAheadScheduler"]
    ADAPT["PianoSampleSchedulerAdapter\n(Score-Driven Lazy Preload)"]
    REND["SamplePianoRenderer\n(implements PianoAudioRenderer)"]
    MAN["PianoSampleManifest\n(Schema + License + URL Guard)"]
    LOAD["PianoSampleLoader\n(Dedup + Timeout + Retry + SHA-256)"]
    CACHE["PianoSampleCache\n(Bounded Memory LRU + Version Invalidation)"]
    PERSIST["Optional PersistentSampleStoragePort\n(Browser Cache API; NEVER localStorage)"]
    VM["PianoVoiceManager\n(Polyphony + Stealing + CC64 + AudioBufferSourceNode)"]
    FB["WebAudioPianoSynthesizer\n(Explicit Degraded / Fallback Renderer)"]

    IR --> ENG
    IR --> ADAPT
    ADAPT --> ENG
    ADAPT --> REND
    ENG --> REND
    MAN --> REND
    REND --> LOAD
    REND --> CACHE
    LOAD --> CACHE
    LOAD --> PERSIST
    REND --> VM
    REND -. "Explicit Degraded / Fallback\n(Emits healthChange + Diagnostics)" .-> FB
```

### Module Inventory (`packages/piano-playback/src/samples/`)
| Module | File | Responsibility |
| :--- | :--- | :--- |
| **`PianoSampleManifest`** | [sample-manifest.ts](file:///d:/music/packages/piano-playback/src/samples/sample-manifest.ts) | Versioned manifest schema (`1.0.0`), commercial license verification gate, HTTPS/allowlist/credential-free URL validation, safe asset key regex, pitch-shift bounds (`<= 6` semitones), deterministic `(midiPitch, velocity)` zone resolution. |
| **`PianoSampleCache`** | [sample-cache.ts](file:///d:/music/packages/piano-playback/src/samples/sample-cache.ts) | O(1) bounded LRU decoded PCM cache (`maxCacheBytes` default `64 MiB`), active-voice pinning, version-scoped keys (`manifestId@sampleVersion:assetKey`), stale version purging, optional `PersistentSampleStoragePort`. |
| **`PianoSampleLoader`** | [sample-loader.ts](file:///d:/music/packages/piano-playback/src/samples/sample-loader.ts) | Lazy zone/range/score preloading, concurrent request deduplication, concurrency cap (`6`), per-attempt `AbortController` timeout, exponential backoff retries (transient errors only), mandatory Web Crypto SHA-256 check BEFORE `decodeAudioData`, cancellable loading, UI progress events. |
| **`PianoVoiceManager`** | [piano-voice-manager.ts](file:///d:/music/packages/piano-playback/src/samples/piano-voice-manager.ts) | `AudioBufferSourceNode -> BiquadFilterNode -> GainNode -> master bus`, `note_id`-keyed overlapping same-pitch voices, MIDI CC64 sustain via `SustainPedalController`, bounded polyphony (16/32/64/128+) with sustained-first voice stealing, identity-checked `onended` cleanup (`nodesCreated === nodesDisposed`). |
| **`SamplePianoRenderer`** | [sample-piano-renderer.ts](file:///d:/music/packages/piano-playback/src/samples/sample-piano-renderer.ts) | Implements `PianoAudioRenderer`, coordinates cache/loader/voice manager, runs non-blocking lazy loading on cache miss, manages explicit degraded & fallback states (`fallback_on_error` vs `strict`), exposes `PianoRendererDiagnostics`. |
| **`PianoSampleSchedulerAdapter`** | [sample-scheduler-adapter.ts](file:///d:/music/packages/piano-playback/src/samples/sample-scheduler-adapter.ts) | Coordinates `PianoPlaybackEngine.load(score)` + read-only Music IR zone preloading, exposes `BrowserCacheApiSampleStorage` (Cache API) and `createSampleBackedPlaybackEngine(...)` factory. |

---

## 2. Voice Selection, Pitch Shifting & Velocity Honesty

1. **88-Key Mapping & Pitch-Shifting Guard:** Minor-third root sampling (`A0=21, C1=24, D#1=27, ... C8=108` — 30 roots) guarantees every key across the 88-key piano requires at most `±1` or `±2` semitones of transposition (`playbackRate = 2^(semitoneOffset / 12)`), preventing formant distortion or metallic artifacts. The manifest validator enforces `defaults.maxPitchShiftSemitones <= 6` (recommended `<= 3`).
2. **Genuine vs Single-Layer Velocity:**
   - If `manifest.velocityLayers.length > 1` (e.g., `pp`, `mf`, `ff` or Salamander's 16 layers), `resolveSampleZoneForNote` selects the corresponding velocity-layer recording and applies subtle intra-layer gain scaling; `sampleDiagnostics.hasMultiVelocityLayers` reports `true`.
   - If `manifest.velocityLayers.length === 1`, the renderer explicitly reports `hasMultiVelocityLayers: false` and applies amplitude + lowpass filter scaling — **never claiming multi-velocity recordings exist**.
3. **Never Block the Main Thread:** During live `noteOn`, zone lookup and cache access are synchronous `O(1)`/`O(Z)` memory reads. On a cache miss, `SamplePianoRenderer` fires an async background fetch (`triggerBackgroundZoneLoad`) without awaiting, and routes only the missed note through the explicit fallback policy.

---

## 3. Explicit Fallback vs Hard Error Policy

```mermaid
stateDiagram-v2
    [*] --> initializing
    initializing --> loading : preloadForScore() / preloadMidiRange()
    initializing --> ready : initialize()
    loading --> ready : all requested zones loaded
    loading --> degraded : partial zone failure
    loading --> fallback_active : all zones failed (fallback_on_error)
    loading --> failed : all zones failed (strict mode)
    ready --> degraded : live cache miss / transient failure
    degraded --> ready : background lazy load succeeds
    degraded --> fallback_active : consecutive failures >= threshold
    fallback_active --> ready : resetFallbackState()
    ready --> disposed : dispose()
    degraded --> disposed : dispose()
    fallback_active --> disposed : dispose()
    failed --> disposed : dispose()
```

| Condition | Behavior | Rationale |
| :--- | :--- | :--- |
| **Invalid manifest schema, unverified/non-commercial license, untrusted URL origin/protocol, embedded URL credentials, unsafe asset key** | **Hard Error** (`SampleManifestValidationError` thrown at construction) | Security and commercial licensing violations must NEVER be masked behind a silent fallback. |
| **Runtime sample load failure** (CDN outage, timeout, HTTP 404/5xx, SHA-256 mismatch on fetched payload, decode failure, cold cache miss) | **`fallback_on_error` (default):** Never crashes `LookAheadScheduler`; routes missed note(s) to `WebAudioPianoSynthesizer`, transitions health to `'degraded'` (or `'fallback_active'` after `fallbackFailureThreshold` consecutive failures), and emits `healthChange` event + diagnostics.<br>**`strict`:** Marks `'failed'` and increments `strictDroppedNotes` without invoking synthesizer. | Preserves uninterrupted musical playback for paying users while guaranteeing full transparency to UI banners and telemetry. |

---

## 4. Usage Example with Canonical Music IR v1.0.0

```ts
import { createSampleBackedPlaybackEngine, BrowserCacheApiSampleStorage } from '@mis/piano-playback';
import type { PianoSampleManifest } from '@mis/piano-playback';

declare const verifiedManifest: PianoSampleManifest;
declare const musicIrScore: import('@mis/music-ir').MusicIrScoreDocument;

const { adapter, engine, renderer } = createSampleBackedPlaybackEngine({
  manifest: verifiedManifest,
  urlPolicy: {
    allowedOrigins: ['https://cdn.musicintelligencestudio.com'],
    allowRelativeSameOrigin: false,
  },
  cacheOptions: { maxCacheBytes: 64 * 1024 * 1024 },
  voiceOptions: { maxPolyphony: 64 },
  persistentStorage: new BrowserCacheApiSampleStorage('mis-piano-samples-v1'),
  fallbackMode: 'fallback_on_error',
  onProgress: (p) => console.log(`Samples: ${Math.round(p.fraction * 100)}% (${p.status})`),
  onHealthChange: (ev) => {
    if (ev.fallbackActive) {
      console.warn(`Audio degraded (${ev.reasonCode}): ${ev.message}`);
    }
  },
});

// Validates Music IR v1.0.0 & lazy-preloads ONLY the piano zones used in the opening 8 beats
await adapter.loadScore(musicIrScore, { initialPreloadWindowTicks: 480 * 8 });
await engine.play();
console.log(renderer.getDiagnostics().sampleDiagnostics);
```
