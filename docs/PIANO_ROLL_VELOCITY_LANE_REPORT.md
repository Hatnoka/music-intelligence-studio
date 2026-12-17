# Piano Roll Velocity Lane Report (Phase 06.2)

- **Status:** **`VERIFIED`** (automated unit, integration, 7-canvas Chromium benchmark, and full-stack Playwright E2E) — physical Safari/iOS/Android QA remains **`NOT TESTED`**.
- **Canonical Field:** `MusicIrNoteEvent.velocity` (`null | integer 1..127` in `@mis/music-ir` v1.0.0 — zero schema change).

---

## 1. Visual & Interaction Design

- **Docked Lane:** Positioned below the fixed `h-[540px]` Piano Roll grid and fixed `min-h-[36px]` Expression Inspector bar, sharing the exact `64 px` left axis gutter (`VEL`, `127 / 64 / 1`, collapse chevron, hide button) and horizontal viewport (`scrollX`, `pixelsPerTick`, `width`).
- **Collapsible & Resizable:** Default height `108 px`, vertically resizable via bottom drag handle (`56..280 px`), collapsible to `24 px`, or hidden completely via the `Velocity` toggle button. Hiding or collapsing zeros the canvas backing store (`width = height = 0`).
- **Two-Pass Stem Rendering:** [lane-renderer.ts](file:///d:/music/packages/piano-roll/src/renderer/lane-renderer.ts) queries `NoteSpatialIndex.queryByOnsetRangeInto` with a reusable scratch array, draws unselected stems first and selected stems on top (skipping the 2-pass sort when `count > 2000` to cap extreme zoom-out CPU), and displays a numeric badge on hover/drag.
- **Explicit `velocity: null` Rendering:** Notes with `velocity: null` draw as a **dashed vertical stem + hollow diamond** at visual reference height `80` (`NULL_VELOCITY_VISUAL_REF = 80`), clearly distinguishing unset AI-transcribed dynamics from an explicit numeric velocity of `80` without ever writing `80` back to Music IR.

---

## 2. Editing Semantics & `velocity: null` Policy

| Operation | Behavior | Undo/Redo | Music IR Mutation |
| :--- | :--- | :--- | :--- |
| Load AI score (`velocity: null`) | Rendered as dashed stem + hollow diamond at ref `80` | N/A | **None** (`null` stays `null`) |
| Single stem click / drag | Sets explicit integer `1..127` | Single `SetNoteVelocitiesCommand` step; undo restores exact `null` or previous int | Committed on `pointerup` |
| Multi-note drag (numeric anchor, mixed selection) | Relative shift `v + (pointerVel - anchorOrig)` clamped `1..127` on numeric notes; **untouched `null` AI notes remain `null`** | Single command step | Committed on `pointerup` |
| Multi-note drag (all selected are `null`) | Sets all selected notes to `pointerVel` | Single command step; undo restores all `null` | Committed on `pointerup` |
| Multi-note drag (`null` anchor, mixed selection) | Edits only the dragged `null` note so existing numeric notes are not overwritten | Single command step | Committed on `pointerup` |
| Inspector numeric input (`1..127`) + `Enter` / `Set` / `blur` | Sets all selected notes to clamped integer | Single command step | Immediate on commit |
| Inspector `Set null` button | Resets all selected notes explicitly back to `null` | Single command step; undo restores previous values | Immediate |
| `New note vel` selector | Defaults to **`Unset (null)`**; options `64 (mp)`, `80 (mf)`, `96 (f)`, `112 (ff)`. Applies **only** to newly drawn manual notes; never alters existing notes. | `CreateNotesCommand` undo | Only when drawing new note |
| Copy / Paste / Duplicate | Preserves both exact numeric velocities and exact `null` | Standard command undo | On paste/duplicate |
| Delete note | Removes note and its spatial-index/velocity stem atomically | Standard command undo | On delete |
| Invalid velocity (`0`, `-1`, `128`, `64.5`, `NaN`, `Infinity`) | Rejected by `validateVelocityValue()` (`PianoRollCommandError`) | N/A | Rejected |
| Read-only (`VIEWER`) | Stem drag & inspector controls disabled; selection/readout still works | N/A | **Blocked** |

---

## 3. Verification Evidence

- **Unit & Integration ([piano-roll-expression.spec.ts](file:///d:/music/packages/piano-roll/test/piano-roll-expression.spec.ts), Tests 1, 4, 5):**
  - Verified `null` preservation, invalid value rejection (`0, -1, 128, 64.5, NaN, Infinity`), coordinate round-trip (`1, 32, 64, 80, 100, 127`), single drag + undo restoring `null`, mixed relative multi-note drag (`60 -> 75`, `100 -> 115`, `null -> null`), all-null drag, `Set null` + undo/redo, copy/paste/duplicate preserving `[null, 60]`, delete cleanup, and `defaultNewNoteVelocity = 96` affecting only the newly drawn note.
  - Verified playback integration: `n_null` emitted `rawVelocity: null, velocitySource: 'renderer_default'`; edited `n_edit` emitted `rawVelocity: 118, resolvedVelocity: 118, velocitySource: 'music_ir'`.
  - Verified selective redraws: velocity `pointermove` redrew `velocityCanvas` only (`0` redraws on `grid`, `notes`, `overlay`, `keyboard`, `ruler`, `cc64`); velocity commit redrew `velocityCanvas` + `notesCanvas` only (`0` on the other 5).
- **Full-Stack Playwright E2E ([phase06-2-expression-e2e.mjs](file:///d:/music/scripts/e2e/phase06-2-expression-e2e.mjs), Suite 1 & 5):**
  - Dragged `ai_null_a` to `115`, batch-edited `num_a` & `num_b` to `112` via inspector, drew manual note with `defaultNewNoteVelocity = 96`, saved via `Ctrl+S` (`201`), reloaded page, verified via live PG17 API that `ai_null_a.velocity === 115`, `ai_null_a.source_note_id === 'bp_1'`, untouched `ai_null_b.velocity === null`, `num_a/b === 112`, manual note `=== 96`, and `Set null` + `Ctrl+Z` / `Ctrl+Y` worked end-to-end.
  - Verified HTTP `409` conflict preserved unsaved velocity `42` in Context B while leaving Context A's `105` intact on the server, and `VIEWER` could not mutate velocity (`105` unchanged, `0` `POST /revisions`).
