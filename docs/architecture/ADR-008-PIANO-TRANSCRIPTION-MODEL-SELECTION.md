# ADR-008: Phase 05.3 Piano Transcription Model Selection & Additive Output Contract Enrichment

- **Status:** Accepted (Initial v1 Baseline — Beta / Pre-Production; Full Commercial GA Pending Real Acoustic Piano Evaluation)
- **Date:** December 2026
- **Deciders:** Principal AI/ML Systems Architect, Backend Platform Team
- **Related Documents:**
  - [PIANO_TRANSCRIPTION_RESEARCH_AND_BENCHMARK.md](file:///d:/music/docs/PIANO_TRANSCRIPTION_RESEARCH_AND_BENCHMARK.md)
  - [AI_MODEL_REGISTRY.md](file:///d:/music/docs/AI_MODEL_REGISTRY.md)
  - [AI_TRANSCRIPTION_RESULT_SCHEMA.md](file:///d:/music/docs/AI_TRANSCRIPTION_RESULT_SCHEMA.md)
  - [AUDIO_PREPROCESSING_SPEC.md](file:///d:/music/docs/AUDIO_PREPROCESSING_SPEC.md)

---

## 1. Context

Phase 05.3 requires integrating the first real, commercially deployable polyphonic piano transcription engine into `services/ai-transcription` behind the existing `TranscriptionProvider` / `ExternalPianoModelAdapter` abstraction without introducing model-specific logic into NestJS, weakening RLS, or violating commercial licensing constraints.

Our Stage A research and license review established hard constraints:
1. **Commercial License Hygiene:** Pretrained checkpoints trained on `MAESTRO v1–v3` (`CC BY-NC-SA 4.0`) or `MAPS` (Academic-only) carry non-commercial licensing constraints; Sony hFT-Transformer weights are explicitly `CC BY-NC-SA 4.0` (disqualified).
2. **Zero-Pickle Supply Chain Security:** PyTorch `.pt`/`.pth`/`.pkl` checkpoints allow arbitrary code execution on deserialization; commercial inference workers must load only safe graph formats (`.onnx` or verified `.safetensors`) with cryptographic SHA-256 verification.
3. **CPU-First Unit Economics:** Early SaaS scale requires predictable CPU worker cost without mandatory GPU idle spend unless model quality demands GPU.

---

## 2. Decision

### 2.1 Model Selection Tiering

We explicitly separate candidates into four lifecycle tiers:

1. **Research Candidates:** Spotify Basic Pitch, ByteDance High-Resolution Piano Transcription, Transkun v2, Sony hFT-Transformer, Magenta Onsets & Frames / MT3.
2. **Benchmark Candidates (Stage A Evaluated):** `dsp-harmonic-poly-v1` (non-neural baseline), `basic-pitch-icassp2022-default` (Apache-2.0 ONNX stock decoder), and `basic-pitch-piano-v1` (Apache-2.0 ONNX with validation-tuned piano decoder + overlapping `SegmentNoteMerger`).
3. **Selected Initial Engine (v1 Baseline — Beta / Pre-Production):**
   - **Provider ID:** `spotify_basic_pitch`
   - **Model ID:** `basic-pitch-piano-v1`
   - **Model Version:** `1.0.0`
   - **Artifact:** Official Apache-2.0 Spotify Basic Pitch ONNX (`nmp.onnx`, `230,444` bytes, SHA-256 `2c3c1d144bfa61ad236e92e169c13535c880469a12a047d4e73451f2c059a0ec`), executed via `onnxruntime` (`CPUExecutionProvider`) with zero TensorFlow/PyTorch/pickle dependencies.
   - **Decoding Profile (Validation-Tuned):** `onset_threshold=0.55`, `frame_threshold=0.50`, `minimum_note_length_ms=65.0`, `melodia_trick=False`, `energy_tol=5`, `silence_rms_floor=0.001`.
   - **Segmentation & Merging:** Overlapping `30.0 s` windows with `2.0 s` overlap (configurable for tests/long files) merged deterministically by `merge_segmented_notes()` (global timeline mapping, boundary-spanning sustain stitching, overlap-zone deduplication, interior-segment onset preference, `source_segment_id` provenance).
   - **Empirical Evidence (Held-Out Test Split, 13 disjoint pieces, 134 notes, 66.3 s):**
     - Onset P / R / F1 = **`0.943 / 0.993 / 0.9673`** (vs stock Basic Pitch `0.8173` and DSP `0.4161`)
     - Note P / R / F1 = **`0.794 / 0.836 / 0.8145`** (vs stock Basic Pitch `0.5573` and DSP `0.3696`)
     - Frame F1 = **`0.9233`**, Octave Errors = **`0`**, Empty Silence FPs = **`0`**, CPU RTF = **`0.0077`**, Peak RAM = **`237.5 MB`**.
4. **Production-Ready Commercial Piano Model (GA) — NOT YET DECLARED:**
   - Promotion from Beta Baseline to Commercial GA requires:
     1. Evaluation against a commercially licensed real acoustic grand piano dataset (multiple rooms, sustain pedaling, acoustic grand & upright mics) achieving target Note F1 and Offset accuracy.
     2. Future Phase v2 piano-specific model (e.g., clean-retrained High-Res CRNN or Conformer/Transkun architecture exported to `.onnx`/`.safetensors`) adding calibrated **velocity estimation** and **sustain pedal (`CC64`) detection**, registered alongside `basic-pitch-piano-v1` via `ModelRegistry` with zero changes to NestJS.

### 2.2 Backwards-Compatible Output Contract & Provenance Enrichment (No Migration Needed)

Rather than introducing a breaking schema version `2.0.0` or altering applied Prisma migrations `0001–0010`:
- `CanonicalTranscriptionResult` remains `result_schema_version: "1.0.0"` (`time_unit: "milliseconds"`) with **additive, optional fields** populated by `BasicPitchPianoProvider` and validated symmetrically in Python (`result.py`) and NestJS (`ai-contract.schemas.ts`):
  - Per note: `note_id` (deterministic per-job ID), `onset_seconds`, `offset_seconds`, `duration_seconds`, `source_segment_id`, and honest `velocity: null` / `confidence: float | null`.
  - Processing provenance: `preprocessing_profile_id`, `preprocessing_profile_version`, `source_audio_sha256`, `processed_audio_sha256`, `inference_parameters`, `peak_ram_mb`, `real_time_factor`, `segment_count`, `created_at`.
  - Enforced invariants: deterministic ordering `(onset_ms, midi_pitch, offset_ms)`, `onset_ms < offset_ms`, `offset_ms <= audio_duration_ms + 250ms`, MIDI pitch `0..127`.
- NestJS `POST /api/v1/workspaces/:workspaceId/transcriptions/jobs` accepts optional `preprocessingJobId` (using the `transcription_jobs.preprocessing_job_id` column and composite tenant FK already established in Migration `0010`), verifies workspace/asset ownership and `COMPLETED` status under PostgreSQL RLS, and passes the verified `derived/` artifact reference in `audio_source` — keeping **zero model-specific logic in NestJS**.

---

## 3. Consequences & Trade-Offs

- **Positive:**
  - 100% Apache-2.0 legal clearance for commercial SaaS deployment.
  - Ultra-lightweight CPU footprint (`225 KB` model, `~237 MB` RSS, `0.0077` RTF, < \$0.001 compute cost per 5-minute song).
  - Zero pickle deserialization surface; zero TensorFlow/PyTorch dependency bloat; works seamlessly on Python 3.11–3.12 via `onnxruntime`.
  - Clean A/B upgrade path: when a commercial v2 piano model with velocity & sustain pedal is trained/licensed, it registers into `ModelRegistry` without modifying NestJS business logic or database schemas.
- **Negative / Accepted Limitations:**
  - `velocity` and `pedal_events` remain `null` / `[]` in v1 (honestly communicated in `ProviderCapabilities`).
  - Frame-threshold offset accuracy trails specialized offset-regression models on fortissimo decay tails and ultra-short high-register treble notes.
  - Real acoustic concert piano benchmarks remain an explicit pre-GA gate.
