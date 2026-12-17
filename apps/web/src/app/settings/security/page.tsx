'use client';

import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../../../lib/api-client';

interface UserProfileResponse {
  id: string;
  email: string;
  emailVerified: boolean;
  mfaEnabled: boolean;
  lastLoginAt: string | null;
  profile: { displayName: string; locale: string; timezone: string } | null;
  workspaces: Array<{ id: string; name: string; role: string; type: string }>;
}

interface SessionItem {
  id: string;
  authChannel: string;
  deviceLabel: string | null;
  mfaVerifiedAt: string | null;
  lastUsedAt: string;
  createdAt: string;
  expiresAt: string;
  isCurrent: boolean;
}

export default function SecuritySettingsPage() {
  const [me, setMe] = useState<UserProfileResponse | null>(null);
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [displayName, setDisplayName] = useState('');
  const [mfaSetup, setMfaSetup] = useState<{ otpauthUri: string; manualSecret: string } | null>(null);
  const [setupPassword, setSetupPassword] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [disablePassword, setDisablePassword] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    try {
      setError(null);
      const [userRes, sessRes] = await Promise.all([
        apiRequest<UserProfileResponse>('/api/v1/users/me'),
        apiRequest<{ sessions: SessionItem[] }>('/api/v1/auth/sessions'),
      ]);
      setMe(userRes);
      setDisplayName(userRes.profile?.displayName ?? '');
      setSessions(sessRes.sessions);
    } catch (err) {
      setMe(null);
      setError(err instanceof Error ? err.message : 'Please sign in to manage security settings.');
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  async function handleSaveProfile(e: FormEvent) {
    e.preventDefault();
    setStatusMsg(null);
    setError(null);
    try {
      await apiRequest('/api/v1/users/me', { method: 'PATCH', body: { displayName } });
      setStatusMsg('Profile updated.');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed.');
    }
  }

  async function handleStartMfa(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setRecoveryCodes(null);
    try {
      const res = await apiRequest<{ otpauthUri: string; manualSecret: string }>(
        '/api/v1/auth/mfa/setup',
        { method: 'POST', body: { currentPassword: setupPassword } },
      );
      setMfaSetup(res);
      setSetupPassword('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start MFA setup.');
    }
  }

  async function handleVerifyMfa(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const res = await apiRequest<{ mfaEnabled: true; recoveryCodes: string[] }>(
        '/api/v1/auth/mfa/verify',
        { method: 'POST', body: { code: mfaCode } },
      );
      setRecoveryCodes(res.recoveryCodes);
      setMfaSetup(null);
      setMfaCode('');
      setStatusMsg('MFA enabled. Save your recovery codes immediately — they are shown only once.');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'MFA verification failed.');
    }
  }

  async function handleDisableMfa(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await apiRequest('/api/v1/auth/mfa/disable', {
        method: 'POST',
        body: { currentPassword: disablePassword },
      });
      setDisablePassword('');
      setStatusMsg('MFA disabled.');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not disable MFA.');
    }
  }

  async function handleRevokeSession(sessionId: string) {
    await apiRequest(`/api/v1/auth/sessions/${sessionId}`, { method: 'DELETE' });
    await loadData();
  }

  async function handleRevokeAll() {
    await apiRequest('/api/v1/auth/sessions', { method: 'DELETE' });
    setMe(null);
    setSessions([]);
    setStatusMsg('All sessions revoked.');
  }

  async function handleLogout() {
    await apiRequest('/api/v1/auth/logout', { method: 'POST' });
    setMe(null);
    setSessions([]);
    setStatusMsg('Signed out.');
  }

  if (!me) {
    return (
      <div className="mx-auto max-w-lg rounded-xl border border-zinc-800 bg-zinc-900/60 p-8 text-center">
        <h1 className="text-lg font-semibold text-white">Security &amp; Session Settings</h1>
        <p className="mt-2 text-sm text-zinc-400">{error ?? statusMsg ?? 'Sign in required.'}</p>
        <Link
          href="/login"
          className="mt-5 inline-block rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
        >
          Go to Sign In
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white">Profile &amp; Security Settings</h1>
          <p className="text-xs text-zinc-400">
            {me.email} • Email {me.emailVerified ? 'Verified' : 'Unverified'} • MFA{' '}
            {me.mfaEnabled ? 'Enabled' : 'Disabled'}
          </p>
        </div>
        <button
          onClick={handleLogout}
          className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-200 hover:border-red-500 hover:text-red-300"
        >
          Sign Out
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-red-500/40 bg-red-950/50 px-4 py-2 text-xs text-red-200">
          {error}
        </div>
      )}
      {statusMsg && (
        <div className="rounded-lg border border-emerald-500/40 bg-emerald-950/50 px-4 py-2 text-xs text-emerald-200">
          {statusMsg}
        </div>
      )}

      {/* Profile Section */}
      <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6">
        <h2 className="text-sm font-semibold text-white">Profile</h2>
        <form onSubmit={handleSaveProfile} className="mt-4 flex flex-wrap gap-3">
          <input
            type="text"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            className="flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white"
          />
          <button
            type="submit"
            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
          >
            Save
          </button>
        </form>
      </section>

      {/* MFA Section */}
      <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-white">Multi-Factor Authentication (TOTP)</h2>
            <p className="text-xs text-zinc-400">
              Protects your account with time-based one-time passwords and hashed recovery codes.
            </p>
          </div>
          {!me.mfaEnabled && !mfaSetup && (
            <form onSubmit={handleStartMfa} className="flex items-center gap-2">
              <input
                type="password"
                required
                placeholder="Confirm password"
                value={setupPassword}
                onChange={(e) => setSetupPassword(e.target.value)}
                className="rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-white"
              />
              <button
                type="submit"
                className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
              >
                Set up MFA
              </button>
            </form>
          )}
        </div>

        {mfaSetup && (
          <form onSubmit={handleVerifyMfa} className="space-y-3 rounded-lg border border-zinc-800 bg-zinc-950 p-4">
            <p className="text-xs text-zinc-300">
              Add this secret to your authenticator app (1Password, Authy, Google Authenticator):
            </p>
            <code className="block break-all rounded bg-zinc-900 p-2 font-mono text-xs text-indigo-300">
              {mfaSetup.manualSecret}
            </code>
            <code className="block break-all rounded bg-zinc-900 p-2 font-mono text-[11px] text-zinc-400">
              {mfaSetup.otpauthUri}
            </code>
            <div className="flex gap-2">
              <input
                type="text"
                required
                placeholder="Enter 6-digit code"
                value={mfaCode}
                onChange={(e) => setMfaCode(e.target.value)}
                className="flex-1 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 font-mono text-sm text-white"
              />
              <button
                type="submit"
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500"
              >
                Verify &amp; Enable
              </button>
            </div>
          </form>
        )}

        {recoveryCodes && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-950/30 p-4">
            <p className="text-xs font-semibold text-amber-200">
              One-Time Recovery Codes (store securely — never shown again):
            </p>
            <div className="mt-2 grid grid-cols-2 gap-2 font-mono text-xs text-amber-100 sm:grid-cols-5">
              {recoveryCodes.map((c) => (
                <span key={c} className="rounded bg-zinc-950/80 px-2 py-1 text-center">
                  {c}
                </span>
              ))}
            </div>
          </div>
        )}

        {me.mfaEnabled && (
          <form onSubmit={handleDisableMfa} className="flex flex-wrap gap-3 pt-2">
            <input
              type="password"
              required
              placeholder="Current password to disable MFA"
              value={disablePassword}
              onChange={(e) => setDisablePassword(e.target.value)}
              className="flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white"
            />
            <button
              type="submit"
              className="rounded-lg border border-red-500/60 px-4 py-2 text-xs font-medium text-red-300 hover:bg-red-950/60"
            >
              Disable MFA
            </button>
          </form>
        )}
      </section>

      {/* Active Sessions */}
      <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-white">Active Sessions &amp; Devices</h2>
          <button
            onClick={handleRevokeAll}
            className="rounded-lg border border-red-500/50 px-3 py-1.5 text-xs text-red-300 hover:bg-red-950/60"
          >
            Sign Out All Devices
          </button>
        </div>
        <div className="mt-4 divide-y divide-zinc-800">
          {sessions.map((s) => (
            <div key={s.id} className="flex items-center justify-between py-3 text-xs">
              <div>
                <p className="font-medium text-zinc-200">
                  {s.deviceLabel ?? 'Unknown Device'}{' '}
                  {s.isCurrent && (
                    <span className="ml-1 rounded bg-indigo-600/30 px-1.5 py-0.5 text-[10px] text-indigo-300">
                      Current
                    </span>
                  )}
                </p>
                <p className="text-zinc-500">
                  Channel: {s.authChannel} • Last active: {new Date(s.lastUsedAt).toLocaleString()}
                </p>
              </div>
              <button
                onClick={() => handleRevokeSession(s.id)}
                className="rounded border border-zinc-700 px-2.5 py-1 text-zinc-300 hover:border-red-500 hover:text-red-300"
              >
                Revoke
              </button>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
