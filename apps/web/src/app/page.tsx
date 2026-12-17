import Link from 'next/link';
import { DemoHub } from '../features/demo/DemoHub';
import { IS_PUBLIC_DEMO } from '../lib/demo-mode';

export default function HomePage() {
  if (IS_PUBLIC_DEMO) {
    return <DemoHub />;
  }
  return (
    <div className="space-y-8">
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-8">
        <p className="text-xs font-semibold uppercase tracking-widest text-indigo-400">
          Phase 03 — Identity &amp; Security Foundation
        </p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-white">
          Music Intelligence Studio
        </h1>
        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-zinc-400">
          Commercial AI piano transcription and score editing SaaS. All authentication flows use
          HttpOnly cookies, double-submit CSRF protection, Argon2id password hashing, rotating
          opaque refresh tokens with reuse detection, TOTP MFA, and PostgreSQL Row-Level Security.
        </p>
        <div className="mt-6 flex flex-wrap gap-3">
          <Link
            href="/register"
            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
          >
            Create Account
          </Link>
          <Link
            href="/login"
            className="rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-sm font-medium text-zinc-200 hover:border-zinc-500"
          >
            Sign In
          </Link>
          <Link
            href="/settings/security"
            className="rounded-lg border border-zinc-800 px-4 py-2 text-sm font-medium text-zinc-300 hover:border-indigo-500"
          >
            Security, MFA &amp; Sessions
          </Link>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        {[
          { href: '/verify-email', title: 'Verify Email', desc: 'Confirm email ownership using your one-time token.' },
          { href: '/forgot-password', title: 'Forgot Password', desc: 'Request a time-limited password reset link.' },
          { href: '/reset-password', title: 'Reset Password', desc: 'Set a new password and revoke prior sessions.' },
        ].map((card) => (
          <Link
            key={card.href}
            href={card.href}
            className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5 hover:border-indigo-500/60 transition-colors"
          >
            <h2 className="font-semibold text-white">{card.title}</h2>
            <p className="mt-1 text-xs text-zinc-400">{card.desc}</p>
          </Link>
        ))}
      </div>
    </div>
  );
}
