# Piano Roll Expression & Audition Architecture (Phase 06.2)

- **Package Scope:** `@mis/piano-roll` (UI-independent core), `@mis/piano-playback` (targeted CC64 edge-case fixes), `apps/web` (thin React presentation shell).
- **Unchanged Foundations:** `@mis/music-ir` (`v1.0.0`, `0` lines changed), `apps/api` (`0` lines changed), PostgreSQL schema (`0` migrations), `MAX_MUSIC_IR_DOCUMENT_BYTES = 10 MiB` ([ADR-013](file:///d:/music/docs/architecture/ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md)).
- **Decision Record:** [ADR-014-PIANO-ROLL-EXPRESSION-AND-AUDITION.md](file:///d:/music/docs/architecture/ADR-014-PIANO-ROLL-EXPRESSION-AND-AUDITION.md).

---

## 1. High-Level Architecture

```mermaid
flowchart TB
  subgraph Canonical["Canonical Music IR v1.0.0 (@mis/music-ir — UNCHANGED)"]
    DOC["MusicIrScoreDocument\n• track.notes[].velocity (null | 1..127)\n• track.control_events[] (sustain_pedal, CC64, 0..127)"]
  end

  subgraph Core["@mis/piano-roll (Zero React / Next.js Imports)"]
    CMD["Immutable Commands\nSetNoteVelocitiesCommand\nCreate/Move/Update/DeleteControlEventsCommand"]
    HIST["CommandHistory (Undo/Redo, cap 200)"]
    NI["NoteSpatialIndex\nupdateNotesInPlace O(K log N)\nqueryByOnsetRangeInto"]
    CI["ControlEventIndex\nqueryVisibleInto\ngetEffectiveEventBeforeTick"]
    CTRL["PianoRollController\nSelective Dirty Flags (changeKind)\nSingle rAF Loop"]
    AUD["PianoAuditionController\nToken-guarded async resume()\nmaxSimultaneousKeys = 16"]
    LR["lane-renderer.ts\nrenderVelocityLaneCanvas\nrenderCc64LaneCanvas"]
  end

  subgraph Playback["@mis/piano-playback (Single Scheduler & AudioContext)"]
    ENG["PianoPlaybackEngine + LookAheadScheduler\n(OFF < 64 before ON >= 64, end/load allNotesOff)"]
    CLK["WebAudioClockAdapter (1 AudioContext)"]
    RND["PianoAudioRenderer\n(WebAudioPianoSynthesizer / future SamplePianoRenderer)"]
  end

  subgraph UI["apps/web — PianoRollWorkspace.tsx (Thin Shell)"]
    GRID["Fixed h-[540px] 5-Canvas Surface\n(grid, notes, overlay, keyboard, ruler)"]
    BAR["Fixed min-h-[36px] Expression Controls & Inspector"]
    VL["Velocity Lane (Canvas + CSS translate3d playhead)"]
    CL["CC64 Lane (Canvas + CSS translate3d playhead)"]
  end

  DOC <--> CMD
  CMD <--> HIST
  CMD --> CTRL
  CTRL --> NI
  CTRL --> CI
  CTRL --> LR
  CTRL --> AUD
  CTRL --> ENG
  ENG --> CLK
  ENG --> RND
  AUD -. "reuses exact same\n(zero 2nd context)" .-> CLK
  AUD -. "audition_<midi>_<seq>" .-> RND
  CTRL --> GRID
  CTRL --> VL
  CTRL --> CL
  UI --> BAR
```

---

## 2. Module Map & File Inventory

| File | Role |
| :--- | :--- |
| [commands/types.ts](file:///d:/music/packages/piano-roll/src/commands/types.ts) | Adds `CommandChangeKind` (`'notes_geometry' \| 'notes_velocity' \| 'control_events' \| 'mixed'`), 5 expression command types, optional control result fields, and `INVALID_CONTROL_EVENT` / `DUPLICATE_CONTROL_EVENT_ID` error codes. |
| [commands/note-helpers.ts](file:///d:/music/packages/piano-roll/src/commands/note-helpers.ts) | `SUSTAIN_PEDAL_CC_NUMBER = 64`, `SUSTAIN_PEDAL_ON_THRESHOLD = 64`, canonical OFF-before-ON `compareControlEventsCanonical`, strict integer validators, safe ID generation, `buildUpdatedDocumentWithControls`, and control-aware `duration_ticks` guard. |
| [commands/expression-commands.ts](file:///d:/music/packages/piano-roll/src/commands/expression-commands.ts) | Reversible `SetNoteVelocitiesCommand`, `CreateControlEventsCommand`, `MoveControlEventsCommand`, `UpdateControlEventValuesCommand`, `DeleteControlEventsCommand`. |
| [commands/commands.ts](file:///d:/music/packages/piano-roll/src/commands/commands.ts) | `CompositeCommand` merges control event IDs, `nextControlSelection`, and `changeKind`. |
| [performance/spatial-index.ts](file:///d:/music/packages/piano-roll/src/performance/spatial-index.ts) | `updateNotesInPlace(nextNotes, affectedIds)` (`O(K log N)`) and `queryByOnsetRangeInto(startTick, endTick, out)` (zero per-frame heap allocation). |
| [performance/control-index.ts](file:///d:/music/packages/piano-roll/src/performance/control-index.ts) | Sorted binary-search `ControlEventIndex` (`rebuild`, `queryVisibleInto`, `getEffectiveEventBeforeTick`, `getEffectiveEventAtOrBeforeTick`, `getById`). |
| [interactions/hit-test.ts](file:///d:/music/packages/piano-roll/src/interactions/hit-test.ts) | `velocityToLaneY`, `laneYToVelocity`, `cc64ToLaneY`, `laneYToCc64`, `hitTestPianoKeyboard` (black keys first, then `PIANO_WHITE_KEY_SPANS`), `hitTestVelocityStem`, `hitTestCc64Event`. |
| [state/editor-state.ts](file:///d:/music/packages/piano-roll/src/state/editor-state.ts) | `LaneConfig`, `ExpressionLanesState`, `defaultNewNoteVelocity` (default `null`), `focusedKeyboardMidi`, `hoveredVelocityNoteId`, `selectedControlEventIds`, `hoveredControlEventId`, `transientVelocityOverrides`, `transientControlGhosts`, `suppressedControlEventIds`. |
| [renderer/lane-renderer.ts](file:///d:/music/packages/piano-roll/src/renderer/lane-renderer.ts) | `renderVelocityLaneCanvas` and `renderCc64LaneCanvas` with dashed/hollow `null` representation, step-function CC64 envelope, ON tint, threshold guide, and hover/drag value badges. |
| [renderer/canvas-renderer.ts](file:///d:/music/packages/piano-roll/src/renderer/canvas-renderer.ts) | Optional `focusedMidi` focus ring indicator on `renderKeyboardCanvas`. |
| [adapters/audition-controller.ts](file:///d:/music/packages/piano-roll/src/adapters/audition-controller.ts) | `PianoAuditionController` sharing `AudioClockPort` + `PianoAudioRenderer` with token-guarded async `resume()` and bounded polyphony. |
| [adapters/piano-roll-controller.ts](file:///d:/music/packages/piano-roll/src/adapters/piano-roll-controller.ts) | Orchestrates lane refs (with backing-store release on detach), selective dirty-flag `applyDocumentChange`, velocity/CC64/keyboard pointer handlers, `rAF` CSS playhead sync, and telemetry counters. |
| [events/event-compiler.ts](file:///d:/music/packages/piano-playback/src/events/event-compiler.ts) | Same-tick `sustain_pedal` OFF-before-ON ordering and `midi_cc` #64 compile-time normalization. |
| [scheduler/lookahead-scheduler.ts](file:///d:/music/packages/piano-playback/src/scheduler/lookahead-scheduler.ts) | `allNotesOff` cleanup on `load()`, `start(0)`, and natural end-of-score when pedal/sustained voices are active. |
| [PianoRollWorkspace.tsx](file:///d:/music/apps/web/src/features/piano-roll/PianoRollWorkspace.tsx) | Wires shared `wired.clock` & `wired.renderer`, interruption/blur/visibility cleanup, docked expression bar & collapsible/resizable lanes, synced wheel listeners, and accessible 88-key keyboard handlers. |

---

## 3. Selective Dirty-Flag Redraw Matrix

| User / System Action | `grid` | `notes` | `overlay` | `ruler` | `keyboard` | `velocity` | `cc64` | Lane Playhead `<div>` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Playhead advances (`rAF`) | — | — | Yes | Yes | Only if active pitch set changes | **No (`0`)** | **No (`0`)** | `translate3d(px,0,0)` |
| Velocity stem drag (`pointermove`) | **No** | **No** | **No** | **No** | **No** | **Yes** | **No** | — |
| Velocity commit (`pointerup` / inspector) | **No** | Yes | **No** | **No** | **No** | **Yes** | **No** | — |
| CC64 edit (within `duration_ticks`) | **No** | **No** | **No** | **No** | **No** | **No** | **Yes** | — |
| CC64 edit (extends `duration_ticks`) | Yes | **No** | **No** | Yes | **No** | **No** | **Yes** | — |
| Keyboard audition (`noteOn`/`noteOff`) | **No** | **No** | **No** | **No** | **Yes** | **No** | **No** | — |
| Horizontal zoom / scroll | Yes | Yes | Yes | Yes | Yes | Yes | Yes | `translate3d(px,0,0)` |

---

## 4. State Separation & Persistence Contract

- **Canonical Music IR:** Mutated *only* via `CommandHistory` commands producing new immutable `MusicIrScoreDocument` instances. Persisted *only* when the user explicitly clicks **Save Revision** or presses `Ctrl/Cmd+S` (`expectedParentRevisionId` + `expectedVersion` optimistic concurrency).
- **Transient Editor State:** Lane visibility, collapse, height, selection, hover, drag previews (`transientVelocityOverrides`, `transientControlGhosts`), and `defaultNewNoteVelocity` never mark `isDirty` or create revisions.
- **Defects Caught & Fixed During Phase 06.2 Verification:**
  1. `LookAheadScheduler` could leak `pedalDown = true` across natural end-of-score, `load()`, or `start(0)` -> fixed via `allNotesOff` guards.
  2. `compileScoreEvents` broke same-tick CC64 ties arbitrarily by `eventId` -> fixed to OFF (`< 64`) before ON (`>= 64`).
  3. `PianoAuditionController.resumeAndTrigger` could double-increment `cancelledBeforeResumeCount` on release-before-resume and leave a ghost active pitch if `clock.state !== 'running'` post-resume -> fixed with `cancelled` flag and entry removal.
  4. `PianoRollWorkspace` clicking `Delete` on the CC64 inspector unmounted the focused button, returning browser focus to `document.body` so an immediate `Ctrl+Z` did not undo -> fixed by restoring `workspaceRef.current?.focus({ preventScroll: true })` on delete/clear buttons.
