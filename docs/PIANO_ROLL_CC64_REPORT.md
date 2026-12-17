# Piano Roll Sustain Pedal (CC64) Lane Report (Phase 06.2)

- **Status:** **`VERIFIED`** (automated unit, integration, `@mis/piano-playback` CC64 edge-case tests, 7-canvas Chromium benchmark, and full-stack Playwright E2E) — physical Safari/iOS/Android QA remains **`NOT TESTED`**.
- **Canonical Field:** `MusicIrTrack.control_events[]` (`type: 'sustain_pedal'`, `controller_number: 64`, `value: 0..127`, `tick >= 0`, `<= duration_ticks` — zero schema change).

---

## 1. Visual & Interaction Design

- **Docked Lane:** Positioned beneath the Velocity Lane (`84 px` default height, vertically resizable `56..280 px`, collapsible to `24 px`, toggleable via `Sustain CC64`). Shares the `64 px` left axis gutter (`CC64`, `ON / 64 / OFF`) and exact horizontal viewport with the Piano Roll grid and Velocity Lane.
- **Step-Function Envelope:** [lane-renderer.ts](file:///d:/music/packages/piano-roll/src/renderer/lane-renderer.ts) queries `ControlEventIndex.getEffectiveEventBeforeTick(startTick)` so a pedal held down before the left edge of the viewport accurately carries across the visible region, draws a dashed threshold line at `64`, tints `ON (>= 64)` regions emerald, plots solid (`ON`) and hollow (`OFF`) circular node handles, and shows a value badge on hover/drag.
- **Zero Fabrication:** Scores without pedal events start with `0 CC64` (`control_events: []`); no synthetic sustain events are ever inserted.

---

## 2. Editing Semantics & Validation

| Operation | Behavior | Undo/Redo |
| :--- | :--- | :--- |
| Click empty lane (upper/lower half) | Creates snapped `sustain_pedal` (CC64) event with `127` (if `y` maps to `>= 64`) or `0` (`< 64`) | `CreateControlEventsCommand` |
| `Shift+Click` empty lane | Creates snapped CC64 event with exact integer `0..127` (half-pedal support in data model) | `CreateControlEventsCommand` |
| Drag node horizontally | Moves selected node(s) snapped to grid, clamped to `tick >= 0` preserving relative spacing | `MoveControlEventsCommand` |
| Drag node vertically (`>= 4 px` deadzone) | Updates selected node value(s) clamped to `0..127` | `UpdateControlEventValuesCommand` (or `CompositeCommand` if also moved) |
| Double-click node | Toggles `>= 64 -> 0`, `< 64 -> 127` | `UpdateControlEventValuesCommand` |
| Inspector `ON (127)` / `OFF (0)` / numeric `0..127` | Updates all selected CC64 events | `UpdateControlEventValuesCommand` |
| Inspector `Delete` / `Delete` or `Backspace` key | Deletes selected CC64 events; inspector button restores focus to `workspaceRef` so immediate `Ctrl+Z` undoes | `DeleteControlEventsCommand` |
| Erase tool (`E`) click on node | Deletes the hit CC64 event | `DeleteControlEventsCommand` |
| Same-timestamp re-pedaling | `compareControlEventsCanonical` sorts OFF (`< 64`) before ON (`>= 64`) before `event_id` | Preserved on undo/redo |
| Duration boundary protection | `buildUpdatedDocument` & `buildUpdatedDocumentWithControls` scan all `control_events[].tick` so deleting notes never shrinks `duration_ticks` below a later CC64 event | Preserved |
| Invalid inputs (`tick < 0`, `value < 0`, `value > 127`, float, duplicate ID) | Rejected by `validateControlTick` / `validateCcValue` / command checks | N/A |
| Read-only (`VIEWER`) | Create/move/update/delete blocked; inspector mutation controls disabled | N/A |

---

## 3. Playback Engine Hardening (`@mis/piano-playback`)

Two real CC64 edge-case gaps found during Phase 06.2 inspection were fixed:

1. **Same-tick re-pedaling & `midi_cc` #64 alias ([event-compiler.ts](file:///d:/music/packages/piano-playback/src/events/event-compiler.ts)):** `compareCompiledEvents` now orders same-tick `sustain_pedal` events OFF (`< 64`) before ON (`>= 64`) before `eventId`, and normalizes `type === 'midi_cc' && controller_number === 64` to `controlType: 'sustain_pedal'` at compile time without mutating Music IR.
2. **Stuck-pedal cleanup ([lookahead-scheduler.ts](file:///d:/music/packages/piano-playback/src/scheduler/lookahead-scheduler.ts)):** Added `renderer.allNotesOff(...)` calls on `load()` (when `pedalDown || sustainedVoiceCount > 0`), `start(0)` (when `pedalDown`), and natural end-of-score (when active/sustained voices or `pedalDown`), preventing sustain from bleeding across score reloads or consecutive playback runs.

---

## 4. Verification Evidence

- **`@mis/piano-playback` Test 16 ([piano-playback.spec.ts](file:///d:/music/packages/piano-playback/test/piano-playback.spec.ts)):** Passed (`27/27` suite total, exit `0`) — verified seek into pedal ON, same-tick re-pedaling OFF-before-ON, natural end-of-score with pedal ON, loop boundary reset + `midi_cc` #64 alias at exact threshold `64`, and score reload reset.
- **`@mis/piano-roll` Tests 2, 4, 5 ([piano-roll-expression.spec.ts](file:///d:/music/packages/piano-roll/test/piano-roll-expression.spec.ts)):** Passed (`17/17` suite total, exit `0`) — verified validation, coordinate round-trip, click/Shift+click, same-tick OFF-before-ON ordering, `ControlEventIndex.getEffectiveEventBeforeTick` / `AtOrBeforeTick`, double-click toggle, `duration_ticks` preservation when deleting notes, multi-select move clamping, `Delete` key, undo/redo, selective dirty-flag redraw isolation (`0` notes/velocity/keyboard redraws), playback sustain hold/release until `pedal_up`, seek into pedal ON + stop reset, loop reset, `409` conflict preservation, and read-only guard.
- **Full-Stack Playwright E2E ([phase06-2-expression-e2e.mjs](file:///d:/music/scripts/e2e/phase06-2-expression-e2e.mjs), Suite 2 & 5):** Passed — created ON@0 (`127`), OFF@1920 (`0`), Shift+click@960, double-click toggled@0 + undo, inspector updated@960 to `64`, clicked `Delete` + `Ctrl+Z` undo, dragged `960 -> 1440`, saved via `Ctrl+S` (`201`), reloaded page, verified live API persisted `[[0,127],[1440,64],[1920,0]]` with `type: 'sustain_pedal', controller_number: 64`. Verified `409` conflict kept Context B's 2 local CC64 events while preserving Context A's 1 event, and `VIEWER` could not add CC64 events.
