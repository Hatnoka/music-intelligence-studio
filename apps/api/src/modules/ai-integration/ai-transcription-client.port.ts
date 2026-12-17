import type {
  AiJobAcceptedResponse,
  AiJobStatusResponse,
  AiModelHealthStatus,
  AiModelMetadata,
  AiPreprocessingJobAcceptedResponse,
  AiPreprocessingJobStatusResponse,
  AiPreprocessingProfile,
  InternalPreprocessingJobRequest,
  InternalTranscriptionJobRequest,
} from './ai-contract.schemas.js';

export interface AiCallContext {
  requestId: string;
  correlationId: string;
  traceparent?: string;
}

export class AiIntegrationError extends Error {
  constructor(
    public readonly errorCode: string,
    message: string,
    public readonly httpStatus: number,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'AiIntegrationError';
  }
}

export interface AiTranscriptionClientPort {
  listModels(ctx: AiCallContext): Promise<AiModelMetadata[]>;
  getModelsHealth(ctx: AiCallContext): Promise<AiModelHealthStatus[]>;
  submitJob(
    request: InternalTranscriptionJobRequest,
    ctx: AiCallContext,
  ): Promise<AiJobAcceptedResponse>;
  getJobStatus(jobId: string, ctx: AiCallContext): Promise<AiJobStatusResponse>;
  listPreprocessingProfiles?(ctx: AiCallContext): Promise<AiPreprocessingProfile[]>;
  submitPreprocessingJob?(
    request: InternalPreprocessingJobRequest,
    ctx: AiCallContext,
  ): Promise<AiPreprocessingJobAcceptedResponse>;
  getPreprocessingJobStatus?(
    jobId: string,
    ctx: AiCallContext,
  ): Promise<AiPreprocessingJobStatusResponse>;
}

export const AI_INTEGRATION_CONFIG_TOKEN = Symbol('AI_INTEGRATION_CONFIG_TOKEN');
export const AI_TRANSCRIPTION_CLIENT_TOKEN = Symbol('AI_TRANSCRIPTION_CLIENT_TOKEN');
