'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { apiRequest } from '../../lib/api-client';

type LoginResponse =
  | { status: 'AUTHENTICATED'; user: { email: string; displayName: string } }
  | { status: 'MFA_REQUIRED'; challengeToken: string; expiresAt: string };

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [mfaMode, setMfaMode] = useState<'totp' | 'recovery'>('totp');
  const [mfaInput, setMfaInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handlePrimaryLogin(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await apiRequest<LoginResponse>('/api/v1/auth/login', {
        method: 'POST',
        body: { email, password },
      });
      if (res.status === 'MFA_REQUIRED') {
        setChallengeToken(res.challengeToken);
      } else {
        router.push('/settings/security');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setLoading(false);
    }
  }

  async function handleMfaSubmit(e: FormEvent) {
    e.preventDefault();
    if (!challengeToken) return;
    setError(null);
    setLoading(true);
    try {
      await apiRequest('/api/v1/auth/mfa/complete-login', {
        method: 'POST',
        body:
          mfaMode === 'totp'
            ? { challengeToken, totpCode: mfaInput }
            : { challengeToken, recoveryCode: mfaInput },
      });
      router.push('/settings/security');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'MFA verification failed.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="mx-auto max-w-md rounded-xl border border-zinc-800 bg-zinc-900/60 p-8">
      <h1 className="text-xl font-semibold text-white">
        {challengeToken ? 'Two-Factor Verification' : 'Sign in to Studio'}
      </h1>
      <p className="mt-1 text-xs text-zinc-400">
        {challengeToken
          ? 'Enter your 6-digit authenticator code or a single-use recovery code.'
          : 'Authenticated via HttpOnly cookies — no tokens stored in localStorage.'}
      </p>

      {error && (
        <div className="mt-4 rounded-lg border border-red-500/40 bg-red-950/50 px-3 py-2 text-xs text-red-200">
          {error}
        </div>
      )}

      {!challengeToken ? (
        <form onSubmit={handlePrimaryLogin} className="mt-6 space-y-4">
          <div>
            <label className="block text-xs font-medium text-zinc-300">Email</label>
            <input
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-zinc-300">Password</label>
            <input
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-lg bg-indigo-600 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {loading ? 'Signing in...' : 'Sign in'}
          </button>
          <div className="flex justify-between pt-2 text-xs text-zinc-400">
            <Link href="/forgot-password" className="hover:text-indigo-400">
              Forgot password?
            </Link>
            <Link href="/register" className="hover:text-indigo-400">
              Create account
            </Link>
          </div>
        </form>
      ) : (
        <form onSubmit={handleMfaSubmit} className="mt-6 space-y-4">
          <div className="flex gap-2 text-xs">
            <button
              type="button"
              onClick={() => {
                setMfaMode('totp');
                setMfaInput('');
              }}
              className={`rounded-md px-3 py-1.5 ${
                mfaMode === 'totp'
                  ? 'bg-indigo-600 text-white'
                  : 'border border-zinc-700 text-zinc-300'
              }`}
            >
              Authenticator Code
            </button>
            <button
              type="button"
              onClick={() => {
                setMfaMode('recovery');
                setMfaInput('');
              }}
              className={`rounded-md px-3 py-1.5 ${
                mfaMode === 'recovery'
                  ? 'bg-indigo-600 text-white'
                  : 'border border-zinc-700 text-zinc-300'
              }`}
            >
              Recovery Code
            </button>
          </div>
          <div>
            <label className="block text-xs font-medium text-zinc-300">
              {mfaMode === 'totp' ? '6-Digit TOTP Code' : 'Recovery Code (XXXX-XXXX)'}
            </label>
            <input
              type="text"
              required
              value={mfaInput}
              onChange={(e) => setMfaInput(e.target.value)}
              placeholder={mfaMode === 'totp' ? '123456' : 'ABCD-1234'}
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-sm text-white focus:border-indigo-500 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-lg bg-indigo-600 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {loading ? 'Verifying...' : 'Verify & Continue'}
          </button>
        </form>
      )}
    </div>
  );
}
