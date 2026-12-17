'use client';

const IS_DEMO_MODE = process.env.NEXT_PUBLIC_DEMO_MODE === 'true';
const API_BASE = IS_DEMO_MODE
  ? ''
  : (process.env.NEXT_PUBLIC_API_URL ??
    (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:4000'));

let cachedCsrfToken: string | null = null;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errorCode: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function ensureCsrfToken(): Promise<string> {
  if (IS_DEMO_MODE || !API_BASE) {
    throw new ApiError(
      'Backend API is disabled in Public Demo mode.',
      503,
      'DEMO_MODE_API_DISABLED',
    );
  }
  if (cachedCsrfToken) return cachedCsrfToken;
  const res = await fetch(`${API_BASE}/api/v1/auth/csrf`, {
    method: 'GET',
    credentials: 'include',
  });
  if (!res.ok) {
    throw new ApiError('Failed to obtain CSRF token from API.', res.status, 'CSRF_FETCH_FAILED');
  }
  const data = (await res.json()) as { csrfToken: string };
  cachedCsrfToken = data.csrfToken;
  return cachedCsrfToken;
}

export async function apiRequest<T>(
  path: string,
  options: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown } = {},
): Promise<T> {
  if (IS_DEMO_MODE || !API_BASE) {
    throw new ApiError(
      IS_DEMO_MODE
        ? 'Backend API requests are disabled in Public Demo mode. All edits run locally in your browser.'
        : 'NEXT_PUBLIC_API_URL is not configured.',
      503,
      IS_DEMO_MODE ? 'DEMO_MODE_API_DISABLED' : 'API_URL_NOT_CONFIGURED',
    );
  }
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  if (method !== 'GET') {
    headers['x-csrf-token'] = await ensureCsrfToken();
  }

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    credentials: 'include',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const msg =
      typeof payload.message === 'string'
        ? payload.message
        : `Request failed with status ${res.status}`;
    const errorCode = typeof payload.errorCode === 'string' ? payload.errorCode : `HTTP_${res.status}`;
    throw new ApiError(msg, res.status, errorCode, payload.details);
  }

  return payload as T;
}
