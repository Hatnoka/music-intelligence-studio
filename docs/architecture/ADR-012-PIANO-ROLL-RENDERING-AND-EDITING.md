# ADR-012: Piano Roll Rendering, Spatial Indexing & Immutable Command Architecture (Phase 06.1)

- **Status:** Accepted (Phase 06.1 Foundation)
- **Date:** December 2026
- **Deciders:** Senior Music Software Architect, Senior Frontend Engineer, Performance Engineer
- **Related Documents:** [PIANO_ROLL_ARCHITECTURE.md](file:///d:/music/docs/PIANO_ROLL_ARCHITECTURE.md), [PIANO_ROLL_PERFORMANCE_REPORT.md](file:///d:/music/docs/PIANO_ROLL_PERFORMANCE_REPORT.md), [ADR-009-CANONICAL-MUSIC-IR-AND-STORAGE.md](file:///d:/music/docs/architecture/ADR-009-CANONICAL-MUSIC-IR-AND-STORAGE.md), [ADR-010-PIANO-PLAYBACK-AUDIO-RENDERER.md](file:///d:/music/docs/architecture/ADR-010-PIANO-PLAYBACK-AUDIO-RENDERER.md)

---

## 1. Context

Phase 06.1 requires a professional 88-key Piano Roll Editor consuming Canonical Music IR v1.0.0 directly, scaling to 10,000–50,000 note events, staying framework-independent in its editing core, synchronizing with `@mis/piano-playback` without a second scheduler, and persisting edits via existing Phase 05.4 optimistic-concurrency revisions.

## 2. Decisions

1. **5-Canvas Layered HTML5 Canvas 2D Renderer (vs DOM/SVG or WebGL):**
   - DOM/SVG degrades above ~1,000–2,000 notes due to browser layout/style invalidation.
   - WebGL adds shader/text-atlas complexity unnecessary for crisp 2D axis-aligned rectangles and pitch labels.
   - Separating the grid into **3 stacked Canvas 2D layers** (`gridCanvas`, `notesCanvas`, `overlayCanvas`) plus dedicated `keyboardCanvas` and `rulerCanvas` eliminates note-layer redraws completely during active playhead playback (`0` note redraws across 60 play frames on 50,000 notes; `0.025 ms` avg playhead CPU frame time in Chromium 159).
2. **`prefixMaxEnd` Augmented Sorted `NoteSpatialIndex`:**
   - Binary search over `Float64Array` `prefixMaxEnd` guarantees `O(log N + K)` viewport culling (`5.70 µs` avg at 50,000 notes) without missing ultra-long sustained notes that begin hundreds of bars left of the viewport.
3. **Immutable `PianoRollCommand` + Bounded `CommandHistory` + Incremental Derived Seconds:**
   - Commands are the sole mutation boundary for `MusicIrScoreDocument`, returning new immutable documents preserving `source_note_id`, `source_segment_id`, `confidence`, and `velocity: null`.
   - Updating derived seconds only on modified notes (`O(K log M)` via pre-built `TempoSegment[]`) keeps 10-note moves inside a 50,000-note score under `10 ms` (vs re-scanning all 50,000 notes).
4. **Canonical Octave Labeling (SPN: `C4 = MIDI 60`):**
   - Standardized across MIS (`octave = Math.floor(midi / 12) - 1`; `A0 = 21`, `C8 = 108`), with Music IR `pitch_midi` as sole canonical pitch representation.
5. **Reuse Existing Phase 05.4 `ScoresController` API:**
   - Zero new database tables or backend endpoints; edits persist as immutable revisions using `expectedParentRevisionId` + `expectedVersion` (`HTTP 409` optimistic concurrency preserves unsaved client edits).
