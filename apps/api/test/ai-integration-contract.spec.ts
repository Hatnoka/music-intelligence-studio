import { TranscriptionJobStatus } from '@prisma/client';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadAiIntegrationConfig } from '../src/common/config/ai-integration.config.js';
import { loadQueueConfig } from '../src/common/config/queue.config.js';
import { RedactedSecurityLogger } from '../src/common/logging/redacted-logger.js';
import {
  CanonicalTranscriptionResultSchema,
  INTERNAL_AI_CONTRACT_VERSION,
  type InternalTranscriptionJobRequest,
} from '../src/modules/ai-integration/ai-contract.schemas.js';
import { AiIntegrationError } from '../src/modules/ai-integration/ai-transcription-client.port.js';
import { HttpAiTranscriptionClient } from '../src/modules/ai-integration/http-ai-transcription.client.js';
import { TranscriptionMetricsService } from '../src/modules/transcription/transcription-metrics.service.js';
import { TranscriptionService } from '../src/modules/transcription/transcription.service.js';

const SHARED_TEST_SECRET = 'cross-service-hmac-secret-at-least-32-chars';

function makeInternalJobRequest(
  jobId: string,
  overrides?: Partial<InternalTranscriptionJobRequest>,
): InternalTranscriptionJobRequest {
  return {
    contract_version: INTERNAL_AI_CONTRACT_VERSION,
    job_id: jobId,
    correlation_id: `corr-${jobId}`,
    request_id: `req-${jobId}`,
    instrument: 'piano',
    audio_source: {
      media_asset_id: 'asset-e2e-1',
      storage_bucket: 'mis-media-private-dev',
      storage_key: 'workspaces/ws-e2e/original/asset-e2e-1/object.bin',
      expected_sha256: 'e'.repeat(64),
      byte_size: 44144,
      audio_format: 'wav',
      duration_ms: 1000,
      sample_rate_hz: 44100,
      channels: 1,
    },
    timeout_sec: 5,
    options: {},
    ...overrides,
  };
}

async function waitForHealth(baseUrl: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health/live`);
      if (res.ok) return;
    } catch {
      // Wait for uvicorn startup
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Python AI service failed to become healthy at ${baseUrl} within ${timeoutMs}ms`);
}

describe('Phase 05.1 — NestJS <-> Python AI Service Contract, HMAC Auth, Timeout & Error Mapping', () => {
  const aiServiceDir = resolve(process.cwd(), '../../services/ai-transcription');
  const venvPython = join(aiServiceDir, '.venv', 'Scripts', 'python.exe');
  const pythonBin = existsSync(venvPython) ? venvPython : 'python';
  const pyPort = 18051;
  const pyBaseUrl = `http://127.0.0.1:${pyPort}`;

  let pyProc: ChildProcess | null = null;
  let slowServer: Server | null = null;
  let slowPort = 0;

  beforeAll(async () => {
    pyProc = spawn(
      pythonBin,
      ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(pyPort)],
      {
        cwd: aiServiceDir,
        env: {
          ...process.env,
          AI_APP_ENV: 'test',
          AI_INTERNAL_AUTH_SECRET: SHARED_TEST_SECRET,
          AI_ENABLE_MOCK_PROVIDER: 'true',
          AI_ALLOWED_CALLER_SERVICES: 'mis-api',
        },
        stdio: 'pipe',
      },
    );

    await waitForHealth(pyBaseUrl);

    // Deterministic slow HTTP stub server to verify HttpAiTranscriptionClient AbortController timeout
    slowServer = createServer((_req, res) => {
      setTimeout(() => {
        res.statusCode = 200;
        res.end('{}');
      }, 2000);
    });
    await new Promise<void>((resolveListen) => {
      slowServer!.listen(0, '127.0.0.1', () => {
        const addr = slowServer!.address();
        slowPort = typeof addr === 'object' && addr ? addr.port : 0;
        resolveListen();
      });
    });
  }, 20_000);

  afterAll(async () => {
    if (pyProc) {
      pyProc.kill();
      pyProc = null;
    }
    if (slowServer) {
      await new Promise<void>((r) => slowServer!.close(() => r()));
      slowServer = null;
    }
  });

  it('1. Live NestJS HttpAiTranscriptionClient <-> Python FastAPI: HMAC auth, model catalog, 202 async dispatch, canonical result validation & correlation propagation', async () => {
    const config = loadAiIntegrationConfig({
      NODE_ENV: 'test',
      AI_SERVICE_BASE_URL: pyBaseUrl,
      AI_INTERNAL_AUTH_SECRET: SHARED_TEST_SECRET,
      AI_CALLER_SERVICE_ID: 'mis-api',
    });
    const client = new HttpAiTranscriptionClient(config);

    // A. Model catalog & health check over signed internal HMAC request
    const models = await client.listModels({
      requestId: 'req-ts-1',
      correlationId: 'corr-ts-1',
    });
    expect(models.length).toBeGreaterThanOrEqual(1);
    expect(models[0]!.provider_id).toBe('mock_deterministic');
    expect(models[0]!.is_test_provider).toBe(true);
    expect(models[0]!.capabilities.piano?.note_detection).toBe(true);

    const health = await client.getModelsHealth({
      requestId: 'req-ts-2',
      correlationId: 'corr-ts-2',
    });
    expect(health[0]!.healthy).toBe(true);

    // B. Async job submission (202 Accepted) + duplicate idempotency replay
    const jobReq = makeInternalJobRequest('job-nest-py-1');
    const accepted = await client.submitJob(jobReq, {
      requestId: 'req-ts-3',
      correlationId: 'corr-job-nest-py-1',
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    });
    expect(accepted.job_id).toBe('job-nest-py-1');
    expect(accepted.idempotent_replay).toBe(false);

    const replay = await client.submitJob(jobReq, {
      requestId: 'req-ts-3-dup',
      correlationId: 'corr-job-nest-py-1',
    });
    expect(replay.idempotent_replay).toBe(true);

    // C. Poll until SUCCEEDED & verify canonical schema compatibility (Pydantic v2 -> Zod v4)
    let statusRes = await client.getJobStatus('job-nest-py-1', {
      requestId: 'req-ts-4',
      correlationId: 'corr-job-nest-py-1',
    });
    for (let i = 0; i < 30 && statusRes.status !== 'SUCCEEDED'; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      statusRes = await client.getJobStatus('job-nest-py-1', {
        requestId: 'req-ts-4',
        correlationId: 'corr-job-nest-py-1',
      });
    }

    expect(statusRes.status).toBe('SUCCEEDED');
    expect(statusRes.result).not.toBeNull();
    const validated = CanonicalTranscriptionResultSchema.parse(statusRes.result);
    expect(validated.result_schema_version).toBe('1.0.0');
    expect(validated.time_unit).toBe('milliseconds');
    expect(validated.correlation_id).toBe('corr-job-nest-py-1');
    expect(validated.tracks[0]!.notes.map((n) => n.midi_pitch)).toEqual([60, 64, 67, 72]);
  });

  it('2. Internal Authentication Failures, Error Mapping & Client Request Timeout', async () => {
    // A. Wrong HMAC secret -> 401 INTERNAL_AUTH_INVALID_SIGNATURE (non-retryable)
    const badAuthClient = new HttpAiTranscriptionClient(
      loadAiIntegrationConfig({
        NODE_ENV: 'test',
        AI_SERVICE_BASE_URL: pyBaseUrl,
        AI_INTERNAL_AUTH_SECRET: 'wrong-hmac-secret-at-least-32-characters',
      }),
    );
    await expect(
      badAuthClient.listModels({ requestId: 'req-bad-auth', correlationId: 'corr-bad-auth' }),
    ).rejects.toMatchObject({
      name: 'AiIntegrationError',
      httpStatus: 401,
      errorCode: 'INTERNAL_AUTH_INVALID_SIGNATURE',
      retryable: false,
    } satisfies Partial<AiIntegrationError>);

    // B. Unknown model -> 404 MODEL_NOT_FOUND (non-retryable)
    const validClient = new HttpAiTranscriptionClient(
      loadAiIntegrationConfig({
        NODE_ENV: 'test',
        AI_SERVICE_BASE_URL: pyBaseUrl,
        AI_INTERNAL_AUTH_SECRET: SHARED_TEST_SECRET,
      }),
    );
    await expect(
      validClient.submitJob(
        makeInternalJobRequest('job-unknown-model', { model_id: 'nonexistent-model' }),
        { requestId: 'req-404', correlationId: 'corr-404' },
      ),
    ).rejects.toMatchObject({
      httpStatus: 404,
      errorCode: 'MODEL_NOT_FOUND',
      retryable: false,
    });

    // C. Provider simulated invalid output -> job finishes FAILED with INVALID_RESULT (retryable=false)
    await validClient.submitJob(
      makeInternalJobRequest('job-invalid-out', {
        options: { mock_simulate_invalid_output: true },
      }),
      { requestId: 'req-inv', correlationId: 'corr-inv' },
    );
    let invStatus = await validClient.getJobStatus('job-invalid-out', {
      requestId: 'req-inv-poll',
      correlationId: 'corr-inv',
    });
    for (let i = 0; i < 30 && invStatus.status !== 'FAILED'; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      invStatus = await validClient.getJobStatus('job-invalid-out', {
        requestId: 'req-inv-poll',
        correlationId: 'corr-inv',
      });
    }
    expect(invStatus.status).toBe('FAILED');
    expect(invStatus.error?.error_code).toBe('INVALID_RESULT');
    expect(invStatus.error?.retryable).toBe(false);

    // D. HTTP Client timeout against slow server -> 504 AI_REQUEST_TIMEOUT (retryable=true)
    const timeoutClient = new HttpAiTranscriptionClient(
      loadAiIntegrationConfig({
        NODE_ENV: 'test',
        AI_SERVICE_BASE_URL: `http://127.0.0.1:${slowPort}`,
        AI_INTERNAL_AUTH_SECRET: SHARED_TEST_SECRET,
        AI_DISPATCH_TIMEOUT_MS: '500',
        AI_POLL_TIMEOUT_MS: '500',
      }),
    );
    await expect(
      timeoutClient.listModels({ requestId: 'req-timeout', correlationId: 'corr-timeout' }),
    ).rejects.toMatchObject({
      httpStatus: 504,
      errorCode: 'AI_REQUEST_TIMEOUT',
      retryable: true,
    });
  });

  it('3. Job Status Consistency: Terminal-state FOR UPDATE guard prevents conflicting committed results', async () => {
    let currentStatus: TranscriptionJobStatus = TranscriptionJobStatus.TRANSCRIBING;
    const outputsCreated: unknown[] = [];

    const fakeTx = {
      $queryRaw: async () => [
        {
          id: 'job-consistency-1',
          workspace_id: 'ws-consistency-1',
          status: currentStatus,
          attempt_count: 1,
        },
      ],
      transcriptionOutput: {
        createMany: async (args: { data: unknown[] }) => {
          outputsCreated.push(...args.data);
          return { count: args.data.length };
        },
        upsert: async (args: { create: unknown }) => {
          outputsCreated.push(args.create);
          return args.create;
        },
      },
      transcriptionJob: {
        update: async (args: { data: { status: TranscriptionJobStatus } }) => {
          currentStatus = args.data.status;
          return args.data;
        },
      },
      jobEvent: {
        create: async () => ({}),
      },
    };

    const fakeTenantContext = {
      runForBackgroundJob: async <T>(
        _meta: unknown,
        fn: (tx: typeof fakeTx) => Promise<T>,
      ): Promise<T> => fn(fakeTx),
    };

    const svc = new TranscriptionService(
      fakeTenantContext as never,
      {} as never,
      {} as never,
      loadAiIntegrationConfig({
        NODE_ENV: 'test',
        AI_SERVICE_BASE_URL: pyBaseUrl,
        AI_INTERNAL_AUTH_SECRET: SHARED_TEST_SECRET,
      }),
      {} as never,
      loadQueueConfig({ NODE_ENV: 'test' }),
      new TranscriptionMetricsService(),
      new RedactedSecurityLogger(),
    );

    const successPayload = {
      contract_version: '1.0' as const,
      job_id: 'job-consistency-1',
      correlation_id: 'corr-1',
      status: 'SUCCEEDED' as const,
      provider_id: 'mock_deterministic',
      model_id: 'mock-piano-v1',
      model_version: '1.0.0',
      accepted_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
      result: {
        result_schema_version: '1.0.0' as const,
        time_unit: 'milliseconds' as const,
        job_id: 'job-consistency-1',
        correlation_id: 'corr-1',
        provider_id: 'mock_deterministic',
        model_id: 'mock-piano-v1',
        model_version: '1.0.0',
        audio_duration_ms: 1000,
        sample_rate_hz: 44100,
        channels: 1,
        instrument: 'piano' as const,
        tracks: [
          {
            track_index: 0,
            name: 'Piano',
            instrument: 'piano' as const,
            notes: [
              {
                onset_ms: 0,
                offset_ms: 250,
                midi_pitch: 60,
                velocity: 80,
                confidence: null,
                hand: null,
                staff: null,
              },
            ],
            pedal_events: [],
          },
        ],
        processing_metadata: {
          inference_duration_ms: 10,
          queue_wait_ms: 1,
          device: 'mock' as const,
          audio_sha256: 'a'.repeat(64),
          is_mock_output: true,
        },
        warnings: [],
      },
      error: null,
    };

    const firstCommit = await svc.reconcileAiStatus(
      'ws-consistency-1',
      'job-consistency-1',
      successPayload,
    );
    expect(firstCommit.status).toBe(TranscriptionJobStatus.COMPLETED);
    expect(firstCommit.alreadyCommitted).toBe(false);
    expect(outputsCreated).toHaveLength(1);

    // Late conflicting FAILED callback MUST NOT overwrite already-COMPLETED job!
    const conflictingLate = await svc.reconcileAiStatus('ws-consistency-1', 'job-consistency-1', {
      ...successPayload,
      status: 'FAILED',
      result: null,
      error: { error_code: 'INFERENCE_TIMEOUT', message: 'Late timeout', retryable: true },
    });
    expect(conflictingLate.status).toBe(TranscriptionJobStatus.COMPLETED);
    expect(conflictingLate.alreadyCommitted).toBe(true);
    expect(currentStatus).toBe(TranscriptionJobStatus.COMPLETED);
    expect(outputsCreated).toHaveLength(1);
  });
});
