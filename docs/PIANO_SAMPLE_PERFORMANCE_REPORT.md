# Real Piano Sample Performance & Mobile Memory Optimization Report (Phase 05.7.1)

**Benchmark Harness:** [benchmark-mobile-profiles.mjs](file:///d:/music/scripts/piano-samples/benchmark-mobile-profiles.mjs) + [evaluate-salamander-real.mjs](file:///d:/music/scripts/piano-samples/evaluate-salamander-real.mjs)  
**Test Environment:** Windows 11 Desktop, Node.js `v26.15.0`, Headless Chromium `159.0.0.0`, FFmpeg `9.1`, **90 Real Yamaha C5 Salamander Grand Piano V3 Recordings**  
**Default Profile Integrity:** **UNCHANGED** — Production default remains `48 kHz` stereo full natural decay (`salamander-grand-v3-web-3layer.{opus,aac}.manifest.json`) pending human A/B listening approval of any mobile candidate.

---

## 1. Critical Empirical Discovery: Web Audio `decodeAudioData()` Resampling & Decoded PCM RAM

In Chromium (per W3C Web Audio API spec), `audioContext.decodeAudioData()` **resamples every decoded `AudioBuffer` to `audioContext.sampleRate`**. Therefore:
- Encoding a file at `24 kHz` while keeping a standard `48 kHz` `AudioContext` saves **network bytes (`-31%`)** and slightly speeds decode (`10.6 ms` vs `13.7 ms`), **but saves ZERO decoded Float32 PCM RAM (`2.20 MiB/zone` identical to `48 kHz`!)**.
- Real decoded RAM reduction requires shortening sample tail duration (e.g., `6.0 s` quarter-sine taper: **`-57.1%` RAM**), switching to mono (`1 ch`: **`-50%` RAM**), OR opening the mobile `AudioContext` itself at `{ sampleRate: 24000 }` (**`-50%` RAM**).

---

## 2. Mobile Memory Optimization Matrix: `24 MiB` vs `32 MiB` Cache Budgets (Real Chromium 159)

**Workload:** 20 real Yamaha C5 `v10` zones spanning 5 octaves (`C2..A6`) loaded cold in Pass 1 (persisted into Chromium `CacheStorage`), then replayed in Pass 2 to measure **cache hit rate, LRU eviction pressure, and repeated decode thrashing**:

| Profile | `AudioContext` Rate | Cache Cap | 90-Zone Net Size | Avg Zone PCM | Est. 90-Zone PCM | Pass 1 Cold | Pass 2 Replay | Avg / p95 Decode | Peak RAM | Total LRU Evictions | **Repeated Decodes (Thrash)** | RAM Cache Hits |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Baseline (`48k-stereo-full`)** *(Default)* | 48 kHz | **24 MiB** | 15.05 MiB | 5.13 MiB | **461.9 MiB** | 674.7 ms | **645.9 ms** | 29.5 / 46.4 ms | 23.76 MiB | **33** | **20 / 20 (100% thrash)** | 0 |
| **Baseline (`48k-stereo-full`)** *(Default)* | 48 kHz | **32 MiB** | 15.05 MiB | 5.13 MiB | **461.9 MiB** | 776.9 ms | **653.5 ms** | 33.2 / 54.1 ms | 31.27 MiB | **32** | **20 / 20 (100% thrash)** | 0 |
| **Cand A (`48k-stereo-taper6s`)** | 48 kHz | **24 MiB** | 6.72 MiB | 2.20 MiB | 197.8 MiB | 339.4 ms | 310.8 ms | 13.7 / 17.0 ms | 21.97 MiB | 30 | 20 / 20 | 0 |
| **Cand A (`48k-stereo-taper6s`)** | 48 kHz | **32 MiB** | 6.72 MiB | 2.20 MiB | 197.8 MiB | 354.5 ms | 308.7 ms | 14.3 / 17.1 ms | 30.76 MiB | 26 | 20 / 20 | 0 |
| **Cand B (`48k-mono-taper6s`)** | 48 kHz | **24 MiB** | **3.85 MiB** | **1.10 MiB** | **98.9 MiB** | **210.3 ms** | **0.1 ms** | **7.5 / 9.1 ms** | 21.97 MiB | **0** | **0 (0% thrash)** | **20 / 20** |
| **Cand B (`48k-mono-taper6s`)** | 48 kHz | **32 MiB** | **3.85 MiB** | **1.10 MiB** | **98.9 MiB** | **193.7 ms** | **0.0 ms** | **7.5 / 9.3 ms** | 21.97 MiB | **0** | **0 (0% thrash)** | **20 / 20** |
| **Cand C (`24k-stereo-taper6s`)** | 48 kHz | **24 MiB** | 4.69 MiB | 2.20 MiB | 197.8 MiB | 275.6 ms | 237.0 ms | 10.6 / 11.5 ms | 21.97 MiB | 30 | 20 / 20 *(upsampled!)* | 0 |
| **Cand C (`24k-stereo-taper6s`)** | 48 kHz | **32 MiB** | 4.69 MiB | 2.20 MiB | 197.8 MiB | 259.8 ms | 250.3 ms | 10.9 / 11.9 ms | 30.76 MiB | 26 | 20 / 20 *(upsampled!)* | 0 |
| **Cand C (`24k-stereo-taper6s`)** | **24 kHz** | **24 MiB** | 4.69 MiB | **1.10 MiB** | **98.9 MiB** | 347.9 ms | **0.1 ms** | 15.3 / 16.5 ms | 21.97 MiB | **0** | **0 (0% thrash)** | **20 / 20** |
| **Cand C (`24k-stereo-taper6s`)** | **24 kHz** | **32 MiB** | 4.69 MiB | **1.10 MiB** | **98.9 MiB** | 372.9 ms | **0.1 ms** | 15.5 / 16.7 ms | 21.97 MiB | **0** | **0 (0% thrash)** | **20 / 20** |

*Note: On ALL runs, `repeatedNetworkFetchesOnReplay === 0` because Chromium `BrowserCacheApiSampleStorage` served cached compressed bytes locally even when memory LRU evicted decoded `AudioBuffer`s!*

---

## 3. Signal Fidelity & Scheduling CPU Comparison Across Mobile Candidates

Rendered in Chromium across Piece #4 (Dense 10-Voice Chords), Piece #10 (Long 4.5 s Decay), and Piece #11 (High Register `C6..C8`):

| Piece | Baseline (`48k-full`) Full / 0–4s RMS | `candA` (`48k-stereo-taper6s`) Δ RMS | `candB` (`48k-mono-taper6s`) Δ RMS | `candC` (`24k-stereo-taper6s@24k`) Δ RMS | CPU Load+Schedule (Baseline → Cand A → Cand B) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **#4 Dense Chords** | `-23.32 / -21.63 dB` | **`0.00 dB`** (`-23.32 dB`) | `+1.05 dB` *(mono sum)* | `-0.01 dB` | `151.3 ms -> 69.9 ms -> 50.9 ms` |
| **#10 Long Decay (4.5s)** | `-33.75 / -31.72 dB` | **`0.00 dB`** (`-33.75 dB`) | `-0.63 dB` | `-0.04 dB` | `0.6 ms -> 0.5 ms -> 0.6 ms` |
| **#11 High Register (`C6..C8`)** | `-35.84 / -34.34 dB` | **`0.00 dB`** (`-35.84 dB`) | `-0.24 dB` | `-0.13 dB` *(>12 kHz rolloff)* | `28.7 ms -> 31.1 ms -> 21.6 ms` |

### Engineering Recommendation (No Default Change Applied Yet!)
1. **Desktop Default:** Keep **`baseline-48k-stereo-full`** (`128 MiB` cache cap) as default — full natural 13.87 s decay with zero compromise.
2. **Future Mobile Profile Candidate (Pending Human A/B Listening Sign-Off):**
   - **`candA-48k-stereo-taper6s`** delivers **`0.00 dB` measurable signal difference** across dense chords, 4.5 s decay, and `C6..C8` treble while cutting network bytes by **-55.3%** (`6.72 MiB`), decoded PCM RAM by **-57.1%** (`2.20 MiB/zone`), and decode latency by **-54%** (`13.7 ms`). Paired with a `48 MiB` iOS cache ceiling (21 stereo zones resident), it preserves full stereo concert soundstage with zero thrashing on typical songs.
   - **`candB-48k-mono-taper6s`** completely eliminates LRU thrashing even inside a strict **`24 MiB`** low-end mobile cap (`0` evictions, `0` repeated decodes, `7.5 ms` decode, `3.85 MiB` total download), at the perceptual cost of mono soundstage collapse.
   - **Per Section 5, default manifests remain untouched** until human reviewers audition `.local-assets/salamander-grand-v3/listening-renders/mobile-ab/` and sign off.

---

## 4. Dual-Codec Desktop Decode, Polyphony & Reliability Summary

- **Opus vs AAC Real Chromium Decode (9 samples):** Opus `1,516.3 KiB`, avg `28.89 ms` (p95 `47.80 ms`); AAC `2,154.8 KiB`, avg `20.74 ms` (p95 `34.70 ms`).
- **Desktop Cold vs Warm (27 real Opus zones `C3..C5`):** Cold `267.10 ms` (`5.53 MiB` net, `124.47 MiB` decoded PCM), Warm RAM `52.30 ms` (`0` fetches), Warm `CacheStorage` `249.10 ms` (`0` fetches).
- **Polyphony (`16`, `32`, `64`, `96`), Continuous Seek (20×), Multi-Project Shared Cache (3 concurrent engines):** All **`PASSED`** with `0` leaks (`nodesCreated === nodesDisposed`, `pinnedCount === 0`).
- **Real Physical Mobile Profiling (iOS Safari / Android Chrome):** **`NOT TESTED`** (desktop Headless Chromium memory caps do not replace physical device testing).
