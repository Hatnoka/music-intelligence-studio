import type { NextFunction, Request, Response } from 'express';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AuthConfig } from '../config/auth.config.js';

export const CSRF_COOKIE_NAME = 'mis_csrf';
export const CSRF_HEADER_NAME = 'x-csrf-token';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Generates an HMAC-SHA256 signed CSRF token (`nonce.signature`).
 * Unlike unsigned double-submit cookies, a sibling subdomain attacker cannot
 * inject a forged `mis_csrf` cookie without knowing the server HMAC secret.
 */
export function generateSignedCsrfToken(secret: string): string {
  const nonce = randomBytes(24).toString('base64url');
  const sig = createHmac('sha256', `${secret}:csrf`).update(nonce, 'utf8').digest('base64url');
  return `${nonce}.${sig}`;
}

export function verifySignedCsrfToken(token: string, secret: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [nonce, providedSig] = parts;
  if (!nonce || !providedSig || nonce.length < 16) return false;
  const expectedSig = createHmac('sha256', `${secret}:csrf`)
    .update(nonce, 'utf8')
    .digest('base64url');
  return safeCompare(providedSig, expectedSig);
}

/**
 * Signed Double-Submit Cookie CSRF + Strict Origin validation middleware.
 * Protects all state-changing (POST/PUT/PATCH/DELETE) requests against both
 * cross-site request forgery and sibling-subdomain cookie injection.
 */
export function createCsrfProtectionMiddleware(config: AuthConfig) {
  return function csrfProtectionMiddleware(req: Request, res: Response, next: NextFunction): void {
    if (SAFE_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }

    const requestId =
      (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id']) ||
      'req_csrf';

    // 1. Strict Origin validation whenever Origin header is sent by browser
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin.length > 0) {
      if (!config.corsAllowedOrigins.includes(origin)) {
        res.status(403).json({
          statusCode: 403,
          errorCode: 'CSRF_ORIGIN_DENIED',
          message: 'Request origin is not permitted.',
          requestId,
          timestamp: new Date().toISOString(),
        });
        return;
      }
    }

    // 2. Signed Double-Submit Cookie validation (resists subdomain cookie injection)
    const cookieToken = req.cookies?.[CSRF_COOKIE_NAME];
    const headerRaw = req.headers[CSRF_HEADER_NAME];
    const headerToken = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;

    if (
      typeof cookieToken !== 'string' ||
      typeof headerToken !== 'string' ||
      !safeCompare(cookieToken, headerToken) ||
      !verifySignedCsrfToken(cookieToken, config.jwtAccessSecret)
    ) {
      res.status(403).json({
        statusCode: 403,
        errorCode: 'CSRF_TOKEN_INVALID',
        message: 'Missing, mismatched, or forged CSRF token.',
        requestId,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    next();
  };
}
