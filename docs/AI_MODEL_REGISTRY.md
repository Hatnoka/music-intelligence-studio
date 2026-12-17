# AI Model Registry & Artifact Provenance (Phase 05.1)

## 1. Registry Architecture

Implemented in [registry.py](file:///d:/music/services/ai-transcription/app/providers/registry.py) and modeled via `ModelMetadata` in [contracts.py](file:///d:/music/services/ai-transcription/app/schemas/contracts.py).

Each registered model is uniquely identified by the tuple `(provider_id, model_id, model_version)`:
- **Identity:** `provider_id`, `model_id`, `model_version`, `display_name`, `is_test_provider`.
- **Capabilities & Support:** `instrument_support`, `capabilities` (`ProviderCapabilities` + `PianoCapabilities`).
- **Runtime & Artifact Provenance:** `runtime_requirements` (`cpu_cores`, `memory_mb`, `gpu_required`, `gpu_memory_mb`, `python_version`), `artifact_location`, `artifact_sha256`, `model_config_params`, `framework`, `framework_version`, `precision_mode`.
- **Lifecycle Status:** `AVAILABLE`, `DISABLED`, `DEPRECATED`, `FAILED`, plus `is_default` selection flag.

---

## 2. Registration, Selection & Lazy Initialization Rules

1. **Explicit Registration Only:** Duplicate `(provider_id, model_id, model_version)` registrations raise `DuplicateProviderRegistrationError`.
2. **No Startup Weight Downloads:** Registering a model does NOT download or load weights into memory. `ensure_initialized(...)` lazily initializes each provider under a per-entry `asyncio.Lock` on first inference (or explicit warmup) and records `model_load_ms`.
3. **Strict Eligibility Checks:**
   - Unknown model/version → `MODEL_NOT_FOUND` (`404`, `retryable=False`).
   - Known `model_id` with mismatched `model_version` → `MODEL_VERSION_MISMATCH` (`409`, `retryable=False`).
   - `DISABLED` model → `MODEL_DISABLED` (`409`, `retryable=False`).
   - `FAILED` model → `PROVIDER_UNAVAILABLE` (`503`, `retryable=True`).
   - Insufficient host RAM headroom during load/inference → `INSUFFICIENT_RESOURCES` (`503`, `retryable=True`).
   - Unsupported instrument → `UNSUPPORTED_INSTRUMENT` (`422`, `retryable=False`).
4. **Default Selection Policy:** When NestJS omits `model_id`, the registry filters to `status == AVAILABLE` models supporting the requested `instrument` and prefers `is_default == True`.

---

## 3. Safe Model Artifact Loading (`artifact_loader.py` & Anti-Pickle Policy)

Implemented in [artifact_loader.py](file:///d:/music/services/ai-transcription/app/providers/artifact_loader.py) and [basic_pitch_piano.py](file:///d:/music/services/ai-transcription/app/providers/basic_pitch_piano.py):
- Large model weights are **never** stored in Git (`.model_artifacts/`, `*.onnx`, `*.pth`, `*.pt`, `*.safetensors` are gitignored); locations come exclusively from `AI_MODEL_ARTIFACTS_DIR` + relative `artifact_location`.
- `resolve_safe_artifact_path` resolves symlinks and enforces `candidate.relative_to(root_resolved)` — blocking path traversal (`..`), absolute paths, and URL schemes (`http://`, `https://`, `s3://`, `file://`).
- `verify_artifact_sha256` computes a streaming 1 MiB chunk SHA-256 and compares with `hmac.compare_digest` before allowing `_load_weights()` to run. Any mismatch raises `ARTIFACT_CHECKSUM_MISMATCH` (`retryable=False`).
- **Anti-Pickle Enforcement (Phase 05.3):** `BasicPitchPianoProvider` strictly accepts `.onnx` artifacts and refuses pickle/PyTorch serialized formats (`.pkl`, `.pickle`, `.pt`, `.pth`, `.bin`, `.ckpt`, `.joblib`) with `MODEL_INIT_FAILED` (`retryable=False`).

---

## 4. Registered Providers (Phase 05.3)

| Provider ID | Model ID | Version | Default Policy | Artifact & License | Capabilities (Honest) |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `spotify_basic_pitch` | `basic-pitch-piano-v1` | `1.0.0` | Default when `AI_ENABLE_BASIC_PITCH_PROVIDER=true` | `basic_pitch/icassp_2022/nmp.onnx` (`230,444` B, SHA-256 `2c3c1d14...059a0ec`, **Apache-2.0**) | Polyphonic piano (`A0–C8`), onset/offset/pitch/confidence; **`velocity_estimation=false`**, **`sustain_pedal_support=false`**, **`hand_separation=false`**, CPU-first (`onnxruntime`) |
| `mock_deterministic` | `mock-piano-v1` | `1.0.0` | Default when `AI_ENABLE_BASIC_PITCH_PROVIDER=false` (non-prod tests) | None (`is_test_provider=true`) | Deterministic test fixture provider only (`is_mock_output=true`); never presented as real AI |
