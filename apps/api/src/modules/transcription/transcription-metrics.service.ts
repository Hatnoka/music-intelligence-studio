import { Injectable } from '@nestjs/common';

export interface OrchestrationMetricsSnapshot {
  dispatchAttempts: number;
  dispatchFailures: number;
  abandonedJobs: number;
  leaseExpirations: number;
  jobRecoveryCount: number;
  duplicateDispatchCount: number;
  deadLetterCount: number;
  pythonWorkerAvailability: 0 | 1;
}

@Injectable()
export class TranscriptionMetricsService {
  private dispatchAttempts = 0;
  private dispatchFailures = 0;
  private abandonedJobs = 0;
  private leaseExpirations = 0;
  private jobRecoveryCount = 0;
  private duplicateDispatchCount = 0;
  private deadLetterCount = 0;
  private pythonWorkerAvailability: 0 | 1 = 1;

  recordDispatchAttempt(): void {
    this.dispatchAttempts += 1;
  }

  recordDispatchFailure(): void {
    this.dispatchFailures += 1;
  }

  recordAbandonedJob(): void {
    this.abandonedJobs += 1;
  }

  recordLeaseExpiration(): void {
    this.leaseExpirations += 1;
  }

  recordJobRecovery(): void {
    this.jobRecoveryCount += 1;
  }

  recordDuplicateDispatch(): void {
    this.duplicateDispatchCount += 1;
  }

  recordDeadLetter(): void {
    this.deadLetterCount += 1;
  }

  setPythonWorkerAvailability(available: boolean): void {
    this.pythonWorkerAvailability = available ? 1 : 0;
  }

  snapshot(): OrchestrationMetricsSnapshot {
    return {
      dispatchAttempts: this.dispatchAttempts,
      dispatchFailures: this.dispatchFailures,
      abandonedJobs: this.abandonedJobs,
      leaseExpirations: this.leaseExpirations,
      jobRecoveryCount: this.jobRecoveryCount,
      duplicateDispatchCount: this.duplicateDispatchCount,
      deadLetterCount: this.deadLetterCount,
      pythonWorkerAvailability: this.pythonWorkerAvailability,
    };
  }

  reset(): void {
    this.dispatchAttempts = 0;
    this.dispatchFailures = 0;
    this.abandonedJobs = 0;
    this.leaseExpirations = 0;
    this.jobRecoveryCount = 0;
    this.duplicateDispatchCount = 0;
    this.deadLetterCount = 0;
    this.pythonWorkerAvailability = 1;
  }
}
