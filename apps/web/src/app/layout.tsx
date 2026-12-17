import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { AudioAttributionNotice } from '../components/audio-attribution-notice';
import { PublicDemoGate } from '../components/public-demo-gate';
import { DEMO_DEFAULT_SCORE_ID, IS_PUBLIC_DEMO } from '../lib/demo-mode';
import './globals.css';

export const metadata: Metadata = IS_PUBLIC_DEMO
  ? {
      title: 'Music Intelligence Studio — Public Demo',
      description:
        'Browser-only interactive Piano Roll sandbox for Music Intelligence Studio. No sign-in, no backend, no data uploaded.',
    }
  : {
      title: 'Music Intelligence Studio — Identity & Security',
      description: 'Commercial AI Piano Transcription & Score Editing SaaS',
    };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-zinc-950 text-zinc-100 antialiased">
        <header className="border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur">
          <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-4 sm:px-6">
            <Link href={IS_PUBLIC_DEMO ? '/demo' : '/'} className="flex items-center gap-2 font-semibold tracking-tight text-white">
              <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-indigo-600 text-xs font-bold">
                MI
              </span>
              <span>Music Intelligence Studio</span>
              {IS_PUBLIC_DEMO && (
                <span className="rounded-full border border-amber-500/50 bg-amber-950/60 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-300">
                  PUBLIC DEMO
                </span>
              )}
            </Link>
            {IS_PUBLIC_DEMO ? (
              <nav className="flex items-center gap-3 text-sm text-zinc-400">
                <Link href="/demo" className="transition-colors hover:text-white">
                  Demo Scores
                </Link>
                <Link href="/credits" className="hidden transition-colors hover:text-white sm:inline">
                  Credits
                </Link>
                <Link
                  href={`/demo/${DEMO_DEFAULT_SCORE_ID}`}
                  className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-indigo-500"
                >
                  Open Piano Roll
                </Link>
              </nav>
            ) : (
              <nav className="flex items-center gap-4 text-sm text-zinc-400">
                <Link href="/demo" className="transition-colors hover:text-amber-300">
                  Demo
                </Link>
                <Link href="/workspaces" className="hover:text-white transition-colors">
                  Workspaces
                </Link>
                <Link href="/login" className="hover:text-white transition-colors">
                  Sign in
                </Link>
                <Link href="/register" className="hover:text-white transition-colors">
                  Register
                </Link>
                <Link
                  href="/settings/security"
                  className="rounded-md border border-zinc-700 px-3 py-1.5 text-zinc-200 hover:border-indigo-500 hover:text-white transition-colors"
                >
                  Security &amp; Sessions
                </Link>
              </nav>
            )}
          </div>
        </header>
        <PublicDemoGate>{children}</PublicDemoGate>
        <AudioAttributionNotice />
      </body>
    </html>
  );
}
