import { AuthChannel } from '@prisma/client';
import type { Response } from 'express';
import type { AuthConfig } from '../../common/config/auth.config.js';
import { CSRF_COOKIE_NAME } from '../../common/security/csrf.middleware.js';
import type { IssuedAuthTokens } from './auth.service.js';

// Channel-isolated cookie names prevent Web & Admin sessions from colliding or substituting
export const WEB_ACCESS_COOKIE_NAME = 'mis_web_access';
export const WEB_REFRESH_COOKIE_NAME = 'mis_web_refresh';
export const ADMIN_ACCESS_COOKIE_NAME = 'mis_admin_access';
export const ADMIN_REFRESH_COOKIE_NAME = 'mis_admin_refresh';

export function getAccessCookieName(channel: AuthChannel): string {
  return channel === AuthChannel.ADMIN ? ADMIN_ACCESS_COOKIE_NAME : WEB_ACCESS_COOKIE_NAME;
}

export function getRefreshCookieName(channel: AuthChannel): string {
  return channel === AuthChannel.ADMIN ? ADMIN_REFRESH_COOKIE_NAME : WEB_REFRESH_COOKIE_NAME;
}

export function getRefreshCookiePath(channel: AuthChannel): string {
  return channel === AuthChannel.ADMIN ? '/api/v1/admin/auth/refresh' : '/api/v1/auth/refresh';
}

export function setAuthCookies(
  res: Response,
  tokens: IssuedAuthTokens,
  config: AuthConfig,
): void {
  const accessName = getAccessCookieName(tokens.authChannel);
  const refreshName = getRefreshCookieName(tokens.authChannel);
  const refreshPath = getRefreshCookiePath(tokens.authChannel);

  // Host-only cookies (no Domain attribute) prevent sibling-subdomain cookie leakage
  res.cookie(accessName, tokens.accessToken, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: '/api/v1',
    maxAge: tokens.accessMaxAgeMs,
  });

  res.cookie(refreshName, tokens.refreshToken, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: refreshPath,
    maxAge: tokens.refreshMaxAgeMs,
  });
}

export function clearAuthCookies(
  res: Response,
  config: AuthConfig,
  channel: AuthChannel,
): void {
  res.clearCookie(getAccessCookieName(channel), {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: '/api/v1',
  });

  res.clearCookie(getRefreshCookieName(channel), {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: getRefreshCookiePath(channel),
  });
}

export function setCsrfCookie(res: Response, csrfToken: string, config: AuthConfig): void {
  res.cookie(CSRF_COOKIE_NAME, csrfToken, {
    httpOnly: false, // Readable by same-origin JS to echo in x-csrf-token header
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: '/',
    maxAge: 24 * 3600 * 1000,
  });
}
