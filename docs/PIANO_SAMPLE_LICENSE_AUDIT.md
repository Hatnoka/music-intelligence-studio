# Piano Sample License Audit — Salamander Grand Piano V3 (Phase 05.7)

**Audited Pack:** Salamander Grand Piano V3 (Yamaha C5 Acoustic Grand Piano)  
**Audit Date:** December 16, 2026  
**Audit Outcome:** **APPROVED FOR COMMERCIAL SAAS USE (SUBJECT TO MANDATORY CC-BY-3.0 ATTRIBUTION, MODIFICATION NOTICE & NON-DRM DISTRIBUTION)**

---

## 1. Primary Upstream Provenance (Directly Verified — Not Inferred from Any JS Library)

| Provenance Field | Verified Primary Value |
| :--- | :--- |
| **Work Title** | Salamander Grand Piano V3 |
| **Original Author / Copyright Holder** | **Alexander Holm** |
| **Instrument & Recording Specs** | Yamaha C5 Grand Piano, 48 kHz / 24-bit stereo, 16 velocity layers sampled in minor thirds (`A0..C8`, 30 roots), two AKG C414 microphones in AB position (~12 cm above strings) |
| **Original Archive URI** | `https://archive.org/details/SalamanderGrandPianoV3` |
| **Upstream FLAC / SFZ Repository** | `https://github.com/sfzinstruments/SalamanderGrandPiano` (FLAC remapping by `kinwie`) |
| **Pinned Upstream Commit SHA** | `3382bf9496bba2486f5ab0de55a264d1dfc38404` (verified verbatim `LICENSE` and `README.md`) |
| **License Name & SPDX Identifier** | Creative Commons Attribution 3.0 Unported (**`CC-BY-3.0`**) |
| **Official License Deed & Legal Code URI** | `https://creativecommons.org/licenses/by/3.0/` |
| **Acquisition Script** | [acquire-salamander-v3.mjs](file:///d:/music/scripts/piano-samples/acquire-salamander-v3.mjs) (verifies verbatim `LICENSE` header before downloading any FLAC audio) |

---

## 2. Clause-by-Clause Legal Rights Verification (From Verbatim Upstream `LICENSE`)

| Legal Requirement | CC-BY-3.0 Legal Code Reference | Verified Right / Obligation | MIS Compliance Control |
| :--- | :--- | :--- | :--- |
| **Commercial SaaS Use** | **Section 3 (License Grant)** | Worldwide, royalty-free, non-exclusive, perpetual license with **no Non-Commercial restriction**. | Approved for paid MIS SaaS tiers. |
| **Format Transcoding & Subset Selection (Adaptations)** | **Section 3(b)** & **Section 3 closing paragraph** | Explicitly authorizes creating Adaptations and making *"such modifications as are technically necessary to exercise the rights in other media and formats"* (48 kHz FLAC → 48 kHz Opus/OGG & M4A/AAC), provided changes are clearly identified. | Manifests and `/credits` UI explicitly state: *"selected 3 velocity layers (v4, v10, v15) across 30 minor-third roots and transcoded from 48 kHz 24-bit FLAC to Opus/OGG and M4A/AAC without per-file dynamic compression."* |
| **CDN Distribution & Digital Streaming** | **Section 1(h), Section 3(c)–(d), Section 4(a)** | Explicitly permits public distribution & digital transmission via CDN. **CRITICAL CLAUSE (Section 4(a)):** MIS may NOT impose DRM or *"effective technological measures"* that restrict recipients' CC-BY-3.0 rights on the distributed samples, nor impose terms contradicting CC-BY-3.0. | Served strictly under `accessScope: 'public_cdn'` with NO DRM/encryption-lock; CDN responses include standard CORS + immutable caching only. |
| **Mandatory Attribution** | **Section 4(b)** | Must retain copyright notice and provide reasonable to the medium: (i) Author (**Alexander Holm**), (ii) Title (*Salamander Grand Piano V3*), (iii) Source URI & License URI (`https://creativecommons.org/licenses/by/3.0/`), (iv) Modification statement. | Rendered directly in customer-facing web app footer ([audio-attribution-notice.tsx](file:///d:/music/apps/web/src/components/audio-attribution-notice.tsx)) and dedicated [/credits](file:///d:/music/apps/web/src/app/credits/page.tsx) page, AND embedded in both committed JSON manifests. |
| **SFZ/FLAC Derivative Courtesy Notice** | Upstream `README.md` | Requests explicit citation of `sfzinstruments/SalamanderGrandPiano` (`kinwie`) when deriving from the FLAC/SFZ package. | Credited in both `/credits` page and manifest `license.attributionText`. |
| **No Implied Endorsement** | **Section 4(b) final clause** | Must NOT implicitly or explicitly imply affiliation, sponsorship, or endorsement by Alexander Holm or contributors. | Explicit *"no endorsement implied"* disclaimer included in footer notice and `/credits` page. |
| **Moral Rights / Integrity** | **Section 4(c)** | Must not distort or mutilate the work in a manner prejudicial to the author's reputation. | Pipeline preserves original acoustic dynamics (`<= 0.01 dB` delta) and natural decay with zero clipping (`0` clipped samples). |

---

## 3. Compliance Verification Artifacts

- **Committed Opus Manifest:** [salamander-grand-v3-web-3layer.opus.manifest.json](file:///d:/music/packages/piano-playback/manifests/salamander-grand-v3-web-3layer.opus.manifest.json)
- **Committed AAC Manifest:** [salamander-grand-v3-web-3layer.aac.manifest.json](file:///d:/music/packages/piano-playback/manifests/salamander-grand-v3-web-3layer.aac.manifest.json)
- **User-Facing Web UI Attribution:** [audio-attribution-notice.tsx](file:///d:/music/apps/web/src/components/audio-attribution-notice.tsx), [credits/page.tsx](file:///d:/music/apps/web/src/app/credits/page.tsx), wired into [layout.tsx](file:///d:/music/apps/web/src/app/layout.tsx).
- **Automated License Gate Test:** [real-manifest-and-security.spec.ts](file:///d:/music/packages/piano-playback/test/real-manifest-and-security.spec.ts) asserts `commercialUseAllowed === true`, `spdxId === 'CC-BY-3.0'`, `author === 'Alexander Holm'`, and mandatory attribution presence on every CI run.

*Note: This engineering audit verifies primary license text and compliance controls; final legal sign-off by commercial counsel before Public GA remains standard company governance.*
