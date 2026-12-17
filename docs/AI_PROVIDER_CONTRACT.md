# AI Provider Contract & Piano-First Capabilities (Phase 05.1)

## 1. Stable `TranscriptionProvider` Interface

Defined in [base.py](file:///d:/music/services/ai-transcription/app/providers/base.py). Every transcription model (mock or real) implements the exact same asynchronous interface:

```python
class TranscriptionProvider(ABC):
    async def initialize(self) -> None: ...
    async def health_check(self) -> ModelHealthStatus: ...
    def get_metadata(self) -> ModelMetadata: ...
    async def transcribe(self, request: TranscriptionRequest) -> TranscriptionResult: ...
    async def shutdown(self) -> None: ...
```

NestJS (`apps/api`) **never** imports or branches on model-specific logic. Providers are swappable purely through `ModelRegistry` registration and configuration.

---

## 2. Piano-First Machine-Readable Capabilities

Defined in [capabilities.py](file:///d:/music/services/ai-transcription/app/schemas/capabilities.py):

- **General Dimensions (`ProviderCapabilities`):**
  - `supported_instruments`: `piano`, `guitar`, `vocals`, `drums`, `bass`, `strings`, `other`
  - `monophonic`, `polyphonic`
  - `note_onset_detection`, `note_offset_detection`, `pitch_estimation`, `velocity_estimation`, `sustain_pedal_support`
  - `multi_channel_audio`, `min_sample_rate_hz`, `max_sample_rate_hz`, `max_duration_sec`, `max_file_size_bytes`, `supported_input_formats`
  - `gpu_required`, `gpu_supported`, `cpu_supported`
- **Explicit Piano Sub-Capabilities (`PianoCapabilities`):**
  - `note_detection`
  - `note_timing`
  - `note_duration`
  - `velocity_estimation`
  - `sustain_pedal_detection`
  - `hand_separation`

**Honesty Rule:** Cross-field Pydantic validators enforce consistency (e.g. `piano` is mandatory when `piano` is listed in `supported_instruments`, and `piano.sustain_pedal_detection=True` requires `sustain_pedal_support=True`). Providers MUST declare `False` for any capability not genuinely implemented and verified.

---

## 3. Test Provider vs. Future Real Piano Adapter Boundary

- **Initial Test Provider (`DeterministicMockPianoProvider`, [mock_piano.py](file:///d:/music/services/ai-transcription/app/providers/mock_piano.py)):**
  - Explicitly flagged `is_test_provider=True`, `is_mock_output=True`, and emits a mandatory warning (`TEST_PROVIDER_OUTPUT`).
  - Blocked from registration when `AI_APP_ENV` is `staging` or `production`.
  - Supports deterministic simulation of delay, timeout, provider unavailable, retryable/non-retryable inference failures, model init failure, invalid output, and omitted optional fields (`confidence=None`, `velocity=None`).
- **Real Model Adapter Boundary (`ExternalPianoModelAdapter`, [future_piano_adapter.py](file:///d:/music/services/ai-transcription/app/providers/future_piano_adapter.py)):**
  - Enforces safe local artifact resolution + SHA-256 checksum verification (`verify_artifact_sha256`) before delegating to `_load_weights`, `_run_inference`, and `_normalize_output`.
  - Zero hard dependency on Basic Pitch, PyTorch, or TensorFlow in Phase 05.1.
