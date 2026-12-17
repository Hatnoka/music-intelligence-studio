import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { AudioAttributionNotice } from '../components/audio-attribution-notice';
import './globals.css';

export const metadata: Metadata = {
  title: 'Music Intelligence Studio — Identity & Security',
  description: 'Commercial AI Piano Transcription & Score Editing SaaS',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-zinc-950 text-zinc-100 antialiased">
        <header className="border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur">
          <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
            <Link href="/" className="flex items-center gap-2 font-semibold tracking-tight text-white">
              <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-indigo-600 text-xs font-bold">
                MI
              </span>
              <span>Music Intelligence Studio</span>
            </Link>
            <nav className="flex items-center gap-4 text-sm text-zinc-400">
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
          </div>
        </header>
        <main className="mx-auto max-w-5xl px-6 py-10">{children}</main>
        <AudioAttributionNotice />
      </body>
    </html>
  );
}
