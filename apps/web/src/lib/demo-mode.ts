/**
 * Public Demo Mode feature flag & route classification.
 *
 * When `NEXT_PUBLIC_DEMO_MODE === 'true'` (used for the Cloudflare public preview build),
 * `apps/web` runs strictly as a browser-only sandbox with zero backend/API/DB/AI/Admin access.
 * In normal local development (flag unset), all original routes remain unchanged.
 */

export const IS_PUBLIC_DEMO = process.env.NEXT_PUBLIC_DEMO_MODE === 'true';

export const DEMO_DEFAULT_SCORE_ID = 'nocturne-sketch-cm';

const BACKEND_ONLY_PREFIXES = [
  '/login',
  '/register',
  '/verify-email',
  '/forgot-password',
  '/reset-password',
  '/settings',
  '/workspaces',
  '/invitations',
  '/api',
] as const;

export function isBackendOnlyRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return BACKEND_ONLY_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}
