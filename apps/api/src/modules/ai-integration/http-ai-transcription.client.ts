import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { AiIntegrationConfig } from '../../common/config/ai-integration.config.js';
import {
  type AiJobAcceptedResponse,
  type AiJobStatusResponse,
  type AiModelHealthStatus,
  type AiModelMetadata,
  type AiPreprocessingJobAcceptedResponse,
  type AiPreprocessingJobStatusResponse,
  type AiPreprocessingProfile,
  type InternalPreprocessingJobRequest,
  InternalPreprocessingJobRequestSchema,
  type InternalTranscriptionJobRequest,
  InternalTranscriptionJobRequestSchema,
  JobAcceptedResponseSchema,
  JobStatusResponseSchema,
  ModelHealthStatusSchema,
  ModelMetadataSchema,
  PreprocessingJobAcceptedResponseSchema,
  PreprocessingJobStatusResponseSchema,
  PreprocessingProfileSchema,
  computeInternalHmacSignature,
} from './ai-contract.schemas.js';
import {
  AI_INTEGRATION_CONFIG_TOKEN,
  type AiCallContext,
  AiIntegrationError,
  type AiTranscriptionClientPort,
} from './ai-transcription-client.port.js';

@Injectable()
export class HttpAiTranscriptionClient implements AiTranscriptionClientPort {
  constructor(
    @Inject(AI_INTEGRATION_CONFIG_TOKEN) private readonly config: AiIntegrationConfig,
  ) {}

  private buildSignedHeaders(
    method: string,
    path: string,
    bodyStr: string,
    ctx: AiCallContext,
  ): Record<string, string> {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString('hex');
    const signature = computeInternalHmacSignature({
      secret: this.config.internalAuthSecret,
      method,
      path,
      timestamp,
      nonce,
      body: bodyStr,
    });

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-mis-service-id': this.config.callerServiceId,
      'x-mis-timestamp': timestamp,
      'x-mis-nonce': nonce,
      'x-mis-signature': signature,
      'x-request-id': ctx.requestId,
      'x-correlation-id': ctx.correlationId,
    };
    if (ctx.traceparent) {
      headers.traceparent = ctx.traceparent;
    }
    return headers;
  }

  private async executeRequest<T>(
    method: 'GET' | 'POST',
    path: string,
    body: unknown | undefined,
    timeoutMs: number,
    schema: z.ZodType<T>,
    ctx: AiCallContext,
  ): Promise<T> {
    const baseUrl = this.config.aiServiceBaseUrl.replace(/\/+$/, '');
    const url = `${baseUrl}${path}`;
    const bodyStr = body !== undefined ? JSON.stringify(body) : '';
    const headers = this.buildSignedHeaders(method, path, bodyStr, ctx);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        method,
        headers,
        body: method === 'POST' ? bodyStr : undefined,
        signal: controller.signal,
      });

      const text = await response.text();
      let parsedJson: unknown = null;
      if (text.length > 0) {
        try {
          parsedJson = JSON.parse(text);
        } catch {
          throw new AiIntegrationError(
            'AI_INVALID_JSON_RESPONSE',
            'AI service returned non-JSON response.',
            response.status,
            response.status >= 500,
          );
        }
      }

      if (!response.ok) {
        const detail =
          typeof parsedJson === 'object' && parsedJson !== null && 'detail' in parsedJson
            ? (parsedJson as { detail?: unknown }).detail
            : parsedJson;
        const errCode =
          typeof detail === 'object' && detail !== null && 'error_code' in detail
            ? String((detail as { error_code: unknown }).error_code)
            : `AI_HTTP_${response.status}`;
        const errMsg =
          typeof detail === 'object' && detail !== null && 'message' in detail
            ? String((detail as { message: unknown }).message)
            : `AI service responded with HTTP ${response.status}`;
        const retryable =
          typeof detail === 'object' && detail !== null && 'retryable' in detail
            ? Boolean((detail as { retryable: unknown }).retryable)
            : response.status === 429 || response.status >= 500;

        throw new AiIntegrationError(errCode, errMsg, response.status, retryable);
      }

      const validated = schema.safeParse(parsedJson);
      if (!validated.success) {
        throw new AiIntegrationError(
          'AI_CONTRACT_VALIDATION_FAILED',
          'AI service response violated canonical contract schema.',
          502,
          false,
        );
      }
      return validated.data;
    } catch (err) {
      if (err instanceof AiIntegrationError) {
        throw err;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new AiIntegrationError(
          'AI_REQUEST_TIMEOUT',
          `Internal AI request timed out after ${timeoutMs}ms.`,
          504,
          true,
        );
      }
      throw new AiIntegrationError(
        'AI_SERVICE_UNREACHABLE',
        `Unable to reach internal AI service: ${err instanceof Error ? err.message : 'network error'}`,
        503,
        true,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async listModels(ctx: AiCallContext): Promise<AiModelMetadata[]> {
    return this.executeRequest(
      'GET',
      '/internal/v1/models',
      undefined,
      this.config.pollTimeoutMs,
      z.array(ModelMetadataSchema),
      ctx,
    );
  }

  async getModelsHealth(ctx: AiCallContext): Promise<AiModelHealthStatus[]> {
    return this.executeRequest(
      'GET',
      '/internal/v1/models/health',
      undefined,
      this.config.pollTimeoutMs,
      z.array(ModelHealthStatusSchema),
      ctx,
    );
  }

  async submitJob(
    request: InternalTranscriptionJobRequest,
    ctx: AiCallContext,
  ): Promise<AiJobAcceptedResponse> {
    const validatedReq = InternalTranscriptionJobRequestSchema.parse(request);
    return this.executeRequest(
      'POST',
      '/internal/v1/transcriptions/jobs',
      validatedReq,
      this.config.dispatchTimeoutMs,
      JobAcceptedResponseSchema,
      ctx,
    );
  }

  async getJobStatus(jobId: string, ctx: AiCallContext): Promise<AiJobStatusResponse> {
    const encodedId = encodeURIComponent(jobId);
    return this.executeRequest(
      'GET',
      `/internal/v1/transcriptions/jobs/${encodedId}`,
      undefined,
      this.config.pollTimeoutMs,
      JobStatusResponseSchema,
      ctx,
    );
  }

  async listPreprocessingProfiles(ctx: AiCallContext): Promise<AiPreprocessingProfile[]> {
    return this.executeRequest(
      'GET',
      '/internal/v1/preprocessing/profiles',
      undefined,
      this.config.pollTimeoutMs,
      z.array(PreprocessingProfileSchema),
      ctx,
    );
  }

  async submitPreprocessingJob(
    request: InternalPreprocessingJobRequest,
    ctx: AiCallContext,
  ): Promise<AiPreprocessingJobAcceptedResponse> {
    const validatedReq = InternalPreprocessingJobRequestSchema.parse(request);
    return this.executeRequest(
      'POST',
      '/internal/v1/preprocessing/jobs',
      validatedReq,
      this.config.dispatchTimeoutMs,
      PreprocessingJobAcceptedResponseSchema,
      ctx,
    );
  }

  async getPreprocessingJobStatus(
    jobId: string,
    ctx: AiCallContext,
  ): Promise<AiPreprocessingJobStatusResponse> {
    const encodedId = encodeURIComponent(jobId);
    return this.executeRequest(
      'GET',
      `/internal/v1/preprocessing/jobs/${encodedId}`,
      undefined,
      this.config.pollTimeoutMs,
      PreprocessingJobStatusResponseSchema,
      ctx,
    );
  }
}
