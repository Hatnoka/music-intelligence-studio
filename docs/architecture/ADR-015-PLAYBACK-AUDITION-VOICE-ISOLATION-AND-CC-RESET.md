# ADR-015: Partitioned Playback/Audition Voice Ownership, Idempotent `resetControllers()` & Sample Fallback Safety (Phase 06.2.1)

- **Status:** Accepted (Phase 06.2.1 Hardening — **`AUTOMATED VERIFIED`**; **NOT** Beta/Production Ready Pending Physical Device QA, Human Listening Sign-Off & Production Sample CDN)
- **Date:** December 2026
- **Deciders:** Senior Audio Software Engineer, Senior Full-Stack Engineer, QA Architect
- **Related Documents:** [ADR-010](file:///d:/music/docs/architecture/ADR-010-PIANO-PLAYBACK-AUDIO-RENDERER.md), [ADR-011](file:///d:/music/docs/architecture/ADR-011-ACOUSTIC-PIANO-SAMPLE-RENDERER.md), [ADR-014](file:///d:/music/docs/architecture/ADR-014-PIANO-ROLL-EXPRESSION-AND-AUDITION.md), [SYSTEM_ARCHITECTURE.md](file:///d:/music/docs/architecture/SYSTEM_ARCHITECTURE.md), [DEVELOPMENT_STANDARDS.md](file:///d:/music/docs/architecture/DEVELOPMENT_STANDARDS.md)

---

## 1. Context

An evidence-based code audit of Phase 06.2 revealed real defects when live keyboard audition (`PianoAuditionController`) shares the single `AudioContext` and `PianoAudioRenderer` with `LookAheadScheduler`:

1. **Flat Shared Polyphony & ID Namespace:** `WebAudioPianoSynthesizer` and `PianoVoiceManager` stored playback and audition voices in one flat `Map<noteId, Voice>` governed by a single `maxPolyphony` cap. During dense passages, audition could steal active playback voices, and a Music IR note with literal `note_id: "audition_60_1"` collided with audition's first generated ID.
2. **Shared Sustain Pedal & Unscoped `allNotesOff`:** Audition voices entered playback's `SustainPedalController` (trapping released audition keys while score CC64 was down), and playback's `allNotesOff()` on stop/pause/seek/loop/load terminated actively held audition keys.
3. **Implicit CC64 Reset & Unreset CC7/CC11:** `PianoAudioRenderer` had no explicit `resetControllers()` API distinct from `allNotesOff()`. A custom renderer adhering strictly to MIDI CC 123 (`allNotesOff`) would leave CC64 down across stop/load/loop, and CC7 (volume) / CC11 (expression) stayed altered after stopping or loading a new score.
4. **Hardcoded Preload Velocity (`80`):** `PianoSampleLoader.preloadForScore` defaulted `velocity: null` to hardcoded `80` and `PianoSampleSchedulerAdapter.loadScore` did not forward `engine.getVelocityPolicy().defaultMidiVelocity`, causing layer mismatches and 100% cache misses when a custom fallback policy was configured. Also `resolveRendererVelocity` did not guard non-finite policy values (`NaN`/`Infinity`), and `PianoAuditionController` stamped `velocitySource: 'music_ir'`.
5. **Cross-Backend Switch & Codec/Redaction Gaps in `SamplePianoRenderer`:** Retriggering an active `noteId` across `'fallback'` ↔ `'sample'` overwrote `noteRouteById` without releasing the prior backend's voice (double note + stuck voice). Lazy fallback init did not mirror active CC64 `pedalDown`. `detectBrowserAudioCodecCapabilities` silently returned `'aac'` when a live probe returned `''` for both Opus and AAC. `evaluatePreloadOutcome` masked `INVALID_CHECKSUM` / `SAMPLE_DECODE_FAILED` / `SAMPLE_TIMEOUT` behind generic `SAMPLE_PRELOAD_FAILED`. A decoded sample larger than `maxCacheBytes` resolved as `'ready'` even when `cache.set()` returned `stored: false`. Error messages could echo query strings or `userinfo@` from signed/malformed URLs.

---

## 2. Decisions

### Decision 1 — Partitioned Voice Ownership & Collision-Proof Keys (1 `AudioContext`, 1 Scheduler)
- Keep **strictly one `AudioContext` and one `LookAheadScheduler`** (zero second context or scheduler).
- Add `VoiceOwner = 'playback' | 'audition'` (default `'playback'`) and `toVoiceKey(noteId, owner) = "${owner}:${noteId}"` to `PianoAudioRenderer` commands and internal voice/route maps (`WebAudioPianoSynthesizer`, `PianoVoiceManager`, `SamplePianoRenderer`, `RecordingPianoRenderer`).
- **Dedicated Bounded Polyphony Pools:**
  - `'playback'` uses `maxPolyphony` (default `64`, clamped `4..256`).
  - `'audition'` uses `maxAuditionPolyphony` (`DEFAULT_MAX_AUDITION_POLYPHONY = 16`, clamped `1..64`).
  - Total simultaneous renderer voices are strictly bounded at `maxPolyphony + maxAuditionPolyphony` (`80` default).
  - Voice stealing is **strictly intra-owner**: audition can **never** steal, release, or replace a playback voice (and vice versa). Within `'playback'`, stealing prefers oldest sustained then oldest active, and calls `SustainPedalController.remove(voiceKey)` so `sustainedCount` never drifts.
- **Sustain Pedal Isolation & Scoped `allNotesOff`:**
  - Only `'playback'` voices register with `SustainPedalController`; `'audition'` voices release immediately on `noteOff`.
  - `allNotesOff(audioTime?, { owner })` scopes release when `owner` is supplied (`LookAheadScheduler` passes `{ owner: 'playback' }` on load/pause/stop/seek/loop-wrap/end). Omitting `owner` preserves legacy release-all semantics for emergency panic and `dispose()`.

### Decision 2 — Explicit Idempotent `resetControllers()` (MIDI CC 121) Separate from `allNotesOff()`
- Distinguish five operations explicitly:
  1. `noteOff(cmd)` — key lifted (playback respects CC64; audition releases immediately).
  2. `controlChange(CC64 = 0)` — damper pedal lifted (releases `sustained` playback voices only; keeps `held` keys).
  3. `allNotesOff(t, { owner })` — immediately releases held + sustained voices for `owner` (or all if omitted).
  4. `resetControllers(t)` — **idempotent** MIDI CC 121 reset: sets CC64 to `0` (releasing sustained playback voices), resets CC7 volume to `1.0`, and resets CC11 expression to `1.0`, without killing held keys or audition voices; safe no-op after `dispose()`.
  5. `dispose()` — terminal teardown stopping/disconnecting all audio nodes and clearing listeners.
- `LookAheadScheduler` **never assumes** `allNotesOff` resets CC64: `resetPlaybackState()` invokes `allNotesOff(t, { owner: 'playback' })` followed by `renderer.resetControllers(t)` (or an explicit `controlChange` CC64=`0` fallback when a custom renderer does not implement `resetControllers`).

### Decision 3 — Single Configurable Velocity Fallback Boundary
- `DEFAULT_VELOCITY_POLICY.defaultMidiVelocity = 80` remains the single default constant. `resolveRendererVelocity` guards non-finite values back to `80` and emits `velocitySource: 'renderer_default'`.
- `PianoPlaybackEngine.getVelocityPolicy()` feeds `PianoSampleSchedulerAdapter.loadScore()` → `PianoSampleLoader.preloadForScore()` so preloaded velocity layers always match the configured playback fallback.
- `PianoAuditionController` stamps `owner: 'audition'` and `velocitySource: 'renderer_default'` (`rawVelocity: null` when velocity is omitted), never `'music_ir'`.
- `NULL_VELOCITY_VISUAL_REF` in `@mis/piano-roll` references `DEFAULT_VELOCITY_POLICY.defaultMidiVelocity` directly (visual placeholder only; never persisted or shown as a numeric AI velocity).

### Decision 4 — Cross-Route Release, Explicit Diagnostics & URL Redaction in `SamplePianoRenderer`
- `releasePreviousCrossRoute()` sends `noteOff` to the prior backend whenever an active `voiceKey` re-triggers across `'sample'` ↔ `'fallback'`, preventing double notes and stuck voices.
- `ensureFallbackInitialized()` mirrors active playback `pedalDown` (`127`) when lazily initializing `fallbackRenderer`.
- `detectBrowserAudioCodecCapabilities` / `selectCompatibleSampleManifest` expose `supported: boolean` and `unsupportedReasonCode: 'CODEC_UNSUPPORTED' | null`. Passing `codecSupported: false` to `SamplePianoRenderer` enters immediate `CODEC_UNSUPPORTED` fallback (or `failed` in `strict` mode) with zero doomed fetches, and `resetFallbackState()` will not clear it.
- `RendererDiagnostics` exposes `rendererKind`, `playbackVoiceCount`, and `auditionVoiceCount`. `PianoRendererSampleDiagnostics` exposes `activeRendererKind`, `failureCategory` (`none | sample_load_failure | checksum_mismatch | codec_unsupported | timeout | zone_unmapped | cache_miss`), and `codecSupported`; `PianoSampleLoaderDiagnostics` exposes `totalDecodeFailures`. `evaluatePreloadOutcome` preserves specific error codes (`INVALID_CHECKSUM`, `SAMPLE_DECODE_FAILED`, `SAMPLE_TIMEOUT`).
- `PianoSampleLoader` throws non-retryable `SAMPLE_SIZE_LIMIT_EXCEEDED` when `cache.set()` returns `stored: false`.
- `redactSensitiveUrlText()` strips `userinfo@`, `?query`, and `#fragment` from URLs in manifest, loader, and health-change error strings so signed URLs/tokens never leak.

---

## 3. Consequences

- **Backwards Compatible:** All new parameters (`owner`, `AllNotesOffOptions`, `maxAuditionPolyphony`, `codecSupported`) and `resetControllers?` are optional with safe defaults. Zero changes to `@mis/music-ir`, `apps/api`, or PostgreSQL.
- **Unchanged Maturity Gate:** Sample pack remains Salamander Grand Piano V3 (CC-BY-3.0, unchanged checksums/license). Physical-device QA, human listening sign-off, and production HTTPS CDN remain required before `BETA READY` / `PRODUCTION READY`.
