# Piano Sample Asset & Commercial Licensing Policy — Music Intelligence Studio (Phase 05.6)

**Scope:** Governs sourcing, commercial legal clearance, transcoding, cryptographic integrity, CDN/storage distribution, and runtime security enforcement for all acoustic piano audio samples used in MIS.

---

## 1. Fundamental Policy Rules

1. **Commercial Clearance Mandatory:** Every sample pack ingested into MIS MUST have verified primary-source licensing permitting commercial SaaS use, format transcoding (e.g., WAV/FLAC → Opus/OGG/M4A), and server/CDN distribution.
2. **Never Infer Sample License from Code License:** An MIT/Apache JavaScript library (such as Tone.js or a sampler wrapper) NEVER grants copyright clearance for audio recordings bundled with or referenced by tutorials/demos. Every recording's license MUST be verified independently from the recording copyright holder.
3. **Zero Unverified Binary Assets in Git:** Large multi-megabyte piano sample packs MUST NOT be committed to the Git repository or bundled into the Next.js frontend JS bundle. Samples are versioned immutable assets served from an allowlisted HTTPS CDN or signed private object storage.
4. **Hard Manifest Security Gate:** `SamplePianoRenderer` refuses to initialize any manifest with `commercialUseAllowed !== true`, missing attribution text when `attributionRequired === true`, non-HTTPS origins, embedded URL credentials, or missing 64-char SHA-256 checksums.

---

## 2. Verified Sample Source License Audit

| Candidate Source | Official Origin & Author | Verified Sample License | Commercial Use | Redistribution | Attribution Required | Format Conversion | CDN Distribution | Architectural Verdict & Caveats |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **Salamander Grand Piano V3** *(Yamaha C5, 48 kHz / 24-bit, 16 velocity layers, minor-third roots A0..C8)* | Alexander Holm (official SFZ/WAV distribution) | **CC-BY-3.0** (Creative Commons Attribution 3.0 Unported) | **Yes** | **Yes** | **Yes** — must credit **Alexander Holm**, link `https://creativecommons.org/licenses/by/3.0/`, and state modifications (e.g. Opus/AAC transcoding & trimming) | **Yes** | **Yes** (public CDN allowed with immutable versioned keys) | **Primary Approved Candidate for Phase 05.7+ Public Acoustic Tier.** Raw WAV is ~1.5 GB; MIS must transcode a curated 3–4 velocity layer web pack (~15–45 MB total, lazy-loaded per zone) and display mandatory attribution in Credits/About UI. |
| **Versilian Studios VSCO 2 Community Edition (Upright Piano)** | Versilian Studios / Sam Gossner (`github.com/sgossner/VSCO-2-CE`) | **CC0 1.0 Universal** (Public Domain Dedication) | **Yes** | **Yes** | **No** (courtesy credit recommended) | **Yes** | **Yes** | **Approved Secondary/Lightweight Candidate.** Unrestricted commercial rights, but upright timbre with fewer dynamic layers — not a concert grand replacement. |
| **University of Iowa EMS Musical Instrument Samples (Grand Piano)** | Lawrence Fritts, University of Iowa Electronic Music Studios (`theremin.music.uiowa.edu`) | **Explicit Unrestricted Terms** (*"used for any projects, without restrictions"*) | **Yes** | **Yes** | **No** (courtesy credit recommended) | **Yes** | **Yes** | **Approved Research/Alternative Candidate (Trademark Caveat).** Dry anechoic recordings require consistent trimming/normalization; **do NOT use the trademarked brand name "Steinway"** in MIS product branding/titles without separate trademark permission. |
| **Proprietary MIS Studio-Recorded Grand Piano** *(Future Commercial Tier)* | Music Intelligence Studio (commissioned work-for-hire / owned copyright) | **Proprietary / All Rights Reserved (MIS-Owned)** | **Yes** | **Internal SaaS Only (No Public Redistribution)** | **No** | **Yes** | **Private S3 + Signed CDN URLs (`accessScope: 'private_signed'`)** | **Target Commercial GA Tier.** Requires dedicated recording budget, signed short-lived URL delivery, and strict CORS/access control. |
| **MIS Deterministic Procedural WAV Test Fixture** *(Phase 05.6 CI Only)* | Music Intelligence Studio Engineering (`generateTestPianoSamplePack`) | **MIT / Internal Test Fixture** | **Yes** | **Yes** | **No** | **Yes** | **Runtime in-memory / local loopback test server only** | **Used Exclusively in Phase 05.6 Automated Unit, Security, Benchmark & Headless Browser CI.** Not an acoustic grand piano recording. |
| **Commercial VST / DAW Extracts** *(Kontakt, Synthogy Ivory, Keyscape, Garritan, etc.)* | Various commercial vendors | Commercial EULA prohibiting sample extraction/redistribution | **NO** | **NO** | N/A | **NO** | **FORBIDDEN** | **Strictly Rejected.** |
| **Community SF2 / SoundFonts with GPL / CC-BY-NC / Unknown Provenance** | Community archives | GPL / CC-BY-NC / Unverified | **NO / Unverified** | Restricted / Risky | Varies | Risky | **FORBIDDEN** | **Strictly Rejected.** |

---

## 3. Public vs Proprietary Access Control & CDN Security Policy

| Control | `accessScope: 'public_cdn'` (e.g., Salamander CC-BY-3.0) | `accessScope: 'private_signed'` (e.g., MIS Proprietary Samples) |
| :--- | :--- | :--- |
| **Transport** | HTTPS mandatory (`https://` only; TLS 1.2+) | HTTPS mandatory (`https://` only; TLS 1.2+) |
| **Origin Allowlist** | Enforced via `SampleUrlSecurityPolicy.allowedOrigins` (never reads URLs from Music IR) | Enforced via `SampleUrlSecurityPolicy.allowedOrigins` (private CDN/S3 gateway origin) |
| **URL Credentials** | Embedded `user:pass@` and credential query params (`token`, `secret`, `key`, `auth`) strictly rejected | Embedded `user:pass@` strictly rejected; short-lived signed query parameters permitted ONLY on allowlisted origin |
| **CORS & Credentials** | `mode: 'cors'`, `credentials: 'omit'`; CDN serves `Access-Control-Allow-Origin` scoped to MIS web origins | `mode: 'cors'`, explicit signed-URL authorization; never expose raw private bucket |
| **HTTP Cache Policy** | Immutable versioned asset paths: `Cache-Control: public, max-age=31536000, immutable` | Private edge caching: `Cache-Control: private, max-age=300` (short-lived) |
| **Integrity Verification** | Mandatory Web Crypto SHA-256 check on raw downloaded bytes BEFORE `decodeAudioData()` | Mandatory Web Crypto SHA-256 check on raw downloaded bytes BEFORE `decodeAudioData()` |
| **Versioning & Invalidation** | Immutable path `/piano/<manifestId>/<sampleVersion>/<file>`; bumping `sampleVersion` invalidates in-memory LRU and browser Cache API entries automatically | Same immutable `sampleVersion` keyspace + signed URL expiration |
| **Code Execution Safety** | Zero `eval`, zero dynamic script loading, hard byte ceiling (`maxSampleBytes = 25 MiB`) | Zero `eval`, zero dynamic script loading, hard byte ceiling (`maxSampleBytes = 25 MiB`) |

---

## 4. Checksum Generation & Verification Procedure (For Real Sample Packs)

Before any sample release is promoted to staging/production CDN:
1. Encode master audio assets deterministically (fixed FFmpeg/Opus/AAC encoder version and parameters) into versioned directory `piano/<manifestId>/<sampleVersion>/`.
2. Compute lowercase 64-char SHA-256 digest for every sample file (`sha256sum` / Node `crypto.createHash('sha256')` / Web Crypto `crypto.subtle.digest('SHA-256')`).
3. Record exact `byteLength`, `sampleRate`, `format`, `sha256`, `rootNote`, `[minNote, maxNote]`, `velocityLayerId`, and audited `license` block inside the signed/versioned `PianoSampleManifest` JSON.
4. Verify in CI with `assertValidPianoSampleManifest(manifest, prodUrlPolicy)` and end-to-end download + checksum verification before publishing to customers.
