# Piano Sample Transcoding & Packaging Pipeline — Music Intelligence Studio (Phase 05.7)

**Pipeline Scripts:**
- Acquisition: [acquire-salamander-v3.mjs](file:///d:/music/scripts/piano-samples/acquire-salamander-v3.mjs)
- Transcode, Verify & Manifest Build: [build-salamander-pack.mjs](file:///d:/music/scripts/piano-samples/build-salamander-pack.mjs)

**Toolchain Verified:** `ffmpeg version 9.1-full_build` (`libopus`, `aac`, `ffprobe`, `volumedetect`)

---

## 1. Pipeline Stages

```mermaid
flowchart LR
    SRC["Pinned Upstream FLAC\n(90 files, 48kHz/24-bit stereo\n132.06 MiB)"]
    PROBE["ffprobe + volumedetect\n(Metadata & Dynamic Baseline)"]
    OPUS["FFmpeg libopus\n48kHz stereo, 96 kbps VBR\n(Chrome/Edge/Firefox)"]
    AAC["FFmpeg aac\n48kHz stereo, 128 kbps +faststart\n(Safari macOS / iOS)"]
    QA["Automated Quality Gate\n(Codec, SR=48k, 2ch, Dur delta<=150ms, 0 clipping)"]
    HASH["SHA-256 + Manifest Generator\n(assertValidPianoSampleManifest)"]
    DEC["Headless Chromium\ndecodeAudioData() Verification"]
    CDN["Versioned Immutable CDN\n/piano/<id>/<version>/"]

    SRC --> PROBE
    PROBE --> OPUS
    PROBE --> AAC
    OPUS --> QA
    AAC --> QA
    QA --> HASH
    HASH --> DEC
    DEC --> CDN
```

---

## 2. Acoustic Preservation Rules (Critical Engineering Decisions)

1. **Zero Per-File Loudness Normalization (`0 dB` gain offset):** Applying `loudnorm` or independent per-file peak normalization to `v4`, `v10`, and `v15` would obliterate the true dynamic contrast between soft (`pp`) and fortissimo (`ff`) hammer strikes. The pipeline strictly preserves original relative acoustic amplitudes across all 90 recordings.
2. **Full Natural Decay Retained:** No aggressive tail truncation was applied; all 90 samples keep their full natural Yamaha C5 acoustic decay (mean `13.87 s` per note, `1,247.98 s` total audio across 90 files).
3. **Deterministic Metadata Stripping (`-vn -map_metadata -1`):** Eliminates extraneous container tags so hashes remain clean and compact.
4. **URL-Safe Normalized Asset Keys:** Upstream sharp filenames (`D#1v10.flac`, `F#1v10.flac`) are normalized to `Ds1_v10.ogg` / `Fs1_v10.m4a` so keys satisfy `assertSafeAssetKey` without `%23` encoding hazards across CDNs.

---

## 3. Exact Encoding Profiles & Codec Rationale

| Profile | Container / MIME | Encoder & Flags | Target Browsers | Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Opus Web Pack** | OGG (`audio/ogg`) | `libopus -b:a 96k -vbr on -compression_level 10 -application audio -ar 48000 -ac 2` | Chrome, Edge, Firefox, Android Chrome | Best perceptual transparency per kilobyte (`15.05 MiB` total — `22%` smaller than AAC), native 48 kHz internal rate (zero resampling!). |
| **AAC Web Pack** | MP4/M4A (`audio/mp4`) | `aac -b:a 128k -ar 48000 -ac 2 -movflags +faststart` | macOS Safari, iOS Mobile Safari, universal fallback | Native Apple CoreAudio hardware/C++ decoding (`+faststart` moves `moov` atom to file front); mandatory because Safari does not universally support OGG Opus in `decodeAudioData()`. |

Runtime selection is handled automatically by [`selectCompatibleSampleManifest`](file:///d:/music/packages/piano-playback/src/samples/codec-selector.ts) without assuming uniform codec support.

---

## 4. Actual Measured Pipeline Output (90 Real Yamaha C5 Recordings)

| Metric | Source FLAC (48 kHz / 24-bit) | Transcoded Opus/OGG (96k VBR) | Transcoded M4A/AAC (128k) |
| :--- | ---: | ---: | ---: |
| **Files Encoded & Verified** | 90 (30 roots × 3 layers) | 90 | 90 |
| **Total Compressed Size** | **132.06 MiB** (`138,478,701 B`) | **15.05 MiB** (`15,785,372 B`) | **19.31 MiB** (`20,247,592 B`) |
| **Compression Ratio vs FLAC** | 1.00× | **8.77×** | **6.84×** |
| **Avg File Size / Zone** | 1,502.6 KiB | **171.3 KiB** | **219.7 KiB** |
| **Full 90-Zone Decoded Float32 PCM RAM** | 457.03 MiB | 457.03 MiB | 457.03 MiB |
| **Avg Decoded Float32 PCM / Zone** | 5.08 MiB | 5.08 MiB | 5.08 MiB |
| **`v4` (piano) Avg Mean Volume** | `-41.14 dB` | **`-41.15 dB`** (peak `-9.4 dB`) | **`-41.15 dB`** (peak `-9.6 dB`) |
| **`v10` (mf) Avg Mean Volume** | `-35.62 dB` | **`-35.62 dB`** (peak `-5.5 dB`) | **`-35.63 dB`** (peak `-5.6 dB`) |
| **`v15` (ff) Avg Mean Volume** | `-30.00 dB` | **`-29.99 dB`** (peak `-1.1 dB`) | **`-30.01 dB`** (peak `-1.1 dB`) |
| **Real Chromium `decodeAudioData()` (9-sample probe)** | N/A | **9/9 OK** (avg `28.89 ms`, p95 `47.80 ms`) | **9/9 OK** (avg `20.74 ms`, p95 `34.70 ms`) |

**Generated Production Manifests (Validated by `assertValidPianoSampleManifest`):**
- Opus (`audio/ogg`): [salamander-grand-v3-web-3layer.opus.manifest.json](file:///d:/music/packages/piano-playback/manifests/salamander-grand-v3-web-3layer.opus.manifest.json)  
  `SHA-256: ed694002cc5ecaa0dc631f0152416c2790215f45dffd18afe072c2f00a74187d`
- AAC (`audio/mp4`): [salamander-grand-v3-web-3layer.aac.manifest.json](file:///d:/music/packages/piano-playback/manifests/salamander-grand-v3-web-3layer.aac.manifest.json)  
  `SHA-256: 3d19545b941b9212676b7bcd03de707f23caa0f49c7d5de0122dd56475b08e20`
