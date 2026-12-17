import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';

export const INTERNAL_AI_CONTRACT_VERSION = '1.0' as const;
export const CANONICAL_RESULT_SCHEMA_VERSION = '1.0.0' as const;

export const InstrumentTypeSchema = z.enum([
  'piano',
  'guitar',
  'vocals',
  'drums',
  'bass',
  'strings',
  'other',
]);
export type InstrumentType = z.infer<typeof InstrumentTypeSchema>;

export const AudioFormatSchema = z.enum(['wav', 'mp3', 'flac', 'm4a', 'aac', 'ogg']);
export type AudioFormat = z.infer<typeof AudioFormatSchema>;

export const PianoCapabilitiesSchema = z.object({
  note_detection: z.boolean(),
  note_timing: z.boolean(),
  note_duration: z.boolean(),
  velocity_estimation: z.boolean(),
  sustain_pedal_detection: z.boolean(),
  hand_separation: z.boolean(),
});

export const ProviderCapabilitiesSchema = z.object({
  supported_instruments: z.array(InstrumentTypeSchema).min(1),
  monophonic: z.boolean(),
  polyphonic: z.boolean(),
  note_onset_detection: z.boolean(),
  note_offset_detection: z.boolean(),
  pitch_estimation: z.boolean(),
  velocity_estimation: z.boolean(),
  sustain_pedal_support: z.boolean(),
  multi_channel_audio: z.boolean(),
  min_sample_rate_hz: z.number().int().min(8000).max(384000),
  max_sample_rate_hz: z.number().int().min(8000).max(384000),
  max_duration_sec: z.number().positive(),
  max_file_size_bytes: z.number().int().positive(),
  supported_input_formats: z.array(AudioFormatSchema).min(1),
  gpu_required: z.boolean(),
  gpu_supported: z.boolean(),
  cpu_supported: z.boolean(),
  piano: PianoCapabilitiesSchema.nullable(),
});

export const ModelMetadataSchema = z.object({
  provider_id: z.string().min(1),
  model_id: z.string().min(1),
  model_version: z.string().min(1),
  display_name: z.string().min(1),
  instrument_support: z.array(InstrumentTypeSchema).min(1),
  capabilities: ProviderCapabilitiesSchema,
  runtime_requirements: z.object({
    cpu_cores: z.number().positive(),
    memory_mb: z.number().int().min(64),
    gpu_required: z.boolean(),
    gpu_memory_mb: z.number().int().nullable(),
    python_version: z.string().min(1),
  }),
  artifact_location: z.string().nullable(),
  model_config_params: z.record(z.string(), z.unknown()),
  artifact_sha256: z.string().nullable(),
  framework: z.string().min(1),
  framework_version: z.string().min(1),
  precision_mode: z.enum(['fp32', 'fp16', 'bf16', 'int8', 'deterministic']),
  status: z.enum(['AVAILABLE', 'DISABLED', 'DEPRECATED', 'FAILED']),
  is_default: z.boolean(),
  is_test_provider: z.boolean(),
});
export type AiModelMetadata = z.infer<typeof ModelMetadataSchema>;

export const ModelHealthStatusSchema = z.object({
  provider_id: z.string(),
  model_id: z.string(),
  model_version: z.string(),
  healthy: z.boolean(),
  initialized: z.boolean(),
  status: z.enum(['AVAILABLE', 'DISABLED', 'DEPRECATED', 'FAILED']),
  checked_at: z.string(),
  latency_ms: z.number().nonnegative(),
  details: z.string().nullable(),
});
export type AiModelHealthStatus = z.infer<typeof ModelHealthStatusSchema>;

export const NoteEventSchema = z
  .object({
    note_id: z.string().min(1).max(128).nullable().optional(),
    onset_ms: z.number().finite().nonnegative(),
    offset_ms: z.number().finite().positive(),
    onset_seconds: z.number().finite().nonnegative().nullable().optional(),
    offset_seconds: z.number().finite().positive().nullable().optional(),
    duration_seconds: z.number().finite().positive().nullable().optional(),
    midi_pitch: z.number().int().min(0).max(127),
    velocity: z.number().int().min(1).max(127).nullable(),
    confidence: z.number().finite().min(0).max(1).nullable(),
    hand: z.enum(['left', 'right']).nullable(),
    staff: z.number().int().min(1).max(2).nullable(),
    source_segment_id: z.string().min(1).max(64).nullable().optional(),
  })
  .refine((n) => n.offset_ms > n.onset_ms, {
    message: 'offset_ms must be strictly greater than onset_ms',
  });

export const PedalEventSchema = z
  .object({
    pedal_type: z.enum(['sustain', 'soft', 'sostenuto']),
    onset_ms: z.number().finite().nonnegative(),
    offset_ms: z.number().finite().positive(),
    value: z.number().int().min(0).max(127),
  })
  .refine((p) => p.offset_ms > p.onset_ms, {
    message: 'Pedal offset_ms must be strictly greater than onset_ms',
  });

export const TranscriptionTrackSchema = z.object({
  track_index: z.number().int().min(0).max(127),
  name: z.string().min(1).max(120),
  instrument: InstrumentTypeSchema,
  notes: z.array(NoteEventSchema),
  pedal_events: z.array(PedalEventSchema),
});

export const CanonicalTranscriptionResultSchema = z
  .object({
    result_schema_version: z.literal(CANONICAL_RESULT_SCHEMA_VERSION),
    time_unit: z.literal('milliseconds'),
    job_id: z.string().min(1),
    correlation_id: z.string().min(1),
    provider_id: z.string().min(1),
    model_id: z.string().min(1),
    model_version: z.string().min(1),
    audio_duration_ms: z.number().finite().positive(),
    sample_rate_hz: z.number().int().min(8000).max(384000),
    channels: z.number().int().min(1).max(16),
    instrument: InstrumentTypeSchema,
    tracks: z.array(TranscriptionTrackSchema).min(1),
    processing_metadata: z.object({
      inference_duration_ms: z.number().finite().nonnegative(),
      queue_wait_ms: z.number().finite().nonnegative(),
      device: z.enum(['cpu', 'cuda', 'mps', 'mock']),
      audio_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
      is_mock_output: z.boolean(),
      preprocessing_profile_id: z.string().max(64).nullable().optional(),
      preprocessing_profile_version: z.string().max(32).nullable().optional(),
      source_audio_sha256: z
        .string()
        .regex(/^[a-fA-F0-9]{64}$/)
        .nullable()
        .optional(),
      processed_audio_sha256: z
        .string()
        .regex(/^[a-fA-F0-9]{64}$/)
        .nullable()
        .optional(),
      inference_parameters: z.record(z.string(), z.unknown()).optional(),
      peak_ram_mb: z.number().finite().nonnegative().nullable().optional(),
      real_time_factor: z.number().finite().nonnegative().nullable().optional(),
      segment_count: z.number().int().min(0).optional(),
      created_at: z.string().nullable().optional(),
    }),
    warnings: z.array(z.string()),
  })
  .refine(
    (res) =>
      res.tracks.every((t) =>
        t.notes.every(
          (n) =>
            n.onset_ms <= res.audio_duration_ms + 50 &&
            n.offset_ms <= res.audio_duration_ms + 250,
        ),
      ),
    { message: 'Note timestamps cannot exceed audio_duration_ms beyond allowed tolerance' },
  );
export type CanonicalTranscriptionResult = z.infer<typeof CanonicalTranscriptionResultSchema>;

export const TranscriptionErrorSchema = z.object({
  error_code: z.string().min(1),
  message: z.string().min(1),
  retryable: z.boolean(),
  provider_id: z.string().nullable().optional(),
  model_id: z.string().nullable().optional(),
  model_version: z.string().nullable().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type AiTranscriptionErrorPayload = z.infer<typeof TranscriptionErrorSchema>;

export const InternalTranscriptionJobRequestSchema = z.object({
  contract_version: z.literal(INTERNAL_AI_CONTRACT_VERSION),
  job_id: z.string().min(1).max(128),
  correlation_id: z.string().min(1).max(128),
  request_id: z.string().min(1).max(128),
  provider_id: z.string().max(64).nullable().optional(),
  model_id: z.string().max(64).nullable().optional(),
  model_version: z.string().max(64).nullable().optional(),
  instrument: InstrumentTypeSchema,
  fencing_generation: z.number().int().min(1).optional(),
  audio_source: z.object({
    media_asset_id: z.string().min(1).max(128),
    storage_bucket: z.string().min(3).max(128),
    storage_key: z
      .string()
      .min(5)
      .max(512)
      .refine((k) => k.startsWith('workspaces/') && !k.includes('..') && !k.includes('://'), {
        message: 'storage_key must be a safe canonical workspaces/<id>/... key',
      }),
    expected_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
    byte_size: z.number().int().positive(),
    audio_format: AudioFormatSchema,
    duration_ms: z.number().finite().positive(),
    sample_rate_hz: z.number().int().min(8000).max(384000),
    channels: z.number().int().min(1).max(16),
    preprocessing_job_id: z.string().max(128).nullable().optional(),
    preprocessing_profile_id: z.string().max(64).nullable().optional(),
    preprocessing_profile_version: z.string().max(32).nullable().optional(),
    processed_storage_bucket: z.string().min(3).max(128).nullable().optional(),
    processed_storage_key: z
      .string()
      .min(5)
      .max(512)
      .refine((k) => k.startsWith('workspaces/') && !k.includes('..') && !k.includes('://'), {
        message: 'processed_storage_key must be a safe canonical workspaces/<id>/derived/... key',
      })
      .nullable()
      .optional(),
    processed_sha256: z
      .string()
      .regex(/^[a-fA-F0-9]{64}$/)
      .nullable()
      .optional(),
  }),
  timeout_sec: z.number().positive().max(1800).nullable().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});
export type InternalTranscriptionJobRequest = z.infer<typeof InternalTranscriptionJobRequestSchema>;

export const JobExecutionStatusSchema = z.enum([
  'ACCEPTED',
  'QUEUED',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'TIMED_OUT',
  'CANCELLED',
]);

export const JobAcceptedResponseSchema = z.object({
  contract_version: z.literal(INTERNAL_AI_CONTRACT_VERSION),
  job_id: z.string(),
  correlation_id: z.string(),
  status: JobExecutionStatusSchema,
  provider_id: z.string(),
  model_id: z.string(),
  model_version: z.string(),
  fencing_generation: z.number().int().min(1).optional(),
  idempotent_replay: z.boolean(),
  accepted_at: z.string(),
});
export type AiJobAcceptedResponse = z.infer<typeof JobAcceptedResponseSchema>;

export const JobStatusResponseSchema = z.object({
  contract_version: z.literal(INTERNAL_AI_CONTRACT_VERSION),
  job_id: z.string(),
  correlation_id: z.string(),
  status: JobExecutionStatusSchema,
  provider_id: z.string(),
  model_id: z.string(),
  model_version: z.string(),
  fencing_generation: z.number().int().min(1).optional(),
  lease_owner: z.string().nullable().optional(),
  lease_expires_at: z.string().nullable().optional(),
  heartbeat_at: z.string().nullable().optional(),
  accepted_at: z.string(),
  started_at: z.string().nullable(),
  completed_at: z.string().nullable(),
  result: CanonicalTranscriptionResultSchema.nullable(),
  error: TranscriptionErrorSchema.nullable(),
});
export type AiJobStatusResponse = z.infer<typeof JobStatusResponseSchema>;

// =============================================================================
// AUDIO PREPROCESSING CONTRACT SCHEMAS (Phase 05.2 — Decoupled from Models)
// =============================================================================

export const PreprocessingProfileSchema = z.object({
  profile_id: z.string().min(1),
  profile_version: z.string().min(1),
  display_name: z.string().min(1),
  description: z.string().min(1),
  target_format: z.literal('wav'),
  target_codec: z.literal('pcm_s16le'),
  target_bit_depth: z.literal(16),
  target_sample_rate_hz: z.number().int().min(8000).max(192000),
  target_channels: z.number().int().min(1).max(2),
  trim_silence: z.literal(false),
  apply_denoise: z.literal(false),
  max_segment_duration_sec: z.number().positive(),
  segment_overlap_sec: z.number().nonnegative(),
  max_file_size_bytes: z.number().int().positive(),
  max_duration_sec: z.number().positive(),
  min_sample_rate_hz: z.number().int().min(8000),
  max_sample_rate_hz: z.number().int().min(8000),
  min_channels: z.number().int().min(1),
  max_channels: z.number().int().min(1),
  allowed_extensions: z.array(z.string()),
  allowed_formats: z.array(z.string()),
  is_default: z.boolean(),
});
export type AiPreprocessingProfile = z.infer<typeof PreprocessingProfileSchema>;

export const AudioValidationReportSchema = z.object({
  valid: z.boolean(),
  original_filename: z.string().nullable().optional(),
  file_extension: z.string().nullable().optional(),
  declared_mime_type: z.string().nullable().optional(),
  detected_magic_signature: z.string().nullable().optional(),
  detected_mime_type: z.string().nullable().optional(),
  container_format: z.string().nullable().optional(),
  codec_name: z.string().nullable().optional(),
  file_size_bytes: z.number().int().nonnegative(),
  duration_ms: z.number().int().nonnegative().nullable().optional(),
  sample_rate_hz: z.number().int().nonnegative().nullable().optional(),
  channels: z.number().int().nonnegative().nullable().optional(),
  bit_rate_bps: z.number().int().nonnegative().nullable().optional(),
  bit_depth: z.number().int().nonnegative().nullable().optional(),
  audio_stream_count: z.number().int().nonnegative(),
  original_sha256_verified: z.boolean(),
  checks_passed: z.array(z.string()),
  rejection_code: z.string().nullable().optional(),
  rejection_reason: z.string().nullable().optional(),
});
export type AudioValidationReport = z.infer<typeof AudioValidationReportSchema>;

export const SignalAnalysisMetricsSchema = z.object({
  peak_dbfs: z.number().finite().nullable(),
  rms_dbfs: z.number().finite().nullable(),
  clipping_detected: z.boolean(),
  clipped_sample_count: z.number().int().nonnegative(),
  clipped_sample_ratio: z.number().finite().min(0).max(1),
  silence_ratio: z.number().finite().min(0).max(1),
  leading_silence_ms: z.number().int().nonnegative(),
  trailing_silence_ms: z.number().int().nonnegative(),
  is_mostly_silent: z.boolean(),
});

export const AudioSegmentArtifactSchema = z.object({
  segment_index: z.number().int().nonnegative(),
  start_ms: z.number().int().nonnegative(),
  end_ms: z.number().int().positive(),
  duration_ms: z.number().int().positive(),
  storage_bucket: z.string().min(3),
  storage_key: z.string().min(5),
  sha256_hex: z.string().regex(/^[a-fA-F0-9]{64}$/),
  byte_size: z.number().int().positive(),
  peak_dbfs: z.number().finite().nullable().optional(),
  rms_dbfs: z.number().finite().nullable().optional(),
  clipping_detected: z.boolean(),
  is_mostly_silent: z.boolean(),
});
export type AudioSegmentArtifact = z.infer<typeof AudioSegmentArtifactSchema>;

export const PreprocessingErrorSchema = z.object({
  error_code: z.string().min(1),
  message: z.string().min(1),
  retryable: z.boolean(),
  validation_report: AudioValidationReportSchema.nullable().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export const InternalPreprocessingJobRequestSchema = z.object({
  contract_version: z.literal(INTERNAL_AI_CONTRACT_VERSION),
  job_id: z.string().min(1).max(128),
  workspace_id: z.string().min(1).max(128),
  media_asset_id: z.string().min(1).max(128),
  correlation_id: z.string().min(1).max(128),
  request_id: z.string().min(1).max(128),
  fencing_generation: z.number().int().min(1).optional(),
  profile_id: z.string().min(1).max(64),
  profile_version: z.string().max(32).nullable().optional(),
  storage_bucket: z.string().min(3).max(128),
  source_storage_key: z
    .string()
    .min(5)
    .max(512)
    .refine((k) => k.startsWith('workspaces/') && !k.includes('..') && !k.includes('://'), {
      message: 'source_storage_key must be a safe canonical workspaces/<id>/original/... key',
    }),
  output_storage_prefix: z
    .string()
    .min(5)
    .max(512)
    .refine((k) => k.startsWith('workspaces/') && !k.includes('..') && !k.includes('://'), {
      message: 'output_storage_prefix must be a safe canonical workspaces/<id>/derived/... prefix',
    }),
  expected_original_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
  original_filename: z.string().max(255).nullable().optional(),
  declared_mime_type: z.string().max(128).nullable().optional(),
  max_file_size_bytes: z.number().int().positive().nullable().optional(),
  max_duration_sec: z.number().positive().nullable().optional(),
  max_segment_duration_sec: z.number().positive().nullable().optional(),
  timeout_sec: z.number().positive().max(1800).nullable().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});
export type InternalPreprocessingJobRequest = z.infer<typeof InternalPreprocessingJobRequestSchema>;

export const PreprocessingResultSchema = z.object({
  result_schema_version: z.literal('1.0.0'),
  job_id: z.string(),
  workspace_id: z.string(),
  media_asset_id: z.string(),
  correlation_id: z.string(),
  profile_id: z.string(),
  profile_version: z.string(),
  ffmpeg_version: z.string(),
  original_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
  processed_storage_bucket: z.string(),
  processed_storage_key: z.string(),
  processed_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
  processed_byte_size: z.number().int().positive(),
  duration_ms: z.number().int().positive(),
  sample_rate_hz: z.number().int().min(8000).max(192000),
  channels: z.number().int().min(1).max(2),
  codec_name: z.string(),
  bit_depth: z.number().int().min(8).max(64),
  signal_analysis: SignalAnalysisMetricsSchema,
  segments: z.array(AudioSegmentArtifactSchema),
  validation_report: AudioValidationReportSchema,
  processing_parameters: z.record(z.string(), z.unknown()),
  warnings: z.array(z.string()),
  started_at: z.string(),
  completed_at: z.string(),
  processing_duration_ms: z.number().nonnegative(),
});
export type AiPreprocessingResult = z.infer<typeof PreprocessingResultSchema>;

export const PreprocessingJobAcceptedResponseSchema = z.object({
  contract_version: z.literal(INTERNAL_AI_CONTRACT_VERSION),
  job_id: z.string(),
  correlation_id: z.string(),
  status: JobExecutionStatusSchema,
  profile_id: z.string(),
  profile_version: z.string(),
  fencing_generation: z.number().int().min(1).optional(),
  idempotent_replay: z.boolean(),
  accepted_at: z.string(),
});
export type AiPreprocessingJobAcceptedResponse = z.infer<
  typeof PreprocessingJobAcceptedResponseSchema
>;

export const PreprocessingJobStatusResponseSchema = z.object({
  contract_version: z.literal(INTERNAL_AI_CONTRACT_VERSION),
  job_id: z.string(),
  correlation_id: z.string(),
  status: JobExecutionStatusSchema,
  profile_id: z.string(),
  profile_version: z.string(),
  fencing_generation: z.number().int().min(1).optional(),
  lease_owner: z.string().nullable().optional(),
  lease_expires_at: z.string().nullable().optional(),
  heartbeat_at: z.string().nullable().optional(),
  accepted_at: z.string(),
  started_at: z.string().nullable(),
  completed_at: z.string().nullable(),
  result: PreprocessingResultSchema.nullable(),
  error: PreprocessingErrorSchema.nullable(),
});
export type AiPreprocessingJobStatusResponse = z.infer<
  typeof PreprocessingJobStatusResponseSchema
>;

/**
 * Computes the exact canonical HMAC-SHA256 signature expected by `services/ai-transcription`.
 * Canonical string: `{METHOD}\n{PATH}\n{TIMESTAMP}\n{NONCE}\n{SHA256_HEX(BODY)}`.
 */
export function computeInternalHmacSignature(params: {
  secret: string;
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  body: string | Buffer;
}): string {
  const bodyBuf = typeof params.body === 'string' ? Buffer.from(params.body, 'utf8') : params.body;
  const bodySha256 = createHash('sha256').update(bodyBuf).digest('hex');
  const canonical = `${params.method.toUpperCase()}\n${params.path}\n${params.timestamp}\n${params.nonce}\n${bodySha256}`;
  return createHmac('sha256', params.secret).update(canonical, 'utf8').digest('hex');
}
