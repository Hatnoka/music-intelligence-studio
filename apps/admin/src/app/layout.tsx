import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'Music Intelligence Studio — Admin Governance Console',
  description: 'Independent Privileged Operations & Security Console (MFA Mandatory)',
};

export default function AdminLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-zinc-950 text-zinc-100 antialiased">
        <header className="border-b border-amber-500/20 bg-zinc-950/95">
          <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-4">
            <Link href="/" className="flex items-center gap-2.5 font-semibold text-white">
              <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-amber-600 text-xs font-bold text-zinc-950">
                AD
              </span>
              <span>Music Intelligence Studio</span>
              <span className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-300">
                Admin Console • MFA Required
              </span>
            </Link>
            <Link href="/login" className="text-xs text-zinc-400 hover:text-white">
              Admin Sign In
            </Link>
          </div>
        </header>
        <main className="mx-auto max-w-6xl px-6 py-10">{children}</main>
      </body>
    </html>
  );
}
