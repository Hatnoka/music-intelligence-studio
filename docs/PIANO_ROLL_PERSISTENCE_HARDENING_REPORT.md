# Piano Roll Persistence & Interaction Hardening Report — Phase 06.1.1

**Maturity Classification:** **Hardened Foundation — Full-Stack Automated-Verified (NOT Production-Ready)**  
**Status Taxonomy:** `IMPLEMENTED` | `TESTED` | `VERIFIED` | `NOT TESTED` | `BLOCKED`  
**Related ADR:** [ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md](file:///d:/music/docs/architecture/ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md)  
**Companion Reports:** [PIANO_ROLL_TEST_REPORT.md](file:///d:/music/docs/PIANO_ROLL_TEST_REPORT.md), [PIANO_ROLL_PERFORMANCE_REPORT.md](file:///d:/music/docs/PIANO_ROLL_PERFORMANCE_REPORT.md), [PIANO_ROLL_ARCHITECTURE.md](file:///d:/music/docs/PIANO_ROLL_ARCHITECTURE.md)

**Unchanged Core Boundaries:**
- `@mis/music-ir`: **0 lines modified** (Canonical Music IR v1.0.0 schema and `10 MiB` `MAX_MUSIC_IR_DOCUMENT_BYTES` untouched).
- `@mis/piano-playback`: **0 lines modified** (single-scheduler `LookAheadScheduler` and renderer interfaces untouched).
- `apps/api/prisma`: **0 new migrations, 0 new tables, 0 new HTTP endpoints**.

---

## 1. Executive Summary & Real Defects Discovered & Fixed

Inspecting and executing the live stack (`apps/web` + `apps/api` + PostgreSQL 17 + Redis 8 + RustFS S3 + Chrome 159 via Playwright) uncovered **6 concrete defects** that were fixed in Phase 06.1.1:

| # | Defect | Severity | Root Cause | Fix & Evidence |
| :---: | :--- | :---: | :--- | :--- |
| **1** | **API JSON body limit was `100 KiB` (~430 notes)** | **Critical** | [bootstrap-app.ts](file:///d:/music/apps/api/src/bootstrap-app.ts) relied on Express 5's default `100kb` parser. Baseline probe proved `120,010 B` returned HTTP `413` (`HTTP_413`) before reaching `ScoresController` — breaking saves > ~430 notes despite `256 KiB` inline and `10 MiB` Music IR limits. | Disabled default parser (`bodyParser: false`), declared `express@5.3.0`, moved `createCsrfProtectionMiddleware` **before** body parsing, kept `100 KiB` on all non-score routes, and added route-scoped `resolveMaxMusicIrDocumentBytes() + 64 KiB` (`10,551,296 B`) strictly on `POST /api/v1/workspaces/:workspaceId/scores` and `/revisions`. Verified live up to `40,000` notes (`9,480,682 B` -> `201`), while `120 KiB` non-score -> `413`, missing CSRF -> `403`, and `11 MiB` score -> `413`. |
| **2** | **`GlobalHttpExceptionFilter` stripped HTTP `409` `details`** | **High** | [http-exception.filter.ts](file:///d:/music/apps/api/src/common/filters/http-exception.filter.ts) only forwarded `details` when `Array.isArray(obj.details)`, silently dropping `OPTIMISTIC_CONCURRENCY_CONFLICT`'s object `{ expectedParentRevisionId, currentRevisionId, currentVersion }`. | Updated [shared-types/src/index.ts](file:///d:/music/packages/shared-types/src/index.ts) and [http-exception.filter.ts](file:///d:/music/apps/api/src/common/filters/http-exception.filter.ts) (after auditing all `details:` sites in `apps/api/src`) to preserve plain-object `details` and map `413` to `PAYLOAD_TOO_LARGE`. Verified in Playwright Test B (`banner` renders `version 2`, `details.currentVersion === 2`). |
| **3** | **Archived/deleted projects allowed revision writes** | **High** | `ScoreService.createRevision` and `restoreRevision` in [score.service.ts](file:///d:/music/apps/api/src/modules/music/score.service.ts) checked `project.update` RBAC but omitted `project.status === 'ACTIVE'` and `project.deletedAt === null` (unlike `createScore` and `createScoreFromTranscription`). | Added `project.status === 'ACTIVE' && project.deletedAt === null` checks in both pre-check and inside the `FOR UPDATE` transaction via `SELECT ... FROM projects ... FOR SHARE`, returning HTTP `409 PROJECT_NOT_ACTIVE`. Verified in Playwright Test D6 (`createRevision` `409`, `restoreRevision` `409`, UI read-only). |
| **4** | **`Ctrl/Cmd + S` did not save & missed `<input>` focus** | **High** | [PianoRollWorkspace.tsx](file:///d:/music/apps/web/src/features/piano-roll/PianoRollWorkspace.tsx) only called `e.preventDefault()` without invoking `handleSave()`, and returned early when focused inside `<input>`/`<textarea>`/`<select>`. | Added a capture-phase `window` `keydown` listener for `(ctrlKey \|\| metaKey) && !altKey && key === 's'` that always calls `e.preventDefault()`, ignores `e.repeat`, skips when clean/read-only/saving, and triggers `handleSave()` via synchronous `savingRef`. Added explicit `data-save-status` states (`saving`, `saved`, `dirty`, `failed`, `conflict`). |
| **5** | **Concurrent save race & mid-flight edit overwrite** | **High** | [piano-roll-controller.ts](file:///d:/music/packages/piano-roll/src/adapters/piano-roll-controller.ts) had no in-flight save guard (allowing duplicate `POST /revisions` before React re-rendered `saving`) and unconditionally ran `this.document = res.document; this.history.markSaved()` on resolve, overwriting edits made while the request was in flight. | Added `savePromise` coalescing, `isSaving()`, `editGeneration`, and `CommandHistory.getCurrentMarkerId()` / `markSavedAt()` in [command-history.ts](file:///d:/music/packages/piano-roll/src/history/command-history.ts). Mid-flight local edits are preserved and `isDirty` stays `true` while advancing `revisionId`/`version`. Verified in both unit test #5 and Playwright Test A step 8. |
| **6** | **HiDPI canvas stale CSS width, fractional DPR drift & live DPR changes** | **Medium** | `syncCanvasResolution` in [canvas-renderer.ts](file:///d:/music/packages/piano-roll/src/renderer/canvas-renderer.ts) only updated `style.width/height` when `canvas.width/height` changed (breaking `900@1x -> 450@2x`), capped DPR at `2`, used `setTransform(dpr, ...)` instead of exact `targetW/safeW`, and `renderFrame()` never marked layers dirty when `devicePixelRatio` changed dynamically. | Updated `style.width/height` independently of backing-store dimensions, added `resolveEffectiveDpr()` supporting DPR up to `3` with a `16,777,216`-pixel backing-store surface cap, set exact `ctx.setTransform(targetW/safeW, 0, 0, targetH/safeH, 0, 0)`, added `lastRenderedDpr` tracking in `renderFrame()`, and zeroed canvas backing stores on unmount/dispose. |

---

## 2. Status Classification Breakdown

| Category | Status | Evidence / Notes |
| :--- | :---: | :--- |
| **`Ctrl + S` (Windows/Linux) & `Cmd + S` (macOS)** | **`VERIFIED`** | Playwright Test A (`Control+s`, `Meta+s` inside `<input>`, `defaultPrevented: true`, clean no-op `0` requests, `e.repeat` + burst -> `1` request, network failure -> `Save Failed` + retry recovery, mid-flight edit preserved). |
| **Save status states (`Saving`, `Saved`, `Dirty`, `Save Failed`, `Conflict`)** | **`VERIFIED`** | Rendered via `data-testid="save-status"` / `data-save-status` in [PianoRollWorkspace.tsx](file:///d:/music/apps/web/src/features/piano-roll/PianoRollWorkspace.tsx) and exercised end-to-end in Tests A & B. |
| **Test A — Full-stack Save & Reload (real PG17/Redis/RustFS)** | **`VERIFIED`** | Real `/login` cookie + CSRF flow, UI score creation, draw 3 / move / resize / delete, `Ctrl+S` `201`, reload matches `[[62,0,480],[64,480,960]]`, final `v7` / `7` notes. |
| **Test B — Optimistic Concurrency (2 browser contexts)** | **`VERIFIED`** | Context A `201` (`v2`), Context B `409 OPTIMISTIC_CONCURRENCY_CONFLICT` with `details.currentVersion === 2`, banner renders `version 2`, Context B retains 2 unsaved local notes, server keeps Context A's 1 note untouched. |
| **Test C — Revision Integrity** | **`VERIFIED`** | `parentRevisionId`, `version: 2`, original `note_id`s, `source_provenance`, strict `velocity: null`, explicit `velocity: 84`, `tempo_map` (`120 -> 96`), `time_signature_map` (`4/4 -> 3/4`), and recomputed canonical JSON SHA-256 all matched verbatim. |
| **Test D — Permission & Security** | **`VERIFIED`** | Unauth `401`, logged-out session `401`, DB-expired session `401`, cryptographically expired JWT on active session `401`, wrong CSRF `403`, missing CSRF `403`, cross-workspace user `403`, `VIEWER` API `403` + UI read-only (`0` requests), archived project `createRevision` `409` + `restoreRevision` `409` + UI read-only; `0` unauthorized revisions created. |
| **Music IR Document Size Investigation (10k/25k/40k/50k)** | **`VERIFIED`** | All 5 layers audited; [ADR-013](file:///d:/music/docs/architecture/ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md) keeps `10 MiB` ceiling, fixes `100 KiB` API cap, and documents gzip (`16–17.24×`) as future lossless option. |
| **Canvas HiDPI & Interaction QA (DPR 1, 1.5, 2, 3, dynamic CDP, zoom, 50 resizes)** | **`VERIFIED`** *(Headless Chromium 159)* | `0.00` CSS px overlay playhead drift across all 4 DPRs; `0.17–0.50` CSS px ruler playhead cap drift; pixel-sampled note/empty alignment; select/move/resize/zoom/scroll/marquee passed at every DPR; dynamic DPR `[1.5, 2, 3, 1.25, 1]` & page-scale `1.5` passed; `50` resize cycles yielded **`0` bytes** backing-store leak (`5,793,888 B -> 5,793,888 B`, heap `6.12 -> 6.57 MiB`). |
| **Physical GPU HiDPI monitor, macOS Safari, iOS Safari, Android Chrome & touch pinch** | **`NOT TESTED`** | Headless Chromium (`--disable-gpu`) does not measure physical GPU compositing, VSync, Safari font/canvas quirks, or physical multi-touch hardware. |
| **Production Reverse Proxy / Gateway Ingress body limit** | **`NOT TESTED`** / **Unconfigured** | No Nginx/Kong/Envoy manifest exists in `infra/` yet; deployment target (`11 MiB` on score writes) is documented in [ADR-013](file:///d:/music/docs/architecture/ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md). |
| **Phase 06.1.1-specific `BLOCKED` items** | **None** | All code, benchmark, and full-stack Playwright checks executed cleanly (`Salamander Grand V3` live CDN remains `BLOCKED` from Phase 05.7.1, outside 06.1.1 scope). |

---

## 3. Music IR Document Size Investigation Summary

Full benchmark tables are in [PIANO_ROLL_PERFORMANCE_REPORT.md](file:///d:/music/docs/PIANO_ROLL_PERFORMANCE_REPORT.md) and the formal architectural decision is in [ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md](file:///d:/music/docs/architecture/ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md):
- **Kept limit:** `MAX_MUSIC_IR_DOCUMENT_BYTES = 10 MiB` (`10,485,760 B`, `~40,000–44,000` full notes at `~237 B/note`). No data truncation; no custom note schema.
- **Aligned API layer:** `100 KiB` global / `10 MiB + 64 KiB` (`10,551,296 B`) on score `POST` routes, gated behind CSRF validation.
- **PostgreSQL vs S3:** `1,000` notes (`233,036 B`) stored `INLINE_POSTGRES` (`<= 256 KiB`); `10,000`–`40,000` notes (`2.24–9.04 MiB`) stored `OBJECT_STORAGE` in RustFS with write-verify-commit SHA-256 read-back.
- **50,000 notes (`11,857,671 B` / `11.31 MiB`):** Properly rejected with HTTP `413 PAYLOAD_TOO_LARGE` at default ceiling; with explicit `32 MiB` override in the benchmark harness, `ScoreService.createRevision` saved in `505.55 ms` and HTTP reload returned in `212.81 ms`.
- **Compression finding:** `gzip -1` shrinks `50,000` notes from `11.31 MiB` to `0.71 MiB` in `14.68 ms`; `gzip -6` shrinks to `0.66 MiB` (`17.24×`) in `54.64 ms` — dramatically outperforming a hypothetical lossless columnar JSON (`3.15 MiB`) without changing Canonical Music IR v1.0.0 semantics.

---

## 4. Known Limitations & Conditions Remaining Before Production / Phase 06.2

1. **Physical Device & Browser QA (`NOT TESTED`):** macOS Safari, iOS Mobile Safari, Android Mobile Chrome, physical Retina/4K GPU 60/120 Hz monitors, and physical 2-finger pinch-to-zoom have not yet been tested.
2. **Pre-existing `apps/api/package.json` `start` script path:** Points to `node dist/src/main.js`, whereas `tsconfig.build.json` outputs `dist/main.js` (not modified in 06.1.1 to stay strictly scoped; `bootstrap-app.js` imports and E2E use `dist/bootstrap-app.js`).
3. **Playwright E2E rate-limiter note:** In [phase06-1-1-piano-roll-e2e.mjs](file:///d:/music/scripts/e2e/phase06-1-1-piano-roll-e2e.mjs), `rateLimiter.resetAll()` is called once between Test D and Test E so 5 consecutive HiDPI browser logins from localhost do not trip the per-IP login throttle; it is **not** called during Test D's security checks.
4. **Deleted-project DB test vs archived-project E2E:** Test D exercised `ARCHIVED` project rejection (`409 PROJECT_NOT_ACTIVE`) for both `createRevision` and `restoreRevision`; the exact same `status !== 'ACTIVE' || deletedAt !== null` predicate also rejects `DELETED` projects.
5. **Test data rows:** Running the benchmark and E2E scripts creates timestamped/UUID-scoped user/workspace rows in local PostgreSQL `music_intelligence_studio` (benchmark S3 objects are best-effort deleted in `finally`).
6. **Redundant server-side validation passes:** `ScoreService` + `ScoreRevisionStorageService` currently invoke `validateMusicIr()` 3× and `canonicalizeJson()` 2× per write; tracked as a future optimization (not modifying `@mis/music-ir` in 06.1.1).
7. **Deferred Phase 06.2+ items (strictly excluded from 06.1.1):** Velocity lane, CC64 lane, score notation, MIDI import/export, AI assistant, collaboration, billing, multi-instrument, note audition preview on click, and extreme zoom-out LOD.
