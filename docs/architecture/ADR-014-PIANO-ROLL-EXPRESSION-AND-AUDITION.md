# ADR-014: Piano Roll Musical Expression Lanes, `velocity: null` Policy & Shared-Engine Keyboard Audition (Phase 06.2)

- **Status:** Accepted (Phase 06.2 Implementation — Automated-Verified on Headless Chrome `159` + Live PG17/Redis 8/RustFS S3; **NOT** Production-Ready Pending Physical Device QA & Live CDN Sample Qualification)
- **Date:** December 2026
- **Deciders:** Senior Music Software Architect, Audio/MIDI Software Engineer, Senior Full-Stack Engineer
- **Related Documents:** [ADR-009](file:///d:/music/docs/architecture/ADR-009-CANONICAL-MUSIC-IR-AND-STORAGE.md), [ADR-010](file:///d:/music/docs/architecture/ADR-010-PIANO-PLAYBACK-AUDIO-RENDERER.md), [ADR-011](file:///d:/music/docs/architecture/ADR-011-ACOUSTIC-PIANO-SAMPLE-RENDERER.md), [ADR-012](file:///d:/music/docs/architecture/ADR-012-PIANO-ROLL-RENDERING-AND-EDITING.md), [ADR-013](file:///d:/music/docs/architecture/ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md), [PIANO_ROLL_EXPRESSION_ARCHITECTURE.md](file:///d:/music/docs/PIANO_ROLL_EXPRESSION_ARCHITECTURE.md)

---

## 1. Context

Phase 06.1 and 06.1.1 delivered a hardened Piano Roll foundation (`@mis/piano-roll`) over Canonical Music IR v1.0.0 (`@mis/music-ir`) and `@mis/piano-playback`. Phase 06.2 adds three core piano performance-editing capabilities:

1. **Velocity Lane** (per-note dynamics `1..127`, preserving `velocity: null` from AI transcription).
2. **Sustain Pedal / CC64 Lane** (damper pedal envelope `0..127`, ON `>= 64`, OFF `< 64`).
3. **Piano Keyboard Audition** (interactive auditioning on the 88-key left keyboard).

These features must respect all previously approved invariants: zero parallel note/event schemas, zero backend DB migrations unless strictly required, zero silent fabrication of AI transcription data, and a single playback scheduler / audio context.

---

## 2. Decisions

### Decision 1 — Zero Changes to Canonical Music IR v1.0.0 & Backend Schema
- `MusicIrNoteEvent.velocity` (`null | integer 1..127`) and `MusicIrTrack.control_events` (`type: 'sustain_pedal', controller_number: 64, value: 0..127, tick >= 0, <= duration_ticks`) already represent all Phase 06.2 data natively.
- `packages/music-ir` and `apps/api` required **zero code or migration changes** in Phase 06.2. The existing `ScoresController` / `ScoreService` revision persistence pipeline and `10 MiB` `MAX_MUSIC_IR_DOCUMENT_BYTES` ceiling ([ADR-013](file:///d:/music/docs/architecture/ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md)) remain unchanged.
- Verified that `40,000` notes + `4,000` CC64 events serialize to `9,963,218 bytes` (`9.502 MiB`), staying strictly inside `10 MiB` (`10,485,760 bytes`).

### Decision 2 — Strict `velocity: null` Preservation & Opt-In Manual Creation Policy
- **AI-transcribed / existing notes:** `velocity: null` is **never** silently converted to `80` or any synthetic integer on load, edit of unrelated notes, copy/paste, duplicate, or save. It renders visually as a distinct dashed stem + hollow diamond at reference height `80` (matching `@mis/piano-playback`'s renderer-side default without writing `80` back to Music IR).
- **Multi-note relative velocity drag:** When dragging a numeric anchor within a mixed selection (numeric + `null`), numeric notes shift by `delta = pointerVel - anchorOrigVelocity` (clamped `1..127`), preserving dynamic spread, while untouched `null` AI notes **remain `null`**. When *all* selected notes are `null` and the user explicitly drags a stem (or submits a numeric value in the inspector), all selected notes receive the explicit velocity.
- **Explicit reset & Undo:** `SetNoteVelocitiesCommand` stores exact `previousVelocity: number | null` per affected note; `Undo` restores exact `null`, and the inspector exposes a dedicated `Set null` button.
- **Newly drawn manual notes (`defaultNewNoteVelocity`):** Defaults to **`null`** (maintaining strict zero-fabrication and 100% compatibility with Phase 06.1/06.1.1 contracts). Users can explicitly pick `64 (mp)`, `80 (mf)`, `96 (f)`, or `112 (ff)` in the `New note vel` toolbar selector; this setting applies **only** to subsequently drawn manual notes and never retroactively alters existing notes.

### Decision 3 — Selective Dirty-Flag 7-Canvas Pipeline + GPU-Composited Lane Playheads
- Added two docked optional canvases (`velocityCanvas`, `cc64Canvas`) paired with non-interactive CSS `1.5px` amber playhead `<div>` elements updated via `transform: translate3d(px, 0, 0)`.
- `CommandExecutionResult.changeKind` (`'notes_geometry' | 'notes_velocity' | 'control_events' | 'mixed'`) controls minimal invalidation in `PianoRollController.applyDocumentChange()`:
  - **Velocity drag move:** redraws **only** `velocityCanvas` (`0` redraws on the other 6 canvases).
  - **Velocity commit (`SetNoteVelocitiesCommand`):** updates `NoteSpatialIndex` in place via `updateNotesInPlace()` (`O(K log N)`, no re-sort or `prefixMaxEnd` rebuild) and redraws **only** `velocityCanvas` + `notesCanvas`.
  - **CC64 edit (within `duration_ticks`):** rebuilds `ControlEventIndex` and redraws **only** `cc64Canvas` (`gridCanvas`/`rulerCanvas` dirty only if `duration_ticks` grew).
  - **Playback advance (`rAF`):** updates `velocityPlayheadEl` and `cc64PlayheadEl` transforms only — **`0`** `velocityCanvas` and **`0`** `cc64Canvas` redraws across 60 playback frames.
- **Docking & Layout Stability:** The expression inspector bar (fixed `min-h-[36px]`), Velocity Lane, and CC64 Lane dock **below** the fixed `h-[540px]` main Piano Roll container (`containerRef`). Toggling, collapsing, expanding, or vertically resizing (`56..280 px`) lanes never shifts `gridCanvas.top` or `gridCanvas.height`. Hiding/collapsing a lane zeros the detached canvas backing store (`width = height = 0`) to release memory immediately.

### Decision 4 — CC64 Canonical Re-Pedaling & Stuck-Pedal Hardening in `@mis/piano-playback`
- **Same-timestamp ordering:** Both `compareControlEventsCanonical` (`@mis/piano-roll`) and `compareCompiledEvents` (`@mis/piano-playback`) order `sustain_pedal` events at an identical tick as **OFF (`< 64`) before ON (`>= 64`)** (then `event_id`), modeling real acoustic piano re-pedaling cleanly.
- **`midi_cc` #64 normalization:** `compileScoreEvents` maps `type === 'midi_cc' && controller_number === 64` to `controlType: 'sustain_pedal'` at compile time without mutating Music IR.
- **Duration guard:** `buildUpdatedDocument` and `buildUpdatedDocumentWithControls` scan all tracks' `control_events[].tick` so deleting notes never shrinks `duration_ticks` below a later CC64 event.
- **Zero stuck pedal across lifecycle boundaries:** `LookAheadScheduler` now calls `renderer.allNotesOff(...)` on `load()` (if `pedalDown || sustainedVoiceCount > 0`), `start(0)` (if `pedalDown`), and natural end-of-score (if active/sustained notes or `pedalDown`), in addition to existing stop/seek/loop resets.

### Decision 5 — Single-Context, Zero-Second-Scheduler Piano Keyboard Audition
- `PianoAuditionController` directly accepts the **exact same `AudioClockPort` (`WebAudioClockAdapter`) and `PianoAudioRenderer`** returned by `createWebAudioPlaybackEngine()` — creating **zero** second `AudioContext` and **zero** second scheduler (verified `window.__audioCtxCount === 1` in Playwright).
- Live audition voices use unique `audition_<midi>_<seq>` note IDs and `trackId: '__audition__'` so they never collide with score playback IDs.
- **Async resume cancellation guard:** Each `noteOn` stamps a monotonic `token` and `cancelled` flag; if `noteOff`, pointer cancel, `blur`, `visibilitychange`, `Escape`, or `dispose` occurs while `clock.resume()` or `renderer.initialize()` is awaiting (or if `resume()` rejects / leaves `clock.state !== 'running'`), the press is discarded once with **zero** orphaned `noteOn` and **zero** double-counted cancellation diagnostics.
- **Bounded polyphony:** Enforces `maxSimultaneousKeys` (default `16`, oldest-key steal).
- **Lifecycle safety:** `PianoRollWorkspace` wires `AudioContext.statechange` (`handleAudioStateChange`), `window.blur`, and `document.visibilitychange` (`releaseAllAudition`). `PianoAuditionController.dispose()` releases held audition voices without disposing the shared clock or renderer (which remain owned by `PianoPlaybackEngine`).
- **Strictly non-mutating:** Audition works identically in `readOnly` mode (e.g., `VIEWER`) and never modifies Music IR, `CommandHistory`, selection, or `isDirty`.
