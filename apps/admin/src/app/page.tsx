'use client';

import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { adminApiRequest } from '../lib/admin-api';

interface AuditRow {
  id: string;
  actorUserId: string | null;
  actorRole: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  createdAt: string;
}

export default function AdminHomePage() {
  const [logs, setLogs] = useState<AuditRow[]>([]);
  const [targetUserId, setTargetUserId] = useState('');
  const [lockReason, setLockReason] = useState('');
  const [stepUpTotpCode, setStepUpTotpCode] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [authenticated, setAuthenticated] = useState(false);

  const loadAuditLogs = useCallback(async () => {
    try {
      const res = await adminApiRequest<{ logs: AuditRow[] }>('/api/v1/admin/audit-logs?limit=25');
      setLogs(res.logs);
      setAuthenticated(true);
      setError(null);
    } catch (err) {
      setAuthenticated(false);
      setError(
        err instanceof Error
          ? err.message
          : 'Sign in with an MFA-verified administrator account to access governance controls.',
      );
    }
  }, []);

  useEffect(() => {
    void loadAuditLogs();
  }, [loadAuditLogs]);

  async function handleRevokeSessions(e: FormEvent) {
    e.preventDefault();
    setStatus(null);
    setError(null);
    try {
      const res = await adminApiRequest<{ revokedCount: number }>(
        `/api/v1/admin/users/${targetUserId}/revoke-sessions`,
        { method: 'POST' },
      );
      setStatus(`Revoked ${res.revokedCount} active session(s) for user ${targetUserId}.`);
      await loadAuditLogs();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action denied.');
    }
  }

  async function handleLockUser(e: FormEvent) {
    e.preventDefault();
    setStatus(null);
    setError(null);
    try {
      await adminApiRequest(`/api/v1/admin/users/${targetUserId}/lock`, {
        method: 'POST',
        body: { reason: lockReason, stepUpTotpCode },
      });
      setStatus(`Account ${targetUserId} locked and sessions revoked.`);
      setLockReason('');
      setStepUpTotpCode('');
      await loadAuditLogs();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action denied.');
    }
  }

  if (!authenticated) {
    return (
      <div className="mx-auto max-w-lg rounded-xl border border-amber-500/30 bg-zinc-900/60 p-8 text-center">
        <h1 className="text-lg font-semibold text-white">Privileged Admin Console</h1>
        <p className="mt-2 text-xs text-zinc-400">{error}</p>
        <Link
          href="/login"
          className="mt-5 inline-block rounded-lg bg-amber-600 px-4 py-2 text-sm font-semibold text-zinc-950 hover:bg-amber-500"
        >
          Sign In as Administrator
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold text-white">Security &amp; Governance Operations</h1>
      {error && (
        <div className="rounded-lg border border-red-500/40 bg-red-950/50 px-4 py-2 text-xs text-red-200">
          {error}
        </div>
      )}
      {status && (
        <div className="rounded-lg border border-emerald-500/40 bg-emerald-950/50 px-4 py-2 text-xs text-emerald-200">
          {status}
        </div>
      )}

      <div className="grid gap-6 md:grid-cols-2">
        <form
          onSubmit={handleRevokeSessions}
          className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6 space-y-3"
        >
          <h2 className="text-sm font-semibold text-white">Revoke User Sessions</h2>
          <p className="text-xs text-zinc-400">Requires `admin.sessions.revoke` permission.</p>
          <input
            type="text"
            required
            placeholder="Target User UUID"
            value={targetUserId}
            onChange={(e) => setTargetUserId(e.target.value)}
            className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-white"
          />
          <button
            type="submit"
            className="rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-amber-500"
          >
            Revoke All Active Sessions
          </button>
        </form>

        <form
          onSubmit={handleLockUser}
          className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6 space-y-3"
        >
          <h2 className="text-sm font-semibold text-white">Lock Compromised Account</h2>
          <p className="text-xs text-zinc-400">Requires `admin.users.lock` permission.</p>
          <input
            type="text"
            required
            placeholder="Target User UUID"
            value={targetUserId}
            onChange={(e) => setTargetUserId(e.target.value)}
            className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-white"
          />
          <input
            type="text"
            required
            minLength={5}
            placeholder="Mandatory audit reason"
            value={lockReason}
            onChange={(e) => setLockReason(e.target.value)}
            className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-white"
          />
          <input
            type="text"
            required
            placeholder="Fresh 6-digit Step-Up TOTP code"
            value={stepUpTotpCode}
            onChange={(e) => setStepUpTotpCode(e.target.value)}
            className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-white"
          />
          <button
            type="submit"
            className="rounded-lg border border-red-500/60 px-4 py-2 text-xs font-semibold text-red-300 hover:bg-red-950/60"
          >
            Suspend Account &amp; Revoke Sessions
          </button>
        </form>
      </div>

      <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6">
        <h2 className="text-sm font-semibold text-white">Recent Immutable Audit Logs</h2>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-zinc-800 text-zinc-400">
              <tr>
                <th className="py-2 pr-4">Timestamp</th>
                <th className="py-2 pr-4">Action</th>
                <th className="py-2 pr-4">Actor Role</th>
                <th className="py-2">Resource</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/70">
              {logs.map((log) => (
                <tr key={log.id}>
                  <td className="py-2 pr-4 font-mono text-zinc-400">
                    {new Date(log.createdAt).toLocaleString()}
                  </td>
                  <td className="py-2 pr-4 font-medium text-zinc-200">{log.action}</td>
                  <td className="py-2 pr-4 text-amber-300">{log.actorRole}</td>
                  <td className="py-2 font-mono text-zinc-400">
                    {log.resourceType} {log.resourceId ? `(${log.resourceId.slice(0, 8)}...)` : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
