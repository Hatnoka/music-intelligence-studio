const SENSITIVE_KEY_PATTERN =
  /pass(word)?|token|secret|otp|totp|recovery|authorization|cookie|csrf|cipher|key|signature|presigned|rawAudio/i;

export function redactSensitiveFields<T>(value: T): T {
  if (value === null || value === undefined) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveFields(item)) as unknown as T;
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveFields(v);
      }
    }
    return out as T;
  }

  return value;
}

export interface SecurityLogEntry {
  level: 'info' | 'warn' | 'error';
  event: string;
  requestId?: string;
  actorUserId?: string;
  workspaceId?: string;
  metadata?: Record<string, unknown>;
}

export class RedactedSecurityLogger {
  private readonly sink: (line: string) => void;

  constructor(sink?: (line: string) => void) {
    this.sink = sink ?? ((line) => process.stdout.write(`${line}\n`));
  }

  log(entry: SecurityLogEntry): void {
    const payload = {
      timestamp: new Date().toISOString(),
      level: entry.level,
      event: entry.event,
      requestId: entry.requestId ?? null,
      actorUserId: entry.actorUserId ?? null,
      workspaceId: entry.workspaceId ?? null,
      metadata: entry.metadata ? redactSensitiveFields(entry.metadata) : undefined,
    };
    this.sink(JSON.stringify(payload));
  }
}
