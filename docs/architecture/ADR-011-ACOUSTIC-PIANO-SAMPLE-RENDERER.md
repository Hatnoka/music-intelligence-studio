# ADR-011: Acoustic Piano Sample Renderer, Lazy Loading, Caching & Fallback Architecture (Phase 05.6)

- **Status:** Accepted (Phase 05.6 Foundation Complete — Pending Real CDN Sample Ingestion & Human Listening QA)
- **Date:** December 2026
- **Deciders:** Principal Software Architect, Audio Systems Engineer, Application Security Engineer
- **Related Documents:**
  - [ACOUSTIC_PIANO_RENDERER_ARCHITECTURE.md](file:///d:/music/docs/ACOUSTIC_PIANO_RENDERER_ARCHITECTURE.md)
  - [PIANO_SAMPLE_ASSET_POLICY.md](file:///d:/music/docs/PIANO_SAMPLE_ASSET_POLICY.md)
  - [PIANO_SAMPLE_MANIFEST_SPECIFICATION.md](file:///d:/music/docs/PIANO_SAMPLE_MANIFEST_SPECIFICATION.md)
  - [ADR-010-PIANO-PLAYBACK-AUDIO-RENDERER.md](file:///d:/music/docs/architecture/ADR-010-PIANO-PLAYBACK-AUDIO-RENDERER.md)

---

## 1. Context

Phase 05.5 delivered `@mis/piano-playback` with a drift-free Web Audio `LookAheadScheduler` and a zero-asset `WebAudioPianoSynthesizer` behind the `PianoAudioRenderer` port. While ideal for instant startup and deterministic CI, additive synthesis does not provide authentic acoustic piano sound. Phase 05.6 must design and build the sample-based acoustic piano rendering foundation without modifying Canonical Music IR v1.0.0, without rewriting `LookAheadScheduler`, without committing large or unlicensed sample binaries into Git/JS bundles, and with resilient browser memory, security, and fallback guarantees.

---

## 2. Decisions & Trade-Offs

### Decision 1: Native Web Audio `AudioBufferSourceNode` Renderer (`SamplePianoRenderer`) vs External Sampler Library
- **Options Evaluated:**
  1. `Tone.Sampler` (Tone.js v15): Adds ~180 KB JS, expects its own transport/loading lifecycle, does not enforce SHA-256 verification before `decodeAudioData()`, lacks bounded decoded-PCM byte LRU eviction, and does not distinguish manifest license metadata or degraded fallback telemetry.
  2. `smplr` / SoundFont players: Optimized for monolithic SF2/SoundFont archives (often GPL/CC-NC risk and 10–140 MB upfront downloads), weak per-zone lazy loading and checksum enforcement.
  3. **Custom `SamplePianoRenderer` implementing `PianoAudioRenderer` directly (ACCEPTED):** Zero extra npm dependencies, zero scheduler overlap, full SHA-256 verification before decode, explicit `note_id`-keyed overlapping polyphony, sustained-first voice stealing, exact Web Audio node leak accounting, and first-class fallback to `WebAudioPianoSynthesizer`.

### Decision 2: Lazy Zone Loading & Bounded Memory LRU (`PianoSampleCache`) + Optional Web Cache API
- **Options Evaluated for Browser Caching:**
  1. **`localStorage` / `sessionStorage`:** **Strictly Rejected.** Synchronous main-thread blocking, ~5–10 MB UTF-16 string quota, base64 bloat, causes severe UI jank.
  2. **Unbounded in-memory `Map<string, AudioBuffer>`:** **Rejected.** Decoding 90–480 full-length 48 kHz stereo piano samples consumes 300–900 MB of Float32 PCM RAM, crashing mobile Safari/low-end laptops.
  3. **Bounded In-Memory Decoded-PCM LRU (`PianoSampleCache`, default 64 MiB) + Optional `BrowserCacheApiSampleStorage` (Cache API) (ACCEPTED):**
     - Decoded `AudioBuffer` objects live in a strict byte-capped LRU cache (`channels * frames * 4` bytes) with active-voice pinning (`pin`/`unpin`) so memory remains predictable on mobile/low-RAM devices.
     - Raw compressed encoded files (`OGG`/`M4A`/`WAV`) may optionally be persisted across page reloads via the browser **Cache API** (`caches.open('mis-piano-samples-v1')` — async, binary-native, streamable, no IndexedDB structured-clone overhead for raw `Response` blobs) behind `PersistentSampleStoragePort`.
     - Every cache key embeds `${manifestId}@${sampleVersion}:${assetKey}`, and persisted bytes are re-verified against `zone.sha256` before decode; version upgrades purge obsolete entries automatically.

### Decision 3: Commercial Sample Sourcing Strategy
- **Primary Public Candidate (Phase 05.7+ Beta):** **Salamander Grand Piano V3** by **Alexander Holm** (**CC-BY-3.0** — commercially cleared with attribution, minor-third 30-root 88-key mapping, transcoded by MIS into a curated 3–4 velocity layer Opus/M4A CDN pack).
- **Backup Public Candidates:** **VSCO 2 CE Upright Piano** (**CC0 1.0**) and **University of Iowa EMS Piano** (unrestricted terms; avoid "Steinway" trademark in product naming).
- **Target Commercial GA Tier:** **MIS Proprietary Studio-Recorded Grand Piano** served from private S3/CDN via short-lived signed URLs (`accessScope: 'private_signed'`).
- **Phase 05.6 CI Fixtures:** 100% MIS-authored procedural RIFF/PCM WAV generator (`generateTestPianoSamplePack`) generated at test runtime — zero third-party license risk and zero binary files in Git.

### Decision 4: Controlled Fallback vs Hard Security Errors
- **Security / Licensing Violations (Hard Error):** Manifest schema errors, `commercialUseAllowed !== true`, non-HTTPS URLs, disallowed origins, embedded credentials, and unsafe asset keys ALWAYS throw `SampleManifestValidationError` — never silently fall back.
- **Runtime Delivery Failures (Graceful Degraded / Fallback):** CDN errors, timeouts, 404s, tampered checksums on fetched payloads, or live cache misses NEVER crash `LookAheadScheduler`. Under `fallbackMode: 'fallback_on_error'` (default), missed notes play via `WebAudioPianoSynthesizer` while emitting explicit `healthChange` events (`'degraded'` / `'fallback_active'`) and incrementing `sampleDiagnostics.fallbackNotesPlayed` so the UI always informs the user honestly.

---

## 3. Phase 05.7 Real-Sample Addendum & Honest Maturity Classification

- **Phase 05.7 Real-Sample Findings (December 2026):**
  1. Verified verbatim upstream `CC-BY-3.0` legal code from `sfzinstruments/SalamanderGrandPiano` (`3382bf9496bba2486f5ab0de55a264d1dfc38404`) and built a reproducible FFmpeg 9.1 pipeline transcoding 90 real 48 kHz/24-bit Yamaha C5 FLACs (`132.06 MiB`) into dual-codec web packs: **Opus/OGG (`15.05 MiB`, 8.77× compression)** for Chrome/Edge/Firefox and **M4A/AAC (`19.31 MiB`, 6.84× compression, `+faststart`)** for Safari/iOS, selected dynamically via `selectCompatibleSampleManifest`.
  2. Measured full-pack uncompressed decoded Float32 PCM memory at **`457.03 MiB`** (`5.08 MiB/zone` avg across `13.87 s` natural Yamaha C5 decay), validating mandatory lazy score loading and bounded LRU cache caps (`128 MiB` desktop / `24–32 MiB` mobile, proven at `23.79 MiB` peak in Chromium).
  3. Added mandatory user-facing CC-BY-3.0 attribution UI (`apps/web` footer + `/credits`), manifest `expiresAt` enforcement, and `QuotaExceededError` resilience.
- **Current Status:** **`Foundation Complete`** (NOT `Beta Ready` / NOT `Production GA` until live public HTTPS CDN deployment, controlled human listening sign-off on the 12 exported Yamaha C5 WAVs, and physical macOS Safari / iOS Safari / Android Chrome QA are completed).
