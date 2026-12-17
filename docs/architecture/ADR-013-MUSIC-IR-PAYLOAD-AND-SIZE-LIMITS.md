# ADR-013: Music IR v1.0.0 Payload Size Limits, Route-Scoped Body Parsing & Future Compression (Phase 06.1.1)

- **Status:** Accepted (Phase 06.1.1 Hardening — Keeps `10 MiB` Canonical Ceiling; Defers Compression Wire/Storage Extension to Future ADR-Approved Phase)
- **Date:** December 2026
- **Deciders:** Principal Backend Architect, Senior Music Software Architect, Application Security Engineer
- **Related Documents:** [ADR-009-CANONICAL-MUSIC-IR-AND-STORAGE.md](file:///d:/music/docs/architecture/ADR-009-CANONICAL-MUSIC-IR-AND-STORAGE.md), [ADR-012-PIANO-ROLL-RENDERING-AND-EDITING.md](file:///d:/music/docs/architecture/ADR-012-PIANO-ROLL-RENDERING-AND-EDITING.md), [PIANO_ROLL_PERSISTENCE_HARDENING_REPORT.md](file:///d:/music/docs/PIANO_ROLL_PERSISTENCE_HARDENING_REPORT.md), [PIANO_ROLL_PERFORMANCE_REPORT.md](file:///d:/music/docs/PIANO_ROLL_PERFORMANCE_REPORT.md)

---

## 1. Context

During Phase 06.1 benchmarking, a `50,000`-note Canonical Music IR v1.0.0 JSON document measured `11,707,615 bytes` (`11.17 MiB`, or `11,857,671 bytes` / `11.31 MiB` with 6-decimal timestamps and `bn_i` IDs in Phase 06.1.1), exceeding `MAX_MUSIC_IR_DOCUMENT_BYTES` (`10 MiB = 10,485,760 bytes`).

Phase 06.1.1 audited **every single layer** of the persistence path end-to-end and uncovered an even sharper live production mismatch:

| Layer | Pre-06.1.1 Effective Limit | Approximate Note Capacity (~237 B/note) | Location / Evidence |
| :--- | :---: | :---: | :--- |
| **1. Music IR Validation** | **`10 MiB`** (`10,485,760 B`) default (`MUSIC_IR_MAX_DOCUMENT_BYTES`) | ~`44,200` notes *(hard count cap: `250,000`)* | [types.ts](file:///d:/music/packages/music-ir/src/types.ts), [validators.ts](file:///d:/music/packages/music-ir/src/validators.ts) |
| **2. API HTTP Body Parser** | **`100 KiB`** (`102,400 B`) Express 5 default *(CRITICAL MISMATCH)* | **~`430` notes** *(empirically rejected `120,010 B` with HTTP `413`)* | [bootstrap-app.ts](file:///d:/music/apps/api/src/bootstrap-app.ts) |
| **3. Gateway / Reverse Proxy** | **Unconfigured in repository** | Depends on target ingress *(Nginx default `1 MiB` ≈ `4,400` notes; Cloudflare Free `100 MiB`; AWS ALB unlimited)* | No Nginx/Kong/Ingress manifest committed yet |
| **4. PostgreSQL Inline Snapshot** | **`256 KiB`** (`262,144 B`) default (`MUSIC_IR_INLINE_MAX_BYTES`) | ~`1,100` notes inline; larger spills to S3 *(PG `jsonb` hard cap `255 MiB`)* | [score-revision-storage.service.ts](file:///d:/music/apps/api/src/modules/music/score-revision-storage.service.ts) |
| **5. S3 / RustFS Object Storage** | **`5 GiB`** single `PutObject` ceiling (no artificial `10 MiB` cap) | Verified live up to `11,857,705 B` (`50,000` notes) with read-back SHA-256 | [score-revision-storage.service.ts](file:///d:/music/apps/api/src/modules/music/score-revision-storage.service.ts), [media.config.ts](file:///d:/music/apps/api/src/common/config/media.config.ts) |

Additionally, [benchmark-phase06-1-1.mjs](file:///d:/music/scripts/piano-roll/benchmark-phase06-1-1.mjs) measured canonical JSON vs compression vs a reference lossless columnar encoding (Node.js `v26.15.0`, live PG17 + RustFS S3):

| Notes | Canonical JSON | `gzip -1` (time) | `gzip -6` (ratio / time) | `brotli -4` (time) | Ref. Columnar JSON | Storage Mode | Live HTTP Save / Reload |
| ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| `1,000` | `233,002 B` (`0.22 MiB`) | `16,038 B` (`0.89 ms`) | `14,884 B` (`15.65×` / `1.44 ms`) | `14,077 B` (`2.69 ms`) | `0.06 MiB` | `INLINE_POSTGRES` | `61.82 ms` / `19.41 ms` |
| `10,000` | `2,349,099 B` (`2.24 MiB`) | `149,428 B` (`3.13 ms`) | `138,551 B` (`16.95×` / `10.75 ms`) | `138,982 B` (`9.09 ms`) | `0.61 MiB` | `OBJECT_STORAGE` | `401.71 ms` / `69.74 ms` |
| `25,000` | `5,914,816 B` (`5.64 MiB`) | `371,744 B` (`7.46 ms`) | `344,490 B` (`17.17×` / `28.69 ms`) | `355,371 B` (`22.67 ms`) | `1.56 MiB` | `OBJECT_STORAGE` | `373.25 ms` / `121.05 ms` |
| `40,000` | `9,480,526 B` (`9.04 MiB`) | `593,756 B` (`12.41 ms`) | `550,458 B` (`17.22×` / `43.68 ms`) | `571,681 B` (`37.64 ms`) | `2.52 MiB` | `OBJECT_STORAGE` | `466.51 ms` / `171.98 ms` |
| `50,000` | `11,857,671 B` (`11.31 MiB`) | `741,870 B` (`14.68 ms`) | `687,831 B` (`17.24×` / `54.64 ms`) | `715,821 B` (`50.71 ms`) | `3.15 MiB` | `OBJECT_STORAGE`* | `413` default (`505.55 ms` svc / `212.81 ms` @ 32 MiB override) |

---

## 2. Options Evaluated

1. **Silently raise `MAX_MUSIC_IR_DOCUMENT_BYTES` to `32 MiB`:** Rejected. Peak Node RSS already reached `505.4 MiB` during serialization and `560.2 MiB` during 5 concurrent `10k`-note saves (`~237 B/note`). Allowing `32 MiB` uncompressed JSON payloads amplifies V8 memory spikes and DoS risk because [score.service.ts](file:///d:/music/apps/api/src/modules/music/score.service.ts) and [score-revision-storage.service.ts](file:///d:/music/apps/api/src/modules/music/score-revision-storage.service.ts) currently validate 3× and canonicalize 2× per write.
2. **Introduce a custom compact / columnar note schema:** Rejected. Violates ADR-004/ADR-009 (single canonical Music IR representation) and yields only `~3.6×` shrinkage (`3.15 MiB` at 50k notes) — nearly **5× worse** than standard `gzip -6` (`0.66 MiB`) on unmodified canonical JSON.
3. **Keep `MAX_MUSIC_IR_DOCUMENT_BYTES = 10 MiB` + align API route-scoped body limit + defer `gzip` transport/S3 compression (Chosen):**
   - Preserves Canonical Music IR v1.0.0 verbatim with zero schema changes and zero data truncation.
   - Fixes the accidental `100 KiB` Express mismatch so valid scores up to `10 MiB` (`~40,000–44,000` notes — comfortably above the 30-minute solo piano repertoire range of `5,000–25,000` notes) can actually be persisted over HTTP.
   - Keeps `100 KiB` on every non-score endpoint and runs signed double-submit CSRF validation **before** buffering the JSON body.

---

## 3. Decisions

1. **Publish & Retain `10 MiB` Default Canonical Document Ceiling:** `MAX_MUSIC_IR_DOCUMENT_BYTES` remains **`10 MiB` (`10,485,760 bytes`)** (published product ceiling: **10 MiB canonical Music IR v1.0.0 JSON, ~40,000–44,000 piano notes depending on provenance/metadata**). Oversized payloads are rejected with HTTP `413 PAYLOAD_TOO_LARGE` / `MUSIC_IR_DOCUMENT_TOO_LARGE` — never truncated.
2. **Route-Scoped Express JSON Body Limit ([bootstrap-app.ts](file:///d:/music/apps/api/src/bootstrap-app.ts)):**
   - All non-score routes remain strictly capped at **`100 KiB`** (`102,400 bytes`).
   - Only `POST /api/v1/workspaces/:workspaceId/scores` and `POST /api/v1/workspaces/:workspaceId/scores/:scoreId/revisions` accept up to `resolveMaxMusicIrDocumentBytes() + 65,536` (`10 MiB + 64 KiB` JSON envelope headroom = `10,551,296 bytes` by default).
   - `helmet()`, `cookieParser()`, `enableCors()`, and `createCsrfProtectionMiddleware()` execute **before** the JSON parser so forged/missing-CSRF requests are rejected with HTTP `403 CSRF_TOKEN_INVALID` prior to buffering up to `10 MiB`.
3. **Deployment Gateway Requirement (Documented Operational Contract):** When production ingress (e.g., Nginx, Envoy, Kong) is added under `infra/`, score write routes must allow **`11 MiB`** (e.g., `client_max_body_size 11m;`) while other routes remain `<= 1 MiB` (except dedicated media routes which upload directly to private S3 via presigned URLs).
4. **Deferred Future Extension (Phase 06.3+):** If product requirements expand to `50,000–250,000` note multi-movement/orchestral scores, adopt **gzip compression** (`gzip -1` for low-latency `14.68 ms` / `0.71 MiB` HTTP transport and `gzip -6` for `0.66 MiB` S3 `OBJECT_STORAGE` blobs) **while keeping `content_checksum_sha256` computed over the uncompressed canonical Music IR v1.0.0 bytes** (so canonical schema and hash semantics never change), paired with eliminating the redundant `validateMusicIr` / `canonicalizeJson` passes in `ScoreService` and enforcing strict decompressed-byte caps against gzip bombs.
