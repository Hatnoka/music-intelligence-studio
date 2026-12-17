# Piano Roll Interaction & UX Design Specification (Phase 06.1)

**Implementation:** [piano-roll-controller.ts](file:///d:/music/packages/piano-roll/src/adapters/piano-roll-controller.ts), [hit-test.ts](file:///d:/music/packages/piano-roll/src/interactions/hit-test.ts), [PianoRollWorkspace.tsx](file:///d:/music/apps/web/src/features/piano-roll/PianoRollWorkspace.tsx)

---

## 1. Visual Layout (Minimalist Professional DAW)

- **Top Toolbar:** Editing tools (`Select`, `Draw`, `Erase`), Snap division dropdown (`1/1`..`1/32`, triplets, `Off`), Undo/Redo/Duplicate/Delete actions, Transport (`Play/Pause`, `Stop`, monospace `bar:beat:sub` playhead readout updated via DOM ref without React re-renders), Zoom/Fit controls, revision summary input, and explicit `Save Revision` button.
- **Top-Left Corner:** Canonical `PPQ` badge (tooltip shows `SPN: C4 = MIDI 60`).
- **Top Timeline Ruler (`32 px`):** Bar numbers, beat ticks, time signature badges (`4/4`, `3/4`, `6/8`), tempo badges (`♩=120`), and clickable/draggable amber playhead handle.
- **Left Piano Keyboard (`64 px`):** Full 88-key `A0..C8` keyboard (52 proportional white keys + 36 black keys aligned 1:1 with MIDI pitch rows, `C1..C8` labels, active-playback & hover row highlights).
- **Center 3-Layer Note Grid:** Alternating white/black row shading, octave boundary lines below every `C`, multi-meter bar/beat/subdivision lines, culled note rectangles, transient drag ghosts, active sounding highlights, and playhead line.
- **Bottom Status Bar:** Total notes, selected count, persisted score version, unsaved-changes indicator (`● unsaved changes`), pitch convention, and zoom shortcut hint.
- **Explicit UI States:** Loading (`Loading verified Music IR revision...`), Empty track hint, Error banner with Retry, Read-Only banner (when lacking `project.update` or project is archived/deleted), Disabled toolbar actions, and HTTP `409` Conflict banner preserving unsaved edits with `Reload Latest Revision`.

---

## 2. Unified Input Model (Mouse, Trackpad, Pen & Touch) & Conflict Prevention

All grid and ruler interactions use W3C **Pointer Events** (`setPointerCapture` + `touch-none`) governed by a strict single-active-session `DragSession` state machine (`move | resize | draw | marquee`), preventing gesture collisions:

| Input / Gesture | Tool / Context | Action | Conflict Guard |
| :--- | :--- | :--- | :--- |
| **Click note body** | `Select` | Select note (`Ctrl/Cmd+Click` toggles multi-select) | Distinguishes body vs edges via adaptive `7 px` handle (scales to `25%` width on tiny notes). |
| **Drag note body** | `Select` | Move all selected notes `(deltaTicks, deltaPitch)` with live ghost preview | Clamps group delta uniformly to preserve relative intervals; commits **1** logical command on `pointerup`. |
| **Drag left/right note edge** | `Select` | Resize selected notes (`duration >= max(1, snapStep)`) | Cursor switches to `ew-resize` on hover; clamped at tick `0` on left edge. |
| **Drag empty grid** | `Select` | Marquee rectangular multi-selection (`Ctrl/Cmd`/`Shift` additive) | Clears previous selection unless modifier held. |
| **Click or drag grid** | `Draw` | Create snapped note (`velocity: null`, duration defaults to snap step or dragged end) | Live ghost preview; commits `CreateNotesCommand` on `pointerup`. |
| **Click note** | `Erase` | Delete clicked note (`DeleteNotesCommand`) | Blocked when `readOnly === true`. |
| **Click / drag ruler** | Any | Snap-seek playhead and forward to `PianoPlaybackEngine.seek()` | Isolated canvas above grid. |
| **Wheel / Trackpad 2-finger pan** | Any | Horizontal & vertical scroll (`Shift+Wheel` swaps to horizontal) | Non-passive listener (`preventDefault()`). |
| **`Ctrl/Cmd + Wheel`** | Any | Cursor-anchored horizontal zoom (tick under pointer stays fixed) | Prevents browser page zoom. |
| **`Alt + Wheel`** | Any | Cursor-anchored vertical zoom (pitch row under pointer stays fixed) | Independent vertical density control. |
| **2-finger Touch Pinch** | Any (touch) | Cursor-anchored horizontal zoom centered between touches | Immediately cancels any in-progress 1-finger `DragSession`. |

---

## 3. Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Space` | Toggle Play / Pause |
| `V` / `B` / `E` | Switch tool: Select / Draw / Erase |
| `Ctrl/Cmd + Z` | Undo |
| `Ctrl/Cmd + Y` or `Ctrl/Cmd + Shift + Z` | Redo |
| `Delete` / `Backspace` | Delete selected notes |
| `Ctrl/Cmd + D` | Duplicate selected notes |
| `Ctrl/Cmd + C` / `Ctrl/Cmd + V` | Copy selected / Paste at playhead |
| `Ctrl/Cmd + A` | Select all notes in active track |
| `F` / `Shift + F` | Fit to Project / Fit to Selection |
| `Escape` | Cancel active drag (no command committed) or clear selection |
