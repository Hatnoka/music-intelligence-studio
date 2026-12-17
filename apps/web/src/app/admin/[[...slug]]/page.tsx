import { notFound } from 'next/navigation';

/**
 * Admin console lives in the separate `apps/admin` application and is never exposed
 * from `apps/web` or the Public Demo preview.
 */
export default function AdminUnavailablePage() {
  notFound();
}
