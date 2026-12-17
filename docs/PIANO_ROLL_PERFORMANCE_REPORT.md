# Piano Roll Performance & Benchmark Report (Phase 06.1, 06.1.1 & 06.2)

**Test Environment:**
- **Hardware / OS:** Windows 11 Desktop (x64)
- **Node.js:** `v26.15.0` ([piano-roll-integration.spec.ts](file:///d:/music/packages/piano-roll/test/piano-roll-integration.spec.ts), [benchmark-phase06-1-1.mjs](file:///d:/music/scripts/piano-roll/benchmark-phase06-1-1.mjs))
- **Browser Engine:** `HeadlessChrome/159.0.0.0` (`--headless=new --disable-gpu`, `1200×600` CSS viewport, [piano-roll-browser.mjs](file:///d:/music/packages/piano-roll/test/piano-roll-browser.mjs))
- **Live Persistence Infrastructure (Phase 06.1.1):** PostgreSQL 17 (`mis-postgres`), Redis 8 (`mis-redis`), RustFS S3 (`mis-s3-storage`), NestJS 12 API (`createConfiguredApp`, route-scoped JSON body parser, `mis_app` RLS role).

> [!NOTE]
> **Measurement Methodology & Honesty Disclosure:**  
> Headless Chromium (`--disable-gpu`) measures exact JavaScript + Canvas 2D draw-call CPU execution time per `renderFrame()`. It does **NOT** include physical GPU compositing, VSync scheduling, or Retina/HiDPI display rasterization on a physical 60/120 Hz monitor. Therefore, this report records exact measured frame CPU times (`ms`) and does **NOT** claim guaranteed real-world 60 FPS on physical devices without physical browser profiling.

---

## 1. Core Data Structure & Command Benchmarks (Node.js `v26.15.0` — Re-run in Phase 06.1.1)

Command: `pnpm --filter @mis/piano-roll run test` (exit `0`, `12/12` passed in `205.95 ms`).

| Score Size | `NoteSpatialIndex` Rebuild | Viewport Cull Avg (`500` queries, 65 visible) | Playhead Active-Tick Avg (`1,000` queries) | `MoveNotesCommand` (10 notes) | `Undo` (10 notes) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| **1,000 notes** | `0.19 ms` | `2.77 µs` | `0.20 µs` | `0.20 ms` | `0.11 ms` |
| **10,000 notes** | `2.65 ms` | `1.41 µs` | `0.22 µs` | `2.09 ms` | `0.46 ms` |
| **50,000 notes** | `9.71 ms` | **`4.68 µs`** | **`0.15 µs`** | `7.48 ms` | `2.31 ms` |

---

## 2. Headless Chromium 159 Layered Canvas 2D Benchmarks (`1200×600` — Re-run in Phase 06.1.1)

Command: `pnpm --filter @mis/piano-roll run test:browser` (exit `0`).

| Score Size | Culled Visible Notes | Note-Layer Redraws (60 Play Frames) | Grid-Layer Redraws (60 Play Frames) | Playhead Frame Avg / p95 CPU | Horizontal Pan Frame Avg / p95 CPU |
| ---: | ---: | :---: | :---: | :---: | :---: |
| **1,000 notes** | 44 | **`0`** | **`0`** | `0.047 ms / 0.200 ms` | `0.160 ms / 0.300 ms` |
| **10,000 notes** | 44 | **`0`** | **`0`** | `0.035 ms / 0.100 ms` | `0.090 ms / 0.200 ms` |
| **50,000 notes** | 44 | **`0`** | **`0`** | **`0.030 ms / 0.100 ms`** | **`0.080 ms / 0.100 ms`** |

- Across 60 active playback frames on `50,000` notes, both `gridCanvas` and `notesCanvas` recorded **`0` redraws**.

---

## 3. Music IR Serialization, Deserialization & Compression (Phase 06.1.1)

Command: `node --expose-gc scripts/piano-roll/benchmark-phase06-1-1.mjs` (exit `0`).  
Artifact JSON: `.local-assets/phase06-1-1-benchmark-report.json`.

| Notes | Canonical JSON | B/note | `gzip -1` (time) | `gzip -6` (ratio / time) | `brotli -4` (time) | Ref. Columnar JSON | `validate` avg | `canonicalize` avg | `serialize` avg / p95 | `deserialize` avg / p95 | Peak RSS / Heap |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: | :---: |
| **1,000** | `233,002 B` (`0.22 MiB`) | `233.0` | `16,038 B` (`0.89 ms`) | `14,884 B` (`15.65×` / `1.44 ms`) | `14,077 B` (`2.69 ms`) | `0.06 MiB` | `0.49 ms` | `1.22 ms` | `2.69 / 4.03 ms` | `1.08 / 1.24 ms` | `277.0 / 115.5 MiB` |
| **10,000** | `2,349,099 B` (`2.24 MiB`) | `234.9` | `149,428 B` (`3.13 ms`) | `138,551 B` (`16.95×` / `10.75 ms`) | `138,982 B` (`9.09 ms`) | `0.61 MiB` | `4.68 ms` | `10.95 ms` | `18.41 / 19.02 ms` | `8.57 / 9.03 ms` | `275.1 / 120.3 MiB` |
| **25,000** | `5,914,816 B` (`5.64 MiB`) | `236.6` | `371,744 B` (`7.46 ms`) | `344,490 B` (`17.17×` / `28.69 ms`) | `355,371 B` (`22.67 ms`) | `1.56 MiB` | `13.48 ms` | `27.54 ms` | `50.26 / 51.69 ms` | `24.49 / 26.17 ms` | `384.6 / 219.9 MiB` |
| **40,000** | `9,480,526 B` (`9.04 MiB`) | `237.0` | `593,756 B` (`12.41 ms`) | `550,458 B` (`17.22×` / `43.68 ms`) | `571,681 B` (`37.64 ms`) | `2.52 MiB` | `22.81 ms` | `46.46 ms` | `80.46 / 85.79 ms` | `37.33 / 37.74 ms` | `492.2 / 300.9 MiB` |
| **50,000*** | `11,857,671 B` (`11.31 MiB`) | `237.2` | `741,870 B` (`14.68 ms`) | `687,831 B` (`17.24×` / `54.64 ms`) | `715,821 B` (`50.71 ms`) | `3.15 MiB` | `25.53 ms` | `57.88 ms` | `99.70 / 105.72 ms` | `49.00 / 50.45 ms` | `505.4 / 298.0 MiB` |

*\*Default `serializeMusicIr()` correctly rejects `50,000` notes (`11,857,671 B > 10,485,760 B`) with `MUSIC_IR_VALIDATION_FAILED` (`DOCUMENT_TOO_LARGE`). The `50,000`-note timing row used explicit `{ maxDocumentBytes: 32 * 1024 * 1024 }`. Note: Phase 06.1's synthetic `50,000`-note browser doc measured `11,707,615 B` (`11.17 MiB`) due to shorter `n_i` IDs vs `bn_i` IDs and 6-decimal timestamps here (`+150 KiB`).*

---

## 4. Live Save, Reload & Concurrent Save Latency (PG17 + RustFS S3 + NestJS HTTP)

| Notes | HTTP Payload | Default HTTP Status | Storage Mode (`256 KiB` inline cap) | Snapshot Bytes | Save Latency | Reload Latency | RSS / Heap |
| ---: | ---: | :---: | :---: | ---: | ---: | ---: | :---: |
| **1,000** | `233,157 B` | `201 Created` | `INLINE_POSTGRES` | `233,036 B` | `61.82 ms` | `19.41 ms` | `521.9 / 301.5 MiB` |
| **10,000** | `2,349,255 B` | `201 Created` | `OBJECT_STORAGE` | `2,349,133 B` | `401.71 ms` | `69.74 ms` | `546.7 / 293.6 MiB` |
| **25,000** | `5,914,972 B` | `201 Created` | `OBJECT_STORAGE` | `5,914,850 B` | `373.25 ms` | `121.05 ms` | `480.6 / 168.6 MiB` |
| **40,000** | `9,480,682 B` | `201 Created` | `OBJECT_STORAGE` | `9,480,560 B` | `466.51 ms` | `171.98 ms` | `537.7 / 177.5 MiB` |
| **50,000** | `11,857,827 B` | **`413 PAYLOAD_TOO_LARGE`** | `OBJECT_STORAGE` *(32 MiB override)* | `11,857,705 B` | `505.55 ms` *(service)* | `212.81 ms` *(HTTP)* | `558.7 / 182.7 MiB` |

- **Concurrent Save — 5 distinct `10,000`-note scores:** `5/5` HTTP `201`, wall time `617.23 ms`, avg `571.50 ms`, p95 `609.00 ms`.
- **Concurrent Save — 5 contending `10,000`-note saves on 1 score:** **`1` winner (`201`) + `4` conflicts (`409 OPTIMISTIC_CONCURRENCY_CONFLICT`)**, `4/4` included `details.currentVersion === 2`, wall time `507.90 ms`, RSS `560.2 MiB`, heap `290.7 MiB`.

---

## 5. Repeated Editing & Zoom/Resize Stability (`10,000` notes, `--expose-gc`)

| Workload | Operations | Total Time | Avg / Op | Heap Delta (post-GC) | Notes |
| :--- | ---: | ---: | ---: | ---: | :--- |
| Repeated editing (`create`/`move`/`resize`/`undo`/`redo` × 100) | `500` | `536.22 ms` | `1.072 ms` | **`+0.30 MiB`** | Final `10,100` notes; bounded undo depth capped at `200`. |
| Repeated zoom / resize / scroll (× 50) | `200` | `0.63 ms` | `0.003 ms` | **`-0.06 MiB`** | Zero retained viewport/listener buildup. |

---

## 6. Key Findings & Bottlenecks

1. **Redundant Server-Side Validation/Canonicalization:** On every write, `ScoreService.validateAndStampClientDocument` + `ScoreRevisionStorageService.prepareMusicIrSnapshot` currently execute `validateMusicIr()` 3× and `canonicalizeJson()` 2× (plus `new TextEncoder().encode(json)` allocating a full copy solely to read `.byteLength`). Consolidating those passes without altering `@mis/music-ir` semantics is the highest-leverage latency/RAM optimization if write volume grows.
2. **Worst-Case Extreme Zoom-Out LOD:** When zoomed completely out so all `50,000` notes fit inside one viewport (`K = N`), Canvas 2D fill calls scale linearly with `K`. Density-bar LOD remains tracked for Phase 06.2+.
3. **10 MiB Canonical Ceiling & Compression Decision:** See [ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md](file:///d:/music/docs/architecture/ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md) — `MAX_MUSIC_IR_DOCUMENT_BYTES` stays `10 MiB` (`~40,000–44,000` notes), route-scoped API body limit aligns to `10 MiB + 64 KiB`, and standard `gzip` (`16–17.24×` shrinkage) is the recommended future path over any custom compact schema.

---

## 7. Phase 06.2 Expression & 7-Canvas Benchmarks (`1k`–`40k` Notes + CC64 + Dense Chords)

Command: `node --expose-gc scripts/piano-roll/benchmark-phase06-2.mjs` (exit `0`).  
Artifact JSON: `.local-assets/phase06-2-benchmark-report.json`.  
Environment: Node.js `v26.15.0`, Chrome `159.0.8154.58` (`--headless=new --disable-gpu`, `1200×508` grid + `1200×108` velocity + `1200×84` CC64 + playhead `<div>`s), live PostgreSQL 17 + Redis 8 + RustFS S3. All 5 workloads remain strictly below the unchanged `10 MiB` (`10,485,760 B`) `MAX_MUSIC_IR_DOCUMENT_BYTES` ceiling.

### 7.1 Compilation, Playback Scheduling, Indexing & Undo/Redo (Node.js)

| Workload | Raw JSON (`< 10 MiB`) | `validate` | Compiled Events | `compile` avg | Scheduler Tick avg / p95 (`500×20 ms`) | Full Index Rebuild | `vel` 1-note avg / p95 | `vel` 100-note | `vel` Undo / Redo avg | CC64 Create / Move / Update / Undo | RSS / Heap |
| :--- | ---: | ---: | ---: | ---: | :---: | ---: | :---: | ---: | :---: | :---: | :---: |
| **`1k` notes + `100` CC64** | `244,530 B` (`0.233 MiB`) | `2.336 ms` | `2,101` | `1.620 ms` | `0.002 / 0.007 ms` | `0.111 ms` | `0.053 / 0.073 ms` | `0.090 ms` | `0.036 / 0.027 ms` | `0.380 / 0.189 / 0.131 / 0.069 ms` | `177.6 / 64.9 MiB` |
| **`10k` notes + `500` CC64** | `2,408,138 B` (`2.297 MiB`) | `11.664 ms` | `20,501` | `2.453 ms` | `0.012 / 0.004 ms` | `1.040 ms` | `0.216 / 0.252 ms` | `0.293 ms` | `0.376 / 0.205 ms` | `0.505 / 0.348 / 0.085 / 0.055 ms` | `217.3 / 65.3 MiB` |
| **`10k` dense chords (10×) + `1k` re-pedal** | `2,414,398 B` (`2.303 MiB`) | `11.728 ms` | `21,001` | `2.794 ms` | `0.002 / 0.007 ms` | `0.580 ms` | `0.174 / 0.210 ms` | `0.300 ms` | `0.169 / 0.171 ms` | `0.302 / 0.298 / 0.215 / 0.182 ms` | `233.3 / 111.2 MiB` |
| **`25k` notes + `2k` CC64** | `6,154,912 B` (`5.870 MiB`) | `28.469 ms` | `52,001` | `9.763 ms` | `0.001 / 0.003 ms` | `2.012 ms` | `0.575 / 0.759 ms` | `0.777 ms` | `0.555 / 0.546 ms` | `0.787 / 0.600 / 7.604* / 0.302 ms` | `293.0 / 122.0 MiB` |
| **`40k` notes + `4k` CC64** | `9,963,218 B` (`9.502 MiB`) | `35.434 ms` | `84,001` | `10.556 ms` | `0.001 / 0.001 ms` | `2.695 ms` | `1.160 / 0.894 ms` | `1.703 ms` | `0.727 / 0.723 ms` | `0.737 / 0.619 / 0.414 / 0.424 ms` | `369.4 / 203.5 MiB` |

*\*Single-shot V8 minor-GC spike during un-averaged CC64 update measurement (`25k` row); steady-state `40k` CC64 update was `0.414 ms`. All 5 workloads confirmed `pedalDownAfterStop === false` after `stop()` (dense chord run dispatched `210` note-ons, `200` note-offs, and `42` CC64 events in 10 s).*

### 7.2 Real Headless Chrome `159` 7-Canvas Rendering & Dirty-Flag Isolation

| Workload | Culled Notes | Play (60f) avg / p95 | Play Redraws (`g/n/v/c`) | Vel Drag (30f) avg / p95 | Vel Drag Redraws (`g/n/o/k/r/v/c`) | CC64 Edit (30f) avg / p95 | CC64 Redraws (`n/v/k/c`) | Pan+Zoom (30f) avg / p95 | JS Heap |
| :--- | ---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | ---: |
| **`1k` + `100` CC64** | `39` | `0.047 / 0.100 ms` | **`0/0/0/0`** | `0.123 / 0.200 ms` | **`0/0/0/0/0/30/0`** | `0.060 / 0.200 ms` | **`0/0/0/29`** | `0.267 / 0.400 ms` | `5.164 MiB` |
| **`10k` + `500` CC64** | `39` | `0.042 / 0.100 ms` | **`0/0/0/0`** | `0.087 / 0.200 ms` | **`0/0/0/0/0/30/0`** | `0.053 / 0.100 ms` | **`0/0/0/29`** | `0.183 / 0.300 ms` | `5.164 MiB` |
| **`10k` dense + `1k` re-pedal** | `104` | `0.043 / 0.100 ms` | **`0/0/0/0`** | `0.167 / 0.400 ms` | **`0/0/0/0/0/30/0`** | `0.127 / 0.200 ms` | **`0/0/0/30`** | `0.413 / 0.700 ms` | `21.753 MiB` |
| **`25k` + `2k` CC64** | `39` | `0.038 / 0.100 ms` | **`0/0/0/0`** | `0.077 / 0.200 ms` | **`0/0/0/0/0/30/0`** | `0.263 / 0.300 ms` | **`0/0/0/29`** | `0.167 / 0.300 ms` | `49.272 MiB` |
| **`40k` + `4k` CC64** | `39` | `0.037 / 0.100 ms` | **`0/0/0/0`** | `0.073 / 0.200 ms` | **`0/0/0/0/0/30/0`** | `0.550 / 1.400 ms` | **`0/0/0/29`** | `0.173 / 0.300 ms` | `22.796 MiB` |

*(Note: CC64 redraw count is `29` on non-dense rows because `cc_0` starts at `127`, so iteration `f = 0` (`127 -> 127`) is correctly skipped as a no-op by `UpdateControlEventValuesCommand`; in dense chords `cc_0` starts at `0` so all `30` iterations toggle.)*

### 7.3 Live HTTP Save & Reload Latency + Stability (PG17 + RustFS S3)

| Workload | HTTP Payload | Storage Mode | Snapshot Bytes | Save Latency | Reload Latency |
| :--- | ---: | :---: | ---: | ---: | ---: |
| **`1k` + `100` CC64** | `244,692 B` | `INLINE_POSTGRES` | `244,564 B` | `69.21 ms` | `20.94 ms` |
| **`10k` + `500` CC64** | `2,408,301 B` | `OBJECT_STORAGE` | `2,408,172 B` | `258.37 ms` | `58.45 ms` |
| **`10k` dense + `1k` re-pedal** | `2,414,570 B` | `OBJECT_STORAGE` | `2,414,432 B` | `183.54 ms` | `60.73 ms` |
| **`25k` + `2k` CC64** | `6,155,074 B` | `OBJECT_STORAGE` | `6,154,946 B` | `386.24 ms` | `132.98 ms` |
| **`40k` + `4k` CC64** | `9,963,380 B` | `OBJECT_STORAGE` | `9,963,252 B` | `514.10 ms` | `194.07 ms` |

- **Repeated expression editing (`500` ops: velocity/CC64/undo/redo on `10k` notes + `500` CC64):** `62.69 ms` total (`0.125 ms/op`), post-GC heap delta **`+0.28 MiB`**.
- **Repeated zoom/scroll (`200` ops on `10k` notes + `500` CC64):** `0.99 ms` total (`0.005 ms/op`), post-GC heap delta **`+0.02 MiB`**.
- **Note on Phase 06.2.x Optimization:** At `40k` notes + `4k` CC64, `4,000` CC64 events take `~0.48 MiB` (`~120 B/event`), leaving `~510 KiB` headroom under `10 MiB`. Same-timestamp `SetNoteVelocitiesCommand` skips sorting (`updateNotesInPlace` `O(K log N)`), cutting 1-note edits to `1.16 ms` vs `2.70 ms` full index rebuild.
