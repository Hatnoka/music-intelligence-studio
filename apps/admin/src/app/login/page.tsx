'use client';

import { useRouter } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { adminApiRequest } from '../../lib/admin-api';

export default function AdminLoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleAdminLogin(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await adminApiRequest<{ status: string; challengeToken?: string }>(
        '/api/v1/admin/auth/login',
        { method: 'POST', body: { email, password } },
      );
      if (res.status === 'MFA_REQUIRED' && res.challengeToken) {
        setChallengeToken(res.challengeToken);
      } else {
        router.push('/');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Admin authentication denied.');
    } finally {
      setLoading(false);
    }
  }

  async function handleMfaComplete(e: FormEvent) {
    e.preventDefault();
    if (!challengeToken) return;
    setError(null);
    setLoading(true);
    try {
      await adminApiRequest('/api/v1/auth/mfa/complete-login', {
        method: 'POST',
        body: { challengeToken, totpCode },
      });
      router.push('/');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'MFA verification failed.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="mx-auto max-w-md rounded-xl border border-amber-500/30 bg-zinc-900/70 p-8">
      <h1 className="text-xl font-semibold text-white">Administrator Sign In</h1>
      <p className="mt-1 text-xs text-zinc-400">
        Dedicated privileged authentication channel. MFA is strictly mandatory and all actions are
        immutably audited.
      </p>

      {error && (
        <div className="mt-4 rounded-lg border border-red-500/40 bg-red-950/50 px-3 py-2 text-xs text-red-200">
          {error}
        </div>
      )}

      {!challengeToken ? (
        <form onSubmit={handleAdminLogin} className="mt-6 space-y-4">
          <div>
            <label className="block text-xs font-medium text-zinc-300">Admin Email</label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-zinc-300">Password</label>
            <input
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-lg bg-amber-600 py-2 text-sm font-semibold text-zinc-950 hover:bg-amber-500 disabled:opacity-50"
          >
            {loading ? 'Verifying...' : 'Continue to MFA'}
          </button>
        </form>
      ) : (
        <form onSubmit={handleMfaComplete} className="mt-6 space-y-4">
          <div>
            <label className="block text-xs font-medium text-zinc-300">6-Digit TOTP Code</label>
            <input
              type="text"
              required
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
              placeholder="123456"
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-sm text-white"
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-lg bg-amber-600 py-2 text-sm font-semibold text-zinc-950 hover:bg-amber-500 disabled:opacity-50"
          >
            {loading ? 'Authenticating...' : 'Complete Admin Sign In'}
          </button>
        </form>
      )}
    </div>
  );
}
