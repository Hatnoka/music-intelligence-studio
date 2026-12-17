# Piano Roll Editor Architecture — Music Intelligence Studio (Phase 06.1)

**Core Package:** [`@mis/piano-roll`](file:///d:/music/packages/piano-roll/src/index.ts) (UI-independent ESM TypeScript, zero React/Next.js/DOM dependencies in core logic)  
**Web Shell:** [`PianoRollWorkspace.tsx`](file:///d:/music/apps/web/src/features/piano-roll/PianoRollWorkspace.tsx) + [`scores/[scoreId]/page.tsx`](file:///d:/music/apps/web/src/app/workspaces/%5BworkspaceId%5D/projects/%5BprojectId%5D/scores/%5BscoreId%5D/page.tsx)  
**Related ADR:** [ADR-012-PIANO-ROLL-RENDERING-AND-EDITING.md](file:///d:/music/docs/architecture/ADR-012-PIANO-ROLL-RENDERING-AND-EDITING.md)  
**Maturity Status:** **Foundation Implemented & Automated-Verified (NOT Production-Ready)**

---

## 1. Three-Layer State Separation (Strict Invariant)

MIS enforces strict separation between three distinct lifecycles:

1. **Transient Editor State** ([editor-state.ts](file:///d:/music/packages/piano-roll/src/state/editor-state.ts)): active tool, snap division, viewport (`scrollX/Y`, `pixelsPerTick`, `rowHeightPx`), selection set, hovered note/pitch, marquee box, drag/resize/draw ghost previews, clipboard. **Never persisted and never mutates Music IR.**
2. **Command-Based Undo/Redo History** ([command-history.ts](file:///d:/music/packages/piano-roll/src/history/command-history.ts)): bounded stack (`maxEntries = 200`) of logical immutable `PianoRollCommand` operations (one multi-note drag = one command). Tracks `savedMarkerId` for accurate `isDirty()` across undo/redo. **Never alters persisted server revisions.**
3. **Persisted Canonical Music IR Revisions** ([revision-persistence.ts](file:///d:/music/packages/piano-roll/src/adapters/revision-persistence.ts)): immutable server revisions saved ONLY on explicit user Save (button or global `Ctrl/Cmd+S`, ignoring `e.repeat` and clean no-ops) via `POST /api/v1/workspaces/:workspaceId/scores/:scoreId/revisions` with `expectedParentRevisionId` + `expectedVersion` (PostgreSQL `FOR UPDATE` optimistic concurrency, HTTP `409 OPTIMISTIC_CONCURRENCY_CONFLICT` with preserved `details.{expectedParentRevisionId, currentRevisionId, currentVersion}`). `PianoRollController.saveRevision()` coalesces duplicate in-flight saves and preserves mid-flight local edits (keeping `isDirty` true via `CommandHistory.markSavedAt()`).

```mermaid
flowchart TB
    UI["Thin React Shell (apps/web)\nToolbar, Save/Conflict UI, 5 Canvas Elements"]
    CTRL["PianoRollController\n(Headless Orchestrator)"]
    STATE["Transient EditorStateStore\n(Selection, Viewport, Tool, Ghosts)"]
    CMD["Commands Layer (ONLY Music IR Mutator)\nCreate / Move / Resize / Delete / Duplicate / Paste"]
    HIST["CommandHistory\n(Bounded Undo/Redo + Grouping + Dirty Flag)"]
    IR["Canonical Music IR v1.0.0\n(@mis/music-ir — Immutable Document)"]
    IDX["NoteSpatialIndex\n(prefixMaxEnd O(log N + K) Culling)"]
    REND["3-Layer Grid Canvas + Keyboard + Ruler\n(Dirty Flags + rAF Overlay Loop)"]
    PB["PianoRollPlaybackBridge\n(@mis/piano-playback — Single Scheduler)"]
    API["ScoresController API (apps/api)\nRLS + RBAC + 3-Layer Validation + 409 OCC"]

    UI --> CTRL
    CTRL --> STATE
    CTRL --> CMD
    CMD --> HIST
    CMD --> IR
    IR --> IDX
    IDX --> REND
    CTRL --> PB
    CTRL --> API
    PB -. "getLivePlayheadTick() in rAF\n(Zero 60 Hz React re-renders)" .-> REND
```

---

## 2. Package Structure (`packages/piano-roll/src/`)

| Module | File(s) | Responsibility |
| :--- | :--- | :--- |
| **`core/`** | [pitch.ts](file:///d:/music/packages/piano-roll/src/core/pitch.ts), [viewport.ts](file:///d:/music/packages/piano-roll/src/core/viewport.ts), [coordinates.ts](file:///d:/music/packages/piano-roll/src/core/coordinates.ts), [snap.ts](file:///d:/music/packages/piano-roll/src/core/snap.ts), [timeline-grid.ts](file:///d:/music/packages/piano-roll/src/core/timeline-grid.ts) | 88-key SPN model (`C4 = MIDI 60`, `A0..C8`, 52 white / 36 black proportional spans), cursor-anchored zoom/scroll/fit, pure `(tick, midi) <-> (x, y)` projections, 11 straight/triplet snap divisions anchored to active measure `barStartTick`, multi-meter/multi-tempo grid generator with zoom-out thinning. |
| **`state/`** | [editor-state.ts](file:///d:/music/packages/piano-roll/src/state/editor-state.ts) | Framework-agnostic `EditorStateStore` holding strictly transient interaction state. |
| **`commands/`** | [types.ts](file:///d:/music/packages/piano-roll/src/commands/types.ts), [note-helpers.ts](file:///d:/music/packages/piano-roll/src/commands/note-helpers.ts), [commands.ts](file:///d:/music/packages/piano-roll/src/commands/commands.ts) | Immutable reversible commands preserving transcription provenance (`source_note_id`, `source_segment_id`, `confidence`, `metadata`), keeping `velocity: null` strictly `null` when absent, maintaining canonical `(onset_ticks ASC, pitch_midi ASC)` ordering, and incrementally updating derived seconds via `O(K log M)` tempo-segment binary search. |
| **`history/`** | [command-history.ts](file:///d:/music/packages/piano-roll/src/history/command-history.ts) | Bounded undo/redo stack, explicit command grouping (`beginGroup`/`commitGroup`), and `markSaved()`/`isDirty()` tracking. |
| **`performance/`** | [spatial-index.ts](file:///d:/music/packages/piano-roll/src/performance/spatial-index.ts) | `NoteSpatialIndex` with `Float64Array` `prefixMaxEnd` for `O(log N + K)` viewport culling and `O(log N + active)` playhead active-note queries with zero-allocation scratch arrays. |
| **`renderer/`** | [theme.ts](file:///d:/music/packages/piano-roll/src/renderer/theme.ts), [canvas-renderer.ts](file:///d:/music/packages/piano-roll/src/renderer/canvas-renderer.ts) | Minimalist dark DAW palette (distinct neutral styling for `velocity === null` vs velocity-colored bars when present) and 5 high-DPI Canvas 2D surfaces (`gridCanvas`, `notesCanvas`, `overlayCanvas`, `keyboardCanvas`, `rulerCanvas`). |
| **`interactions/`** | [hit-test.ts](file:///d:/music/packages/piano-roll/src/interactions/hit-test.ts) | Adaptive resize-handle hit-testing (`body`, `resize-left`, `resize-right`) and marquee intersection queries. |
| **`adapters/`** | [piano-roll-controller.ts](file:///d:/music/packages/piano-roll/src/adapters/piano-roll-controller.ts), [playback-bridge.ts](file:///d:/music/packages/piano-roll/src/adapters/playback-bridge.ts), [revision-persistence.ts](file:///d:/music/packages/piano-roll/src/adapters/revision-persistence.ts) | Headless controller, single-scheduler bridge to `@mis/piano-playback`, and optimistic concurrency HTTP adapter for Phase 05.4 `ScoresController`. |

---

## 3. Canonical Octave Convention & Zero-Rewrite Guarantees

- **Octave Standard:** Scientific Pitch Notation (**SPN**) where **MIDI 60 = `C4`**, **`A0` = MIDI 21**, **`C8` = MIDI 108** (`octave = Math.floor(midi / 12) - 1`). Canonical pitch storage remains Music IR integer `pitch_midi`.
- **Zero Modifications to Upstream Packages/Backend:**
  - `@mis/music-ir`: **0 lines changed** (schema v1.0.0 untouched; `MAX_MUSIC_IR_DOCUMENT_BYTES` remains `10 MiB`, see [ADR-013](file:///d:/music/docs/architecture/ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md)).
  - `@mis/piano-playback`: **0 lines changed** (`LookAheadScheduler` remains the sole audio scheduler).
  - `apps/api`: **0 new migrations or endpoints**; Phase 06.1.1 applied targeted hardening to existing files only:
    - [bootstrap-app.ts](file:///d:/music/apps/api/src/bootstrap-app.ts): runs Origin + signed double-submit CSRF middleware **before** JSON parsing and enforces a route-scoped body limit (`100 KiB` default for all non-score routes; `resolveMaxMusicIrDocumentBytes() + 64 KiB` = `10,551,296 bytes` exclusively for `POST /api/v1/workspaces/:workspaceId/scores` and `/revisions`).
    - [http-exception.filter.ts](file:///d:/music/apps/api/src/common/filters/http-exception.filter.ts): preserves plain-object `details` payloads (fixing stripped `409 OPTIMISTIC_CONCURRENCY_CONFLICT` `currentVersion`/`currentRevisionId` metadata) and maps `413` `entity.too.large` to `PAYLOAD_TOO_LARGE`.
    - [score.service.ts](file:///d:/music/apps/api/src/modules/music/score.service.ts): enforces `project.status === 'ACTIVE'` and `project.deletedAt === null` in both `createRevision` and `restoreRevision` (pre-check + `FOR SHARE` lock inside the `FOR UPDATE` transaction) returning HTTP `409 PROJECT_NOT_ACTIVE`.
