# Piano Sample CDN Production Deployment, Rollback, Security & Cost Guide (Phase 05.7.1)

**Production CDN Live Deployment Status:** **`BLOCKED`** *(Awaiting provisioned cloud account — Cloudflare R2 or AWS CloudFront+S3 — production custom domain `cdn.musicintelligencestudio.com`, TLS certificate, and CI/CD deployment credentials. No production upload was simulated.)*  
**Pre-Flight Package Verification Status:** **`PASSED`** (`publish-salamander-cdn.mjs --dry-run` verified **`180/180`** sample SHA-256 checksums + 4 manifest objects = **`34.36 MiB`** total dual-codec payload!)

---

## 1. Deployment & Verification Tooling

| Script | Purpose | Verification Status |
| :--- | :--- | :---: |
| [publish-salamander-cdn.mjs](file:///d:/music/scripts/piano-samples/publish-salamander-cdn.mjs) | Pre-flight SHA-256 verification of all 180 real Salamander V3 Opus & AAC files, immutable versioned object plan, and instant manifest pointer rollback (`rollback --to-version <ver>`). Zero hardcoded secrets; fails closed (`exit 2`) if live credentials are absent. | **PASSED (dry-run)** / **BLOCKED (live upload)** |
| [verify-cdn-deployment.mjs](file:///d:/music/scripts/piano-samples/verify-cdn-deployment.mjs) | Post-deploy remote HTTPS probe checking TLS, `Cache-Control: immutable`, restricted `Access-Control-Allow-Origin` (rejects `*` in prod), manifest validation, live remote SHA-256 verification across registers (`A0`, `C4`, `C8`), and clean `404` on missing keys. | **BLOCKED (awaiting live CDN URL)** |

---

## 2. Versioned Immutable Object Layout & HTTP Headers

```text
s3://<mis-public-audio-bucket>/
  piano/
    salamander-grand-v3-web-3layer-opus/1.0.0/A0_v4.ogg ... C8_v15.ogg  (90 files, 15.05 MiB)
    salamander-grand-v3-web-3layer-aac/1.0.0/A0_v4.m4a  ... C8_v15.m4a  (90 files, 19.31 MiB)
    manifests/
      1.0.0/salamander-grand-v3-web-3layer.{opus,aac}.manifest.json     (immutable archive)
      current/salamander-grand-v3-web-3layer.{opus,aac}.manifest.json   (active short-TTL pointer)
```

| Object Class | `Cache-Control` | CORS (`Access-Control-Allow-Origin`) | Security Rules |
| :--- | :--- | :--- | :--- |
| **Versioned Sample Files** (`*.ogg`, `*.m4a`) | `public, max-age=31536000, immutable` | Strictly restricted to `https://app.musicintelligencestudio.com` (and staging origin; `Vary: Origin`, `GET/HEAD` only — **NEVER `*` in production**) | HTTPS TLS 1.2+ mandatory, HSTS, `X-Content-Type-Options: nosniff`, NO URL credentials, NO DRM (CC-BY-3.0 §4(a) compliance). |
| **Active Manifest Pointers** (`/manifests/current/*`) | `public, max-age=300, stale-while-revalidate=60` | Same restricted origin allowlist | 5-minute TTL guarantees upgrades and rollbacks propagate rapidly and trigger client `PianoSampleCache.invalidateStaleVersions()`. |
| **Future Proprietary Packs** (`private_signed`) | `private, max-age=300` | Restricted origin allowlist | Private bucket + short-lived signed URLs + manifest `expiresAt` (`MANIFEST_EXPIRED` enforced client-side); HTTP `403` never retried. |

---

## 3. Sample Pack Version Rollback Procedure

Because versioned asset directories (`/1.0.0/`, `/1.1.0/`) are **strictly immutable and never overwritten or immediately deleted**, rollback is zero-downtime and atomic:

1. **Dry-Run & Verify Target Version:**
   ```powershell
   node scripts/piano-samples/publish-salamander-cdn.mjs rollback --to-version 1.0.0 --dry-run
   ```
2. **Switch Active Manifest Pointer:** Copy immutable `piano/manifests/1.0.0/salamander-grand-v3-web-3layer.{opus,aac}.manifest.json` over `piano/manifests/current/` with `Cache-Control: public, max-age=300, stale-while-revalidate=60`.
3. **Selective Edge Invalidation:** Purge CDN edge cache **ONLY** for `/piano/manifests/current/*.manifest.json` (retain all immutable sample directories for at least 30 days to avoid 404s for active sessions).
4. **Automatic Client Self-Healing:** Within `<= 300 s`, clients fetch the rolled-back `sampleVersion: 1.0.0` manifest; `PianoSampleLoader` automatically invokes `cache.invalidateStaleVersions()` and `BrowserCacheApiSampleStorage.deleteByManifestExceptVersion()`, purging the faulty version's cached assets cleanly.
5. **Post-Rollback Probe:** Run `node scripts/piano-samples/verify-cdn-deployment.mjs --origin https://cdn.musicintelligencestudio.com` and confirm `200 OK`, `immutable` headers, restricted CORS, and `100%` SHA-256 match.

---

## 4. Production Monitoring, Alerting & Resilience Verification

| Signal | Alert Rule | Severity | Verified Client Behavior (`PASSED` in Automated Suite) |
| :--- | :--- | :---: | :--- |
| **HTTP `403` on `/piano/*`** | `> 0.1%` over 5m | High | Non-retryable `SampleLoadError` (`0` retries) -> explicit fallback to `WebAudioPianoSynthesizer`. |
| **HTTP `404` on `/piano/*`** | `> 0.05%` over 5m | High | Non-retryable `SAMPLE_NOT_FOUND` -> explicit fallback, zero retry storm. |
| **HTTP `429` on `/piano/*`** | `> 0.5%` over 5m | Medium | Deduplicated exponential backoff (`maxRetries: 2`, max `6` concurrent loads per client). |
| **HTTP `5xx` / Outage** | `> 0.5%` over 5m | Critical | Bounded retry -> latches `fallback_active` (`WebAudioPianoSynthesizer`), emits `healthChange` diagnostics, never crashes `LookAheadScheduler`. |
| **Client `INVALID_CHECKSUM`** | `>= 1` event | Critical | Pre-decode Web Crypto SHA-256 drop, `0` retries, purges poisoned cache entry, alerts Security Ops. |

---

## 5. Storage & Egress Cost Model & Quotas (34.36 MiB Dual-Codec Pack)

Assuming average active user downloads **`~5.5 MiB`** on cold first play (typical 2–3 octave score lazy preload, then served from persistent browser `CacheStorage` with `0` network bytes across repeat sessions; budget `~10 MiB/user/month` including cache clears and version updates):

| Scale Tier | Active Users / Month | Storage Footprint (3 retained versions) | Estimated Monthly Egress | **Cloudflare R2 + Custom Domain** *(Recommended: \$0 egress)* | **AWS S3 + CloudFront** *(~\$0.085/GB egress after 1 TB free tier)* |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **Closed Beta** | 1,000 | ~105 MiB | ~10 GB | **\$0.00 / mo** *(within 10 GB R2 free tier)* | **\$0.00 / mo** *(within 1 TB CloudFront free tier)* |
| **Early Commercial** | 10,000 | ~105 MiB | ~100 GB | **\$0.00 / mo** *(Class B read ops well under 10M free tier)* | **\$0.00 / mo** *(within 1 TB free tier)* |
| **Growth Scale** | 100,000 | ~105 MiB | ~1 TB | **~\$0.50–\$2.00 / mo** *(Class B ops only; \$0 egress)* | **~\$0–\$15 / mo** *(above 1 TB: ~\$85 per additional TB)* |
| **High Scale** | 1,000,000 | ~105 MiB | ~10 TB | **~\$5–\$15 / mo** *(Class B ops only; \$0 egress)* | **~\$765 / mo** *(CloudFront egress dominates)* |

**Cost & Quota Recommendation:** **Cloudflare R2** behind `https://cdn.musicintelligencestudio.com` (zero egress fees, native HTTPS/HSTS, edge immutable caching, S3-compatible API compatible directly with [publish-salamander-cdn.mjs](file:///d:/music/scripts/piano-samples/publish-salamander-cdn.mjs)). Enforce per-IP CDN rate limiting (e.g., `300 req/min/IP` with burst `100` for parallel lazy preloads) to prevent scraping abuse while never throttling legitimate users.

---

## 6. User-Facing Attribution Compliance (`PASSED`)

Mandatory CC-BY-3.0 attribution is implemented directly in `apps/web`:
- Footer notice on every route: [audio-attribution-notice.tsx](file:///d:/music/apps/web/src/components/audio-attribution-notice.tsx) via [layout.tsx](file:///d:/music/apps/web/src/app/layout.tsx).
- Dedicated attribution page `/credits`: [credits/page.tsx](file:///d:/music/apps/web/src/app/credits/page.tsx).
