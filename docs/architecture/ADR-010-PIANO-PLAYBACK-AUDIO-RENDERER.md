# ADR-010: Piano Playback Audio Renderer Architecture & Commercial Licensing Decision (Phase 05.5)

- **Status:** Accepted (Phase 05.5 Foundation — Zero-Asset Web Audio Synth v1; Sample-Based Acoustic Piano Renderer Planned for Phase 05.6+)
- **Date:** December 2026
- **Deciders:** Principal Software Architect, Audio Systems Engineer
- **Related Documents:**
  - [PLAYBACK_ENGINE_ARCHITECTURE.md](file:///d:/music/docs/PLAYBACK_ENGINE_ARCHITECTURE.md)
  - [PLAYBACK_SCHEDULER_SPECIFICATION.md](file:///d:/music/docs/PLAYBACK_SCHEDULER_SPECIFICATION.md)

---

## 1. Context

Phase 05.5 requires a UI-independent, Music IR v1.0.0-driven piano playback engine capable of accurate multi-tempo scheduling, polyphonic chords, overlapping notes, MIDI CC64 sustain pedal, and zero-flake headless CI browser testing — without committing unlicensed audio assets or locking MIS into a single sound engine.

---

## 2. Candidate Audio Rendering Options Evaluated

| Option | Commercial License & Legal Risk | Client Bundle / Asset Footprint | Timing & Architecture Fit | Decision |
| :--- | :--- | :--- | :--- | :--- |
| **A. Tone.js (`tone` v15) + Salamander Grand Piano Samples** | Tone.js: **MIT**. Salamander Grand Piano: **CC BY 3.0** (commercial OK with attribution). | ~180 KB gzipped JS + **15–60 MB** of `.ogg`/`.flac` samples (must be CDN-hosted, never committed to Git). | `Tone.Transport` duplicates scheduling and conflicts with our custom Music IR piecewise multi-tempo tick scheduler. High overhead for Phase 05.5 foundation. | **Deferred as optional Phase 05.6+ `PianoAudioRenderer` plugin** (via native Web Audio `AudioBufferSourceNode` sampler rather than `Tone.Transport`) |
| **B. SoundFont (`SF2`/`SF3`, e.g., FluidR3_GM / `smplr`)** | Mixed/risky: FluidR3_GM is MIT (~140 MB), while many community SF2 files are **GPL or CC-NC** (commercial risk). | **10–140 MB** download + high initial decode RAM/latency. | Heavy asset footprint unsuitable for Phase 05.5 foundation or fast browser CI tests. | **Rejected for v1** |
| **C. Custom Web Audio `AudioWorklet` DSP Synth** | 100% MIS-owned. | Minimal JS, **BUT** requires separate worker bundle URL + COOP/COEP headers for `SharedArrayBuffer` lock-free messaging. | Unnecessary bundling/deployment complexity in Next.js/Turbopack when native Web Audio graph nodes already run on the C++ audio thread. | **Rejected for v1** (revisit only if physical waveguide modeling requires custom per-sample DSP) |
| **D. Pluggable `PianoAudioRenderer` Port + Built-In Zero-Asset `WebAudioPianoSynthesizer` (Native Web Audio API)** | **100% MIS-owned / Zero third-party license risk / Zero external audio assets.** | **0 KB external audio assets**, `< 12 KB` JS, `< 5 ms` cold startup, works identically on `AudioContext` and `OfflineAudioContext` in headless Chromium CI. | Sample-accurate `AudioParam` scheduling directly controlled by our `LookAheadScheduler`; drop-in replacement by a CDN-hosted sample renderer in Phase 05.6+ without changing Music IR or the scheduler. | **ACCEPTED** |

---

## 3. Decision

1. Define a clean, minimal **`PianoAudioRenderer`** port ([piano-audio-renderer.ts](file:///d:/music/packages/piano-playback/src/audio/piano-audio-renderer.ts)) completely isolated from `@mis/music-ir` and `LookAheadScheduler`.
2. Ship **`WebAudioPianoSynthesizer`** ([web-audio-piano-synthesizer.ts](file:///d:/music/packages/piano-playback/src/audio/web-audio-piano-synthesizer.ts)) as the built-in v1 foundation renderer using native Web Audio API nodes (`OscillatorNode`, `BiquadFilterNode`, `GainNode`), bounded `64`-voice polyphony with voice stealing, true MIDI CC64 sustain pedal damper handling, explicit `velocitySource` (`'music_ir' | 'renderer_default'`) separation, and strict `onended` node cleanup.
3. Enforce **`assertSafeAudioAssetUrl`** on the renderer port layer so future sample-based renderers (Phase 05.6+) can only fetch audio assets from explicitly allowlisted HTTPS origins or same-origin relative paths (never `file://`, `javascript:`, `data:`, or arbitrary third-party domains).
4. **Honest Commercial Maturity Status:** `WebAudioPianoSynthesizer` is approved for Phase 05.5 foundation, developer tooling, and early beta preview. Before Commercial GA launch, MIS will implement a sample-based `PianoAudioRenderer` backed by commercially cleared acoustic grand piano recordings (e.g., Salamander Grand Piano CC BY 3.0 with attribution or proprietary studio recordings) delivered via allowlisted CDN/signed storage.
