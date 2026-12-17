# Piano Sample Manifest Specification v1.0.0 — Music Intelligence Studio (Phase 05.6)

**Implementation:** [sample-manifest.ts](file:///d:/music/packages/piano-playback/src/samples/sample-manifest.ts)  
**Schema Version:** `1.0.0`

---

## 1. Purpose

`PianoSampleManifest` decouples acoustic sample packs completely from `LookAheadScheduler` and Canonical Music IR v1.0.0. Any commercially cleared piano sample pack (single-layer, 3-layer, or 16-layer) is described declaratively, validated strictly before any network I/O, and versioned for deterministic cache invalidation.

---

## 2. Top-Level Schema (`PianoSampleManifest`)

| Field | Type | Required | Constraints |
| :--- | :--- | :---: | :--- |
| `schemaVersion` | `'1.0.0'` | Yes | Exact schema version constant (`PIANO_SAMPLE_MANIFEST_SCHEMA_VERSION`). |
| `manifestId` | `string` | Yes | Safe identifier matching `/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/`. |
| `instrumentName` | `string` | Yes | Human-readable instrument name (`length >= 2`). |
| `sampleVersion` | `string` | Yes | Immutable release version (e.g., `1.0.0`, `2026.12.1`) used as cache invalidation namespace. |
| `accessScope` | `'public_cdn' \| 'private_signed'` | Yes | Separates public CDN distribution from private signed-URL access control. |
| `license` | `PianoSampleLicenseMetadata` | Yes | `commercialUseAllowed` MUST be strictly `true`; non-empty `spdxId` and `author`; `attributionText` required when `attributionRequired: true`. |
| `defaults` | `PianoSampleManifestDefaults` | Yes | `sampleRate` (`22050..192000`), `format`, `maxPitchShiftSemitones` (`0..6`, recommended `<= 3`), `attackSeconds` (`0..0.5`), `releaseSeconds` (`(0..5.0]`). |
| `velocityLayers` | `PianoSampleVelocityLayer[]` | Yes | Contiguous, non-overlapping coverage of full MIDI velocity range `1..127`. `length === 1` explicitly indicates single-layer pack; `length > 1` indicates genuine multi-velocity layers. |
| `zones` | `PianoSampleZone[]` | Yes | Non-empty list of unique `zoneId` definitions mapping pitches & velocity layers to verified sample files. |

---

## 3. Zone Definition (`PianoSampleZone`)

| Field | Type | Validation Rule |
| :--- | :--- | :--- |
| `zoneId` | `string` | Unique non-empty identifier within manifest. |
| `rootNote` | `integer` | MIDI note `21..108` (`A0..C8`). |
| `minNote`, `maxNote` | `integer` | `21 <= minNote <= rootNote <= maxNote <= 108`, AND `max(rootNote - minNote, maxNote - rootNote) <= defaults.maxPitchShiftSemitones`. |
| `velocityLayerId` | `string` | Must exist in `manifest.velocityLayers`. |
| `assetKey` | `string` | Matches `/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,255}$/`; rejects `..`, `//`, `\`, leading/trailing `/`. |
| `url` | `string` | Passes `assertSafeSampleUrl`: HTTPS required, origin in `allowedOrigins`, no embedded `user:pass@`, no `..` / `%2e%2e` / null bytes, no credential query params on `public_cdn`. |
| `format` | `SampleAudioFormat` | One of `audio/wav`, `audio/ogg`, `audio/mpeg`, `audio/mp4`, `audio/flac`, `audio/webm`. |
| `sampleRate` | `integer` | `22050..192000`. |
| `byteLength` | `integer` | `1..maxSampleBytes` (default max `25 MiB` per individual note sample). |
| `sha256` | `string` | Lowercase 64-character hex SHA-256 digest (`/^[a-f0-9]{64}$/`), verified against downloaded raw bytes BEFORE `decodeAudioData()`. |
| `loopPoints` | `{ startSeconds, endSeconds } \| null` | Optional; if provided, `0 <= startSeconds < endSeconds`. |
| `attackSeconds`, `releaseSeconds`, `gainDb` | `number` | Optional per-zone envelope/gain trim overrides. |

---

## 4. Validation Error Codes

`validatePianoSampleManifest` / `assertValidPianoSampleManifest` emit typed issues:
- `UNSUPPORTED_MANIFEST_SCHEMA`
- `INVALID_SAMPLE_MANIFEST`
- `UNVERIFIED_SAMPLE_LICENSE`
- `INVALID_ASSET_KEY`
- `UNTRUSTED_AUDIO_ASSET_URL`
- `INVALID_CHECKSUM_FORMAT`
- `EXCESSIVE_PITCH_SHIFT`
- `INVALID_VELOCITY_LAYERS`
- `INVALID_ZONE_DEFINITION`
- `SAMPLE_SIZE_LIMIT_EXCEEDED`

---

## 5. Cache Key & Version Invalidation Rule

Every decoded sample buffer is keyed canonically as:
```text
${manifestId}@${sampleVersion}:${assetKey}
```
When `PianoSampleLoader` initializes with a new `sampleVersion` for the same `manifestId`, it automatically invokes:
1. `cache.invalidateStaleVersions(manifestId, sampleVersion)` on the in-memory LRU cache.
2. `persistentStorage.deleteByManifestExceptVersion(manifestId, sampleVersion)` on any attached browser Cache API / persistent adapter.

---

## 6. Example Manifest Excerpt (Salamander-Topology Minor-Third 3-Layer Pack)

```json
{
  "schemaVersion": "1.0.0",
  "manifestId": "salamander-grand-web-3layer",
  "instrumentName": "Salamander Grand Piano (Web 3-Layer Opus)",
  "sampleVersion": "1.0.0",
  "accessScope": "public_cdn",
  "license": {
    "spdxId": "CC-BY-3.0",
    "name": "Creative Commons Attribution 3.0 Unported",
    "author": "Alexander Holm",
    "sourceUrl": "https://creativecommons.org/licenses/by/3.0/",
    "commercialUseAllowed": true,
    "redistributionAllowed": true,
    "attributionRequired": true,
    "attributionText": "Salamander Grand Piano by Alexander Holm (CC-BY-3.0), transcoded to Opus for web playback by Music Intelligence Studio.",
    "formatConversionAllowed": true,
    "verifiedAt": "2026-12-16T00:00:00Z"
  },
  "defaults": {
    "sampleRate": 48000,
    "format": "audio/ogg",
    "maxPitchShiftSemitones": 2,
    "attackSeconds": 0.003,
    "releaseSeconds": 0.16
  },
  "velocityLayers": [
    { "layerId": "v4", "name": "piano", "minVelocity": 1, "maxVelocity": 52 },
    { "layerId": "v10", "name": "mezzo-forte", "minVelocity": 53, "maxVelocity": 96 },
    { "layerId": "v15", "name": "fortissimo", "minVelocity": 97, "maxVelocity": 127 }
  ],
  "zones": [
    {
      "zoneId": "v10_c4",
      "rootNote": 60,
      "minNote": 59,
      "maxNote": 61,
      "velocityLayerId": "v10",
      "assetKey": "piano/salamander-grand-web-3layer/1.0.0/v10_c4.ogg",
      "url": "https://cdn.musicintelligencestudio.com/piano/salamander-grand-web-3layer/1.0.0/v10_c4.ogg",
      "format": "audio/ogg",
      "sampleRate": 48000,
      "byteLength": 148920,
      "sha256": "<64-hex-sha256-computed-at-packaging-time>",
      "loopPoints": null
    }
  ]
}
```
