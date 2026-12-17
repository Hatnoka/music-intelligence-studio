'use client';

import { Lock, Play } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import {
  DEMO_DEFAULT_SCORE_ID,
  IS_PUBLIC_DEMO,
  isBackendOnlyRoute,
} from '../lib/demo-mode';

/**
 * In Public Demo mode (`NEXT_PUBLIC_DEMO_MODE === 'true'`), prevents backend-dependent routes
 * (auth, workspaces, invitations, security settings) from mounting and firing API requests,
 * displaying an honest explanation instead without simulating authentication or deleting routes.
 * Also expands the main container slightly on `/demo/*` so the Piano Roll has breathing room.
 */
export function PublicDemoGate({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const isDemoWorkspace = Boolean(pathname && pathname.startsWith('/demo/') && pathname.length > 6);
  const widthClass = isDemoWorkspace ? 'max-w-7xl py-6' : 'max-w-5xl py-10';

  if (IS_PUBLIC_DEMO && isBackendOnlyRoute(pathname)) {
    return (
      <main className="mx-auto max-w-5xl px-6 py-10">
        <div
          data-testid="demo-route-unavailable"
          className="mx-auto max-w-xl space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/60 p-8 text-center"
        >
          <div className="mx-auto inline-flex h-10 w-10 items-center justify-center rounded-full border border-amber-500/40 bg-amber-950/50 text-amber-300">
            <Lock className="h-5 w-5" />
          </div>
          <div className="space-y-2">
            <span className="inline-block rounded-full border border-amber-500/50 bg-amber-950/60 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-300">
              PUBLIC DEMO
            </span>
            <h1 className="text-xl font-semibold text-white">
              Not Available in Public Demo Mode
            </h1>
            <p className="text-xs leading-relaxed text-zinc-400">
              This route requires the MIS backend API, PostgreSQL database, and authentication
              services, which are intentionally disabled in this public browser-only preview. No
              accounts are simulated and no requests are sent to any server.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
            <Link
              href={`/demo/${DEMO_DEFAULT_SCORE_ID}`}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-500"
            >
              <Play className="h-3.5 w-3.5" />
              <span>Open Piano Roll Demo</span>
            </Link>
            <Link
              href="/demo"
              className="rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-medium text-zinc-200 hover:border-zinc-500"
            >
              Browse Demo Scores
            </Link>
          </div>
        </div>
      </main>
    );
  }

  return <main className={`mx-auto px-4 sm:px-6 ${widthClass}`}>{children}</main>;
}
