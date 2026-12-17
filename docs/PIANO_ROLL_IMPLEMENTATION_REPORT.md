# Piano Roll Editor Implementation Report — Phase 06.1

**Maturity Classification:** **Foundation Implemented & Automated-Verified** *(Explicitly **NOT** Production-Ready until live full-stack E2E browser QA, physical HiDPI/touch device QA, and Phase 06.2+ usability polish complete.)*

---

## 1. Status Breakdown (Section 19)

- **IMPLEMENTED & VERIFIED (Automated):**
  - Standalone UI-independent `@mis/piano-roll` package (`core/`, `state/`, `commands/`, `history/`, `performance/`, `renderer/`, `interactions/`, `adapters/`).
  - Standard 88-key SPN piano model (`A0=21..C8=108`, `C4=60`, `52` white / `36` black keys) with proportional 1:1 row-aligned keyboard geometry.
  - Multi-meter & multi-tempo timeline grid & 11-division musical snap engine (`whole`, `half`, `quarter`, `eighth`, `sixteenth`, `thirty_second`, `half_triplet`, `quarter_triplet`, `eighth_triplet`, `sixteenth_triplet`, `off`).
  - Immutable reversible commands (`CreateNotesCommand`, `MoveNotesCommand`, `ResizeNotesCommand` L/R, `DeleteNotesCommand`, `DuplicateNotesCommand`, `PasteNotesCommand`, `CompositeCommand`) preserving transcription provenance and `null` velocity.
  - Bounded `CommandHistory` (`200` entries), grouping, and `markSaved()`/`isDirty()` tracking.
  - `NoteSpatialIndex` (`prefixMaxEnd` `O(log N + K)` viewport culling with zero-allocation scratch arrays).
  - 5-Canvas layered renderer (`grid`, `notes`, `overlay`, `keyboard`, `ruler`) with dirty flags + `rAF` overlay loop (zero 60 Hz React playhead updates).
  - Single-scheduler `PianoRollPlaybackBridge` integrated directly with `@mis/piano-playback` (`0` changes to `LookAheadScheduler` or `PianoAudioRenderer`).
  - `HttpScoreRevisionPersistenceAdapter` wired to existing Phase 05.4 `ScoresController` API with HTTP `409 OPTIMISTIC_CONCURRENCY_CONFLICT` protection (`0` backend migrations or API changes).
  - Thin React DAW editor shell [`PianoRollWorkspace.tsx`](file:///d:/music/apps/web/src/features/piano-roll/PianoRollWorkspace.tsx), [`ScoresListPanel.tsx`](file:///d:/music/apps/web/src/features/piano-roll/ScoresListPanel.tsx), route [`scores/[scoreId]/page.tsx`](file:///d:/music/apps/web/src/app/workspaces/%5BworkspaceId%5D/projects/%5BprojectId%5D/scores/%5BscoreId%5D/page.tsx), and updated project page tab in [`projects/[projectId]/page.tsx`](file:///d:/music/apps/web/src/app/workspaces/%5BworkspaceId%5D/projects/%5BprojectId%5D/page.tsx).
  - Unit, integration, optimistic-concurrency persistence, 1k/10k/50k Node benchmarks, and real Headless Chromium 159 interaction & Canvas 2D benchmarks.
- **IMPLEMENTED (Pending Physical Hardware Verification):**
  - 2-finger touch pinch-to-zoom state machine (`NOT TESTED` on physical iPad/Android).
  - HiDPI DPR Canvas scaling (`NOT TESTED` on physical Retina/4K GPU display).
- **NOT TESTED:**
  - Full-stack browser E2E (`apps/web` <-> `apps/api` <-> PostgreSQL) authenticated save/conflict flow.
  - Physical macOS Safari, iOS Safari, Android Chrome pointer/wheel ergonomics.
- **BLOCKED:**
  - None for Phase 06.1 foundation scope (existing Phase 05.4 backend revision API was already complete and sufficient).

---

## 2. Bugs Caught & Fixed During Verification

1. **Triplet Snap-Step Off-by-2× (Caught by Unit Test #3):** Initial `getSnapStepTicks` returned `(ppq * 8) / 3` for `half_triplet` instead of `(ppq * 4) / 3` (`3 × 640 = 1920` ticks = 1 whole note). Corrected all 4 triplet formulas (`half_triplet = 4/3 ppq`, `quarter_triplet = 2/3 ppq`, `eighth_triplet = ppq / 3`, `sixteenth_triplet = ppq / 6`) and verified at `480 PPQ` (`640`, `320`, `160`, `80` ticks).
2. **ESLint `no-useless-assignment` in `ResizeNotesCommand`:** Cleaned up redundant initializer on `nextDuration`.
3. **50,000-Note JSON Serialization Ceiling Discovery:** 50,000 full Music IR JSON notes serialize to `11,707,615 bytes` (`11.17 MiB`, `> 10 MiB` default `MAX_MUSIC_IR_DOCUMENT_BYTES`), documented in [PIANO_ROLL_PERFORMANCE_REPORT.md](file:///d:/music/docs/PIANO_ROLL_PERFORMANCE_REPORT.md) and scoped cleanly via explicit `maxDocumentBytes` in the 50k stress benchmark.
4. **Unknown ESLint Disable Directive in `PianoRollWorkspace.tsx` (Caught by `pnpm lint`):** `@mis/config-eslint` does not register `eslint-plugin-react-hooks`, so `// eslint-disable-next-line react-hooks/exhaustive-deps` failed with `Definition for rule 'react-hooks/exhaustive-deps' was not found`. Removed the directive and tightened the JSDoc wording from `60 FPS Canvas` to `rAF`-driven Canvas, then re-ran `@mis/web` build, `pnpm typecheck`, and `pnpm lint` (all `0` errors).

---

## 3. Known Limitations & Technical Debt

1. **Default Playback Renderer in Web Shell:** `PianoRollWorkspace` currently attaches `createWebAudioPlaybackEngine()` (built-in zero-asset `WebAudioPianoSynthesizer`) because the live public HTTPS CDN for real Salamander Grand V3 samples remains blocked from Phase 05.7.1; swapping to `createSampleBackedPlaybackEngine()` is a 1-call factory switch once CDN is live.
2. **Extreme Zoom-Out LOD:** Viewing all 50,000 notes simultaneously inside one viewport does not yet collapse sub-pixel notes into density bars.
3. **No Piano Key Audition Preview / Note Preview on Click:** Clicking the left piano keyboard highlights the hovered row visually without yet triggering a preview note-on sound (deferred to Phase 06.2 editing UX).
4. **No Interactive Velocity / CC64 Sustain Lane:** Explicitly excluded from Phase 06.1 (Section 18).
5. **No Dedicated `Ctrl/Cmd+S` Save Trigger Yet:** `Ctrl/Cmd+S` currently prevents browser Save-Page dialog; wiring direct save invocation requires confirming conflict/summary UX in Phase 06.2.
