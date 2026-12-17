# Canonical Transcription Result Schema v1.0.0 (Updated Phase 05.3)

## 1. Design Principles

Implemented symmetrically in Python Pydantic v2 ([result.py](file:///d:/music/services/ai-transcription/app/schemas/result.py)) and TypeScript Zod v4 ([ai-contract.schemas.ts](file:///d:/music/apps/api/src/modules/ai-integration/ai-contract.schemas.ts)):

1. **Provider Independence:** Downstream services (NestJS orchestration, future Music IR normalizer, Piano Roll, Verovio notation renderer) consume only `TranscriptionResult` v1.0.0 — never raw model tensors or provider-specific JSON.
2. **Canonical Time Unit + Additive Seconds Aliases:** All primary timestamps use **`milliseconds`** (`time_unit: "milliseconds"`, finite `float` values `onset_ms`, `offset_ms`, `audio_duration_ms`). Phase 05.3 adds backwards-compatible optional seconds projections (`onset_seconds`, `offset_seconds`, `duration_seconds`), deterministic `note_id`, and `source_segment_id` per note event.
3. **Explicit Nullability (Zero Fabrication):** `velocity` (`1..127 | null`), `confidence` (`0.0..1.0 | null`), `hand` (`"left" | "right" | null`), and `staff` (`1 | 2 | null`) MUST be set to `null` whenever a provider does not genuinely produce them (e.g., `basic-pitch-piano-v1` always sets `velocity: null`).
4. **Full End-to-End Provenance:** `processing_metadata` captures `preprocessing_profile_id`, `preprocessing_profile_version`, `source_audio_sha256`, `processed_audio_sha256`, `inference_parameters`, `peak_ram_mb`, `real_time_factor`, `segment_count`, and `created_at` alongside `is_mock_output: false`.
5. **Dual-Side Validation Gate:** Python validates every provider output before committing `SUCCEEDED` (corrupted outputs fail with `INVALID_RESULT`), and NestJS re-validates with Zod before committing to PostgreSQL.

---

## 2. Schema Structure (`result_schema_version: "1.0.0"` — Real Piano Provider Example)

```json
{
  "result_schema_version": "1.0.0",
  "time_unit": "milliseconds",
  "job_id": "uuid",
  "correlation_id": "string",
  "provider_id": "spotify_basic_pitch",
  "model_id": "basic-pitch-piano-v1",
  "model_version": "1.0.0",
  "audio_duration_ms": 4800.0,
  "sample_rate_hz": 22050,
  "channels": 1,
  "instrument": "piano",
  "tracks": [
    {
      "track_index": 0,
      "name": "Piano",
      "instrument": "piano",
      "notes": [
        {
          "note_id": "n_000001_p60_t200",
          "onset_ms": 200.4,
          "offset_ms": 940.1,
          "onset_seconds": 0.2004,
          "offset_seconds": 0.9401,
          "duration_seconds": 0.7397,
          "midi_pitch": 60,
          "velocity": null,
          "confidence": 0.8742,
          "hand": null,
          "staff": null,
          "source_segment_id": "seg_0000"
        }
      ],
      "pedal_events": []
    }
  ],
  "processing_metadata": {
    "inference_duration_ms": 34.2,
    "queue_wait_ms": 1.1,
    "device": "cpu",
    "audio_sha256": "<64-hex>",
    "is_mock_output": false,
    "preprocessing_profile_id": "piano_transcription_v1",
    "preprocessing_profile_version": "1.0.0",
    "source_audio_sha256": "<64-hex>",
    "processed_audio_sha256": "<64-hex>",
    "inference_parameters": {
      "onset_threshold": 0.55,
      "frame_threshold": 0.5,
      "minimum_note_length_ms": 65.0,
      "melodia_trick": false,
      "energy_tol": 5
    },
    "peak_ram_mb": 237.5,
    "real_time_factor": 0.0071,
    "segment_count": 1,
    "created_at": "2026-12-16T12:00:00+00:00"
  },
  "warnings": []
}
```

---

## 3. Enforced Validation Invariants

- Rejects `NaN`, `+Infinity`, and `-Infinity` on every numeric field.
- Rejects `midi_pitch < 0` or `midi_pitch > 127`.
- Rejects `onset_ms < 0`, `offset_ms <= onset_ms`, `onset_ms > audio_duration_ms + 50ms`, or `offset_ms > audio_duration_ms + 250ms`.
- Auto-computes consistent `onset_seconds`, `offset_seconds`, `duration_seconds` when omitted and verifies exact agreement when supplied.
- Enforces deterministic ascending note ordering `(onset_ms, midi_pitch, offset_ms)` inside every track.
- Rejects `velocity` outside `1..127` (when non-null) and `confidence` outside `0.0..1.0` (when non-null).
- Emits explicit `EMPTY_TRANSCRIPTION` warning (with `notes: []`) on silent audio rather than fabricating notes.
- Rejects empty `tracks`, duplicate `track_index`, unknown `instrument`, or missing required fields.
