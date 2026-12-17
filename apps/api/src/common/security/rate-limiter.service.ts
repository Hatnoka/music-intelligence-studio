import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

export interface RateLimitRule {
  windowMs: number;
  maxRequests: number;
}

/**
 * Storage-agnostic Rate Limiter Port.
 * Swap InMemoryRateLimiterAdapter for a Redis Lua sliding-window adapter in multi-replica
 * production deployments without modifying AuthService or any controller.
 */
export interface RateLimiterPort {
  consume(key: string, rule: RateLimitRule, nowMs?: number): Promise<void>;
  resetAll(): void;
}

interface BucketRecord {
  timestamps: number[];
}

@Injectable()
export class RateLimiterService implements RateLimiterPort {
  private readonly buckets = new Map<string, BucketRecord>();

  async consume(key: string, rule: RateLimitRule, nowMs = Date.now()): Promise<void> {
    const windowStart = nowMs - rule.windowMs;
    const record = this.buckets.get(key) ?? { timestamps: [] };
    record.timestamps = record.timestamps.filter((ts) => ts > windowStart);

    if (record.timestamps.length >= rule.maxRequests) {
      this.buckets.set(key, record);
      throw new HttpException(
        {
          errorCode: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many requests. Please try again later.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    record.timestamps.push(nowMs);
    this.buckets.set(key, record);
  }

  resetAll(): void {
    this.buckets.clear();
  }
}
