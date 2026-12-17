# Phase 05.3 — Piano Transcription Model Research, License Review, Benchmark & Performance Report

**Project:** Music Intelligence Studio (MIS)  
**Scope:** Stage A (Model Research, License Review & Benchmark Evaluation), Stage B (Model Selection), and Performance & Security Verification for Piano-Only Automatic Music Transcription (AMT).  
**Date:** December 2026  
**Benchmark Artifact:** [benchmark_report.json](file:///d:/music/services/ai-transcription/benchmarks/results/benchmark_report.json)  
**Reproducible Harness:** [run_benchmark.py](file:///d:/music/services/ai-transcription/benchmarks/run_benchmark.py)

---

## 1. Executive Summary & Honest Maturity Classification

This report evaluates polyphonic piano transcription architectures for commercial SaaS deployment in Music Intelligence Studio. We strictly separate four maturity tiers so engineering and product stakeholders never conflate a working pipeline with commercial piano-grade perfection:

| Maturity Tier | Models / Engines | Justification |
| :--- | :--- | :--- |
| **Research Candidates** | ByteDance High-Resolution Piano Transcription (`bytedance/piano_transcription`), Transkun (`Yujia-Yan/Transkun`), Sony hFT-Transformer, Magenta Onsets & Frames / MT3, Spotify Basic Pitch | Broad survey of SOTA and commercial AMT architectures. |
| **Disqualified / Blocked for Commercial Pretrained Weights** | **Sony hFT-Transformer** (weights: `CC BY-NC-SA 4.0` — strictly Non-Commercial); **Pretrained MAESTRO-trained checkpoints of ByteDance / Transkun** (trained on `MAESTRO v1–v3`, `CC BY-NC-SA 4.0` derivative-work legal risk; distributed as PyTorch `.pth`/`.pt` pickle checkpoints); **Magenta Onsets & Frames / MT3** (legacy/archived TF1/T5X/JAX ecosystems). | Zero unclear-license or non-commercial weights permitted in commercial MIS deployment; zero pickle deserialization allowed. |
| **Benchmark Candidates (Evaluated Live in Stage A)** | 1. `dsp-harmonic-poly-v1` (non-neural STFT harmonic salience baseline)<br>2. `basic-pitch-icassp2022-default` (Apache-2.0 Spotify Basic Pitch ONNX, stock thresholds + `melodia_trick=True`)<br>3. `basic-pitch-piano-v1` (Apache-2.0 Spotify Basic Pitch ONNX, validation-tuned piano decoder: `onset=0.55`, `frame=0.50`, `min_note_ms=65`, `melodia_trick=False`, `energy_tol=5`) — evaluated **unsegmented** AND **segmented (5s/1s overlap + `SegmentNoteMerger`)** | Commercially clean (`Apache-2.0` code + weights), `.onnx` zero-pickle format, runs deterministically on CPU with reproducible empirical evaluation. |
| **Selected Initial Engine (v1 Baseline — Beta / Pre-Production)** | **`spotify_basic_pitch` / `basic-pitch-piano-v1@1.0.0`** | Best commercially clean, zero-pickle, CPU-efficient polyphonic baseline: Held-out Test **Onset F1 = `0.9673`**, **Note F1 = `0.8145`**, **Frame F1 = `0.9233`**, **0 octave errors**, **0 silence FPs**, **RTF = `0.0077`** (130x faster than real time on 4 CPU threads), **237.5 MB Peak RAM**. |
| **Production-Ready Commercial Piano Model (GA)** | **NOT YET DECLARED** | `basic-pitch-piano-v1` does **not** estimate calibrated piano hammer velocity (`velocity: null`) or sustain pedal (`CC64`), has not yet been evaluated on commercially licensed real acoustic grand piano stems (Yamaha Disklavier / Steinway room recordings with heavy pedaling), and exhibits known offset-tail sensitivity on bright/fortissimo and high-register decay. |

---

## 2. Stage A — Model Architecture & Commercial License Research

### 2.1 Candidate Model Comparison Matrix

| Candidate Model | Architecture | Input Format & Sample Rate | Polyphony & Pitch Range | Onset / Offset / Velocity / Pedal | Model Size & Runtime Format | Hardware & RAM/VRAM | Code License | Pretrained Weights License & Commercial Risk | Maintenance Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Spotify Basic Pitch (`spotify/basic-pitch`)** | Lightweight 2D CNN over embedded Harmonic Constant-Q Transform (HCQT); 3 output heads (`contour`, `note`, `onset`) | 22,050 Hz mono float32 (2.0s / 43,844-sample windows, 30-frame overlap) | Polyphonic; 88 piano keys (`MIDI 21–108`, A0–C8) | Onset: **Yes**; Offset: **Yes** (frame-tracked); Velocity: **No**; Pedal: **No** | **225 KB** (`230,444` bytes `nmp.onnx`) — native ONNX, **zero pickle** | **CPU-first** (1–4 vCPU, **~237 MB RSS**, GPU not required) | **Apache 2.0** | **Apache 2.0** (weights bundled in official repo under Apache-2.0, trained on multi-instrument datasets including proprietary/licensed mixes). **Commercial-safe.** | Actively used; lightweight ONNX runtime completely decoupled from legacy `tensorflow` / Python 3.11 pin |
| **ByteDance High-Resolution Piano Transcription (`bytedance/piano_transcription`)** | CRNN (Acoustic ConvStack + BiGRU) with continuous regression of onset/offset shifts, frame, velocity & sustain pedal | 16,000 Hz mono (10s segments) | Polyphonic piano; 88 keys (`MIDI 21–108`) | Onset: **Yes** (high-res regression); Offset: **Yes**; Velocity: **Yes**; Sustain Pedal: **Yes** | ~172 MB PyTorch `.pth` checkpoint (**pickle format**) | GPU strongly preferred (~2–4 GB VRAM; CPU RTF ~0.5–1.5x) | **MIT** | Zenodo weights tagged **CC BY 4.0**, **BUT trained directly on MAESTRO v2 (`CC BY-NC-SA 4.0`)** — commercial derivative-work ambiguity + `.pth` pickle supply-chain risk. Requires commercial-clean retraining + ONNX/safetensors export. | Stable reference repo (low recent commit cadence) |
| **Transkun (`Yujia-Yan/Transkun`)** | Semi-CRF + Conformer/Transformer piano transcription (SOTA on MAESTRO benchmarks) | 44,100 Hz stereo/mono | Polyphonic piano; 88 keys (`MIDI 21–108`) | Onset: **Yes**; Offset: **Yes**; Velocity: **Yes**; Pedal: **Yes** (v2) | ~57–110 MB PyTorch `.pt` (**pickle**) or community ONNX splits | GPU preferred (~2–6 GB VRAM); slow on CPU | **MIT** | Pretrained weights trained on **MAESTRO (`CC BY-NC-SA 4.0`)**; commercial SaaS legal sign-off or clean commercial retraining + verified ONNX export required. | Active research repo (`v2.0` released) |
| **Sony hFT-Transformer** | Hierarchical Frequency-Time Transformer | 16,000 Hz mono | Polyphonic piano; 88 keys (`MIDI 21–108`) | Onset: **Yes**; Offset: **Yes**; Velocity: **Yes**; Pedal: **No** | ~100–250 MB PyTorch `.pth` | GPU required for interactive latency | **MIT** | **DISQUALIFIED:** Pretrained weights explicitly licensed **`CC BY-NC-SA 4.0` (Non-Commercial)**. Cannot be deployed in commercial MIS. | Research reference implementation |
| **Magenta Onsets & Frames / MT3 (Google)** | CRNN (O&F) / T5X Encoder-Decoder Transformer (MT3) | 16,000 Hz mono | Polyphonic; 88 keys (O&F) / multi-instrument (MT3) | Onset: **Yes**; Offset: **Yes**; Velocity: **Yes** (O&F); Pedal: **No** | ~100 MB (O&F) / ~180 MB (MT3) | O&F: CPU/GPU; MT3: GPU/TPU | **Apache 2.0** | Apache 2.0 code/weights, **HOWEVER** O&F relies on deprecated TF1/Magenta stack and MT3 depends on heavy JAX/T5X stack with archival maintenance status. | **Archived / Legacy** (high maintenance risk) |

### 2.2 Benchmark & Training Dataset License Review

Commercial compliance prohibits silently bundling or training on non-commercial academic corpora:

| Dataset | Content | License | Commercial Use Policy for MIS |
| :--- | :--- | :--- | :--- |
| **MAESTRO v1–v3** (Google Magenta) | ~200 hours of Yamaha Disklavier concert grand piano audio + aligned MIDI | **`CC BY-NC-SA 4.0`** (Non-Commercial, ShareAlike) | **EXCLUDED** from MIS repository, CI, commercial training, and commercial redistribution. |
| **MAPS** (Télécom ParisTech) | Isolated notes, chords, and pieces on Disklavier + synthetic pianos | **Academic / Non-Commercial Research License** | **EXCLUDED** from MIS commercial assets and training. |
| **GiantMIDI-Piano** (ByteDance) | 10,855 classical piano MIDI files transcribed from YouTube | **CC BY 4.0** (MIDI only; source audio copyrighted) | **NOT USED** as ground-truth benchmark (auto-transcribed by ByteDance model → circular ground truth; underlying recordings require copyright clearance). |
| **MIS Deterministic Physical-Acoustic Piano Benchmark v1.0** (`benchmarks/`) | 18 composition-disjoint solo piano pieces (5 `validation`, 13 held-out `test`), exact ground-truth MIDI/note events, 3 timbres (`acoustic_grand`, `bright_upright`, `electric_piano`), harmonic inharmonicity, velocity-coupled brightness, hammer attack transient, damper release, and calibrated 20 dB SNR noisy/empty edge cases | **100% MIS-Owned Proprietary / Commercial-Safe** (deterministic Python generator; zero third-party copyright or NC restrictions) | **USED IN PHASE 05.3** as reproducible regression & ablation benchmark. **Limitation:** Does not replace future evaluation against commercially licensed real acoustic grand piano recordings (e.g., licensed Disklavier/studio sessions). |

---

## 3. Benchmark Methodology & Evaluation Metrics

All evaluations were executed using [run_benchmark.py](file:///d:/music/services/ai-transcription/benchmarks/run_benchmark.py) and [metrics.py](file:///d:/music/services/ai-transcription/benchmarks/metrics.py) with **zero circular ground truth** (ground-truth note events are authored deterministically prior to acoustic synthesis, never generated by any candidate model).

### 3.1 Split & Data-Leakage Discipline
- **Validation Split (5 pieces, 58 reference notes, 21.4 s total audio):** `val_single_notes_scale`, `val_chords_upright`, `val_arpeggio`, `val_polyphonic`, `val_electric_mixed`. Used **exclusively** to tune decoder thresholds (`basic-pitch-piano-v1` vs stock `basic-pitch-icassp2022-default`).
- **Held-Out Test Split (13 composition-disjoint pieces, 134 reference notes + empty silence, 66.3 s total audio):** `test_single_note`, `test_chord`, `test_arpeggio`, `test_polyphonic_passage`, `test_high_register`, `test_low_register`, `test_soft_dynamics`, `test_strong_dynamics`, `test_fast_passage`, `test_slow_passage`, `test_long_sustained_segment_boundary` (13.0 s spanning 5 s & 10 s segment boundaries), `test_noisy_recording` (20 dB SNR), `test_empty_silence` (3.0 s pure silence). Never used to select thresholds.
- **Preprocessing Profile:** `piano_transcription_v1@1.0.0` (22,050 Hz mono PCM16, no silence trimming, no denoise).

### 3.2 Exact Metric Definitions (MIREX Standard)
- **Pitch Matching Rule:** Exact MIDI semitone match (`|pred_pitch - ref_pitch| == 0`). Unmatched predictions at `±12` or `±24` semitones within onset tolerance are tracked explicitly as **Octave Errors**.
- **Onset Matching (`Onset P / R / F1`):** Optimal 1-to-1 bipartite matching (`scipy.optimize.linear_sum_assignment`) per pitch where `|pred_onset - ref_onset| <= 50 ms`.
- **Full Note Matching (`Note P / R / F1` — Onset + Pitch + Offset):** Optimal 1-to-1 bipartite matching where pitch is exact, `|pred_onset - ref_onset| <= 50 ms`, AND `|pred_offset - ref_offset| <= max(50 ms, 0.20 * ref_duration)`.
- **Offset / Duration Accuracy:**
  - `Offset Match Rate`: fraction of onset-matched notes whose offset also satisfies `max(50 ms, 0.20 * ref_duration)`.
  - `Mean Abs Onset Error (ms)`, `Mean Abs Offset Error (ms)`, and `Mean Duration IoU` across onset-matched pairs.
- **Frame-Level Metrics (`Frame P / R / F1`):** Evaluated on a dense `10 ms` binary piano-roll grid across 88 keys (`MIDI 21–108`).
- **Compute Metrics:** Cold ONNX session load latency (`ms`), total inference time (`ms`), Real-Time Factor (`RTF = inference_sec / audio_sec`), and process Peak Resident Set Size (`Peak RAM RSS MB` via `psutil`).

---

## 4. Empirical Benchmark Results (Executed Live)

**Verified Artifact:** `services/ai-transcription/.model_artifacts/basic_pitch/icassp_2022/nmp.onnx`  
- **Size:** `230,444` bytes (~225 KB)  
- **SHA-256:** `2c3c1d144bfa61ad236e92e169c13535c880469a12a047d4e73451f2c059a0ec`  
- **Cold ONNX Load Latency:** `30.22 ms`  
- **Hardware:** 12-logical-core AMD64 CPU, `15.21 GiB` host RAM, `onnxruntime 1.32.0` (`CPUExecutionProvider`, `intra_op_num_threads=4`, `inter_op_num_threads=1`). (Host has an `NVIDIA GeForce RTX 2050 4 GiB` GPU, intentionally left unused during Stage A to benchmark CPU-first production cost.)

### 4.1 Validation Split — Decoder Tuning Ablation (5 Pieces, 58 Reference Notes, 21.4 s)

Why tuning mattered: Stock Spotify Basic Pitch enables `melodia_trick=True` (designed for singing/bowed instruments with smooth un-onset pitch contours) and `frame_threshold=0.30`. On percussive piano audio, `melodia_trick=True` hallucinates spurious harmonic ghost notes from upper partials and sustains tail energy beyond damper release. Disabling `melodia_trick=False` and calibrating `onset_threshold=0.55`, `frame_threshold=0.50`, `minimum_note_length_ms=65.0`, `energy_tol=5` on the validation split yielded dramatic precision gains without sacrificing recall:

| Candidate (Validation Split) | Onset P / R / F1 | Note P / R / F1 | Frame P / R / F1 | Offset Match Rate | Mean Onset / Offset Err | Duration IoU | RTF | Peak RAM |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `basic-pitch-icassp2022-default` | 0.725 / 1.000 / **0.8406** | 0.525 / 0.724 / **0.6087** | 0.741 / 0.992 / **0.8454** | 0.6839 | 6.61 ms / 87.83 ms | 0.8496 | 0.0076 | 174.3 MB |
| `basic-pitch-piano-v1` (tuned) | **1.000 / 1.000 / 1.0000** | **0.931 / 0.931 / 0.9310** | **0.911 / 0.980 / 0.9435** | **0.9375** | **6.61 ms / 63.90 ms** | **0.8881** | **0.0071** | 177.0 MB |

### 4.2 Held-Out Test Split — Micro-Aggregate Comparison (13 Disjoint Pieces, 134 Reference Notes, 66.3 s)

| Candidate (Held-Out Test Split) | Pred / Ref | Onset P / R / F1 | Note P / R / F1 | Pitch Acc | Offset Match | Mean Onset / Offset Err | Dur IoU | Frame F1 | Oct Err | Empty FP | Total Inf (ms) | RTF | Peak RAM |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `dsp-harmonic-poly-v1` (DSP baseline) | 510 / 134 | 0.263 / 1.000 / 0.4161 | 0.233 / 0.888 / 0.3696 | 1.0000 | 0.9180 | 15.79 / 44.26 ms | 0.8934 | 0.5131 | 0 | 0 | 389.83 | 0.0059 | 178.4 MB |
| `basic-pitch-icassp2022-default` | 189 / 134 | 0.698 / 0.985 / 0.8173 | 0.476 / 0.672 / 0.5573 | 0.9851 | 0.6761 | 9.22 / 123.46 ms | 0.8327 | 0.8455 | 0 | 0 | 470.98 | 0.0071 | 189.5 MB |
| `basic-pitch-piano-v1` (unsegmented) | 141 / 134 | 0.936 / 0.985 / 0.9600 | 0.787 / 0.828 / 0.8073 | 0.9851 | 0.8238 | 9.22 / 124.06 ms | 0.8393 | 0.9219 | 0 | 0 | 468.05 | 0.0071 | 236.7 MB |
| **`basic-pitch-piano-v1` (segmented 5s/1s + Merger)** | **141 / 134** | **0.943 / 0.993 / 0.9673** | **0.794 / 0.836 / 0.8145** | **0.9925** | **0.8249** | **7.90 / 119.71 ms** | **0.8422** | **0.9233** | **0** | **0** | **511.12** | **0.0077** | **237.5 MB** |

### 4.3 Per-Category Held-Out Test Breakdown (`basic-pitch-piano-v1`, Segmented 5s/1s vs. Unsegmented)

| Test Item | Category | Timbre | Dur (s) | Ref / Pred | Onset F1 (Seg) | Note F1 (Seg) | Note F1 (Unseg) | Frame F1 (Seg) | Mean Onset Err | Mean Offset Err | Honest Error Analysis |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `test_single_note` | Single notes | acoustic_grand | 4.6 | 8 / 8 | 1.0000 | 0.7500 | 0.7500 | 0.9036 | 7.06 ms | 74.06 ms | 100% pitch/onset; 2 notes decay slightly past 20% offset tol |
| `test_chord` | 4-note chords | acoustic_grand | 4.8 | 16 / 17 | 0.9697 | 0.9697 | 0.9697 | 0.9655 | 8.90 ms | 57.43 ms | Strong polyphonic chord separation (1 harmonic FP) |
| `test_arpeggio` | Arpeggios | bright_upright | 4.8 | 16 / 16 | 1.0000 | 0.8750 | 0.8750 | 0.9465 | 7.84 ms | 61.75 ms | Exact count (16/16), 2 notes just outside offset tol |
| `test_polyphonic_passage` | 3-voice polyphony | acoustic_grand | 5.8 | 17 / 19 | 0.8889 | 0.7778 | 0.8000 | 0.9339 | 8.66 ms | 86.57 ms | Dense inner-voice masking causes 1 extra overlap split |
| `test_high_register` | High register (`C6–C8`) | acoustic_grand | 4.6 | 9 / 9 | **1.0000** | **0.3333** | 0.3333 | 0.9021 | 5.33 ms | **69.72 ms** | **Weakness:** 100% pitch/onset, but short 340 ms treble notes have 68 ms MIREX tolerance vs 69.72 ms damper tail |
| `test_low_register` | Low register (`A0–C3`) | acoustic_grand | 5.4 | 8 / 8 | 1.0000 | 0.8750 | 0.8750 | 0.9252 | 11.89 ms | 63.11 ms | Strong low-bass discrimination (0 octave errors vs DSP 101 FPs!) |
| `test_soft_dynamics` | Soft (`pp`, vel 34–46) | acoustic_grand | 3.2 | 6 / 6 | 1.0000 | 1.0000 | 1.0000 | 0.9591 | 6.17 ms | 63.83 ms | Perfect detection of soft piano notes |
| `test_strong_dynamics` | Strong (`ff`, vel 108–122) | bright_upright | 3.3 | 8 / 8 | **1.0000** | **0.6250** | 0.6250 | 0.7944 | 7.86 ms | **267.66 ms** | **Weakness:** Loud damper-release tail keeps Basic Pitch frame prob above 0.50 past true key release |
| `test_fast_passage` | Fast 16th-note runs | acoustic_grand | 3.2 | 17 / 17 | 1.0000 | 0.9412 | 0.9412 | 0.8485 | 6.26 ms | 33.64 ms | Clean rapid articulation (17/17 onsets, 33.6 ms offset err) |
| `test_slow_passage` | Slow sustained | electric_piano | 5.8 | 9 / 11 | 0.9000 | 0.7000 | 0.6667 | 0.9724 | 11.02 ms | 249.80 ms | Smooth electric-piano sustain tail triggers 2 late re-onsets |
| `test_long_sustained_segment_boundary` | Boundary sustain (13s) | acoustic_grand | 13.0 | 13 / 15 | **0.9286** | **0.7857** | 0.7143 | **0.9532** | **7.15 ms** | 364.13 ms | **Segmentation win:** `SegmentNoteMerger` stitched boundary-spanning sustained notes and beat unsegmented (+0.0714 Note F1!) |
| `test_noisy_recording` | 20 dB SNR noise | acoustic_grand | 4.8 | 7 / 7 | 1.0000 | 1.0000 | 1.0000 | 0.9748 | 6.70 ms | 44.80 ms | Resilient to 20 dB broadband room hiss |
| `test_empty_silence` | 3.0s pure silence | acoustic_grand | 3.0 | 0 / 0 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | — | — | `0` false positives; emits `EMPTY_TRANSCRIPTION` warning |

---

## 5. Performance Evaluation & Cloud Compute Cost Estimate (CPU-First)

### 5.1 Measured CPU Performance Profile (`basic-pitch-piano-v1`)
- **Cold Model Initialization (`nmp.onnx` SHA-256 verify + ONNX Session creation):** `30.22 ms` (cached lazily per worker process via `ModelRegistry`).
- **Inference Throughput (4 ONNX CPU threads, `CPUExecutionProvider`):**
  - `66.3 s` audio transcribed in `511.12 ms` → **RTF = `0.0077`** (~130x faster than real time).
  - Extrapolated pure-inference CPU time for a **3-minute (180 s) piano track:** `~1.39 s` (plus ~0.5–1.5 s for private S3 fetch, SHA-256 verification, and 30 s segmented merging → **~2–3.5 s end-to-end worker time**).
  - Extrapolated pure-inference CPU time for a **10-minute (600 s) piano piece:** `~4.62 s` (bounded memory because audio is processed in overlapping `30 s` / `2 s` overlap segments).
- **Peak Memory Footprint:** `~237.5 MB` process RSS (Python + FastAPI + NumPy + SciPy + ONNX Runtime + 30 s audio window), comfortably fitting inside a `1 GiB` container limit (`AI_MIN_AVAILABLE_RAM_MB=128` safety headroom guard enforced before every load and inference).
- **GPU Decision:** **Not required for v1 (`basic-pitch-piano-v1`).** Because CPU RTF is already `0.0077`, provisioning GPU nodes (e.g., AWS `g5.xlarge` at ~\$1.00/hr) for a 225 KB CNN would add ~10x fixed idle cost with negligible end-to-end latency benefit (S3 I/O and queuing dominate). GPU deployment becomes justified only when MIS introduces a heavier Transformer/CRNN piano model (e.g., clean-retrained Transkun or High-Res Piano v2 with velocity + sustain pedal heads).

### 5.2 Estimated Cloud Compute Cost per Audio Minute (CPU Worker Reference)
Assuming an on-demand 4 vCPU / 8 GiB RAM container host (e.g., AWS `c7g.xlarge` or ECS Fargate 4 vCPU / 8 GB ≈ **\$0.16–\$0.20 / hour** = **\$0.000044–\$0.000056 / second**):
- **Pure inference time per 1 minute (60 s) of piano audio:** `~0.46 s` CPU (segmented).
- **End-to-end occupied worker slot (including S3 fetch, SHA-256 verify, decode, serialization):** `~1.2 s` per 1 audio minute.
- **Estimated Marginal Compute Cost (at 50% sustained worker utilization):** `~$0.00013` per audio minute (**< \$0.001 per 5-minute song**, excluding S3 storage/transfer and future credit margin).
- **Throughput per single 4-vCPU worker replica (`AI_MAX_CONCURRENT_JOBS=2`):** `~50–100 audio minutes / minute` (~3,000+ songs/hour/replica).

---

## 6. Security Review (Phase 05.3 Model & Inference Controls)

| Threat / Attack Surface | Control Implemented | Verification |
| :--- | :--- | :--- |
| **Pickle / Deserialization RCE (`.pth`, `.pt`, `.pkl`, `.joblib`)** | `BasicPitchPianoProvider._load_weights()` strictly permits **only `.onnx`** artifacts and explicitly rejects `.pkl`/`.pickle`/`.pt`/`.pth`/`.bin`/`.ckpt`/`.joblib` (`MODEL_INIT_FAILED`, `retryable=False`). | Unit test verifying `.pth`/`.pkl` artifact rejection. |
| **Tampered / Untrusted Model Weights** | `resolve_safe_artifact_path()` confines paths inside `AI_MODEL_ARTIFACTS_DIR` (blocks symlinks, `..`, URLs); `verify_artifact_sha256()` computes streaming SHA-256 and checks with `hmac.compare_digest` before `ort.InferenceSession` creation. | Unit test verifying tampered ONNX file fails with `ARTIFACT_CHECKSUM_MISMATCH`. |
| **Dynamic Model URL Download at Runtime** | Zero runtime HTTP/S3 model downloads in worker code. Artifact location is purely relative path inside operator-provisioned read-only volume (`AI_MODEL_ARTIFACTS_DIR`). | Code audit + `resolve_safe_artifact_path` blocks `http://`, `https://`, `s3://`, `file://`. |
| **Cross-Workspace Audio Access** | `BasicPitchPianoProvider` derives `workspace_id` from NestJS-verified `storage_key` (`workspaces/{ws}/...`), enforces `processed_storage_key.startswith(f"workspaces/{ws}/derived/")`, and delegates to `S3SigV4StorageClient.download_audio_verified()` which rejects path traversal and cross-workspace prefixes. NestJS enforces PostgreSQL `FORCE ROW LEVEL SECURITY` on both `transcription_jobs` and `audio_preprocessing_jobs`. | Unit + live multi-workspace integration tests (`Workspace A` vs `Workspace B`). |
| **Corrupted Audio / Hash Spoofing** | Every S3 download is streaming-verified against PostgreSQL-committed `processed_sha256` (or `expected_sha256`). Corrupted bytes or invalid WAV/RIFF payloads fail deterministically with `INVALID_AUDIO_INPUT` (`retryable=False`). | Unit + live integration test with corrupted preprocessing artifact. |
| **Resource Exhaustion / OOM DoS** | Bounded ONNX threads (`AI_ONNX_INTRA_OP_THREADS=4`, `inter=1`), bounded audio duration (`1800s`), bounded per-job segment memory (`30s` segments), `psutil.virtual_memory().available` pre-flight check raising retryable `503 INSUFFICIENT_RESOURCES`, and `0o700` per-job temp directory unconditionally wiped in `finally:`. | Unit + live integration test triggering `min_required_ram_mb` guard. |
| **Secret / Audio Leakage in Logs** | `RedactedSecurityLogger` / `redact_sensitive_fields` strips credentials, signatures, presigned URLs, and raw audio buffers; only safe metadata (`job_id`, `model_id`, `note_count`, `rtf`, `peak_ram_mb`) is logged. | Existing redaction suite + Phase 05.3 audit. |

---

## 7. Known Limitations (Honest Disclosure)

1. **No Hammer Velocity Estimation (`velocity: null`):** Spotify Basic Pitch ONNX does not include a velocity regression head. Per Section 7 rules, `velocity` is **explicitly `null`** — never fabricated from frame probability or RMS loudness.
2. **No Sustain Pedal (`CC64`) Detection (`pedal_events: []`):** Heavily pedaled acoustic recordings can merge sustained chord releases into longer note offsets.
3. **No Left/Right Hand Separation (`hand: null`, `staff: null`):** Hand assignment belongs to downstream Music IR / engraving post-processing (or a future piano-specific multi-head model), not Phase 05.3.
4. **Offset Tail Sensitivity on Fortissimo & High Treble Decay:** On held-out test data, `test_strong_dynamics` (`mean_abs_offset_err_ms = 267.7 ms`) and `test_high_register` (`69.7 ms` vs `68 ms` MIREX tolerance) show that frame-threshold offset tracking is less accurate than dedicated offset-regression neural heads.
5. **Synthetic vs. Real Acoustic Grand Piano Gap:** Phase 05.3's benchmark is 100% commercially clean synthetic physical-acoustic piano audio. Real concert-hall acoustic recordings (room reverb, sympathetic string resonance, pedal noise, tuning drift from A=440 Hz) are expected to reduce Note F1 by ~5–15 percentage points relative to clean studio synthesis. **Before declaring full commercial Production-Ready (GA)**, MIS must curate a commercially licensed real acoustic grand piano evaluation set (e.g., licensed Disklavier/studio stems) and evaluate a v2 piano-specific model (such as clean-retrained High-Res Piano or Transkun exported to ONNX/safetensors) with calibrated velocity and sustain pedal heads.
