import type { MediaAssetStatus } from '@prisma/client';

export interface VerificationDispatchResult {
  status: MediaAssetStatus;
  rejectionReason?: string;
  dispatchedAsync?: boolean;
  jobId?: string;
}

export interface AudioVerificationPort {
  dispatchVerification(params: {
    workspaceId: string;
    assetId: string;
    sessionId: string;
    jobId: string;
    requestId: string;
  }): Promise<VerificationDispatchResult>;

  claimAndProcessJob(params: {
    workspaceId: string;
    jobId?: string;
    workerId: string;
    requestId?: string;
  }): Promise<VerificationDispatchResult | null>;
}

export const AUDIO_VERIFICATION_TOKEN = Symbol('AUDIO_VERIFICATION_TOKEN');
