'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { apiRequest } from '../../../lib/api-client';

interface InvitationPreview {
  workspaceName: string;
  role: string;
  invitedEmailMasked: string;
  status: string;
  expiresAt: string;
}

export default function InvitationLandingPage() {
  const params = useParams<{ token: string }>();
  const router = useRouter();
  const token = params.token;

  const [preview, setPreview] = useState<InvitationPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void apiRequest<InvitationPreview>(`/api/v1/invitations/${token}`)
      .then(setPreview)
      .catch((err) => setError(err instanceof Error ? err.message : 'Invalid invitation.'));
  }, [token]);

  async function handleAction(action: 'accept' | 'decline') {
    setBusy(true);
    setError(null);
    try {
      await apiRequest(`/api/v1/invitations/${token}/${action}`, { method: 'POST' });
      if (action === 'accept') {
        router.push('/workspaces');
      } else {
        setStatusMsg('Invitation declined.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to ${action} invitation.`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-md rounded-xl border border-zinc-800 bg-zinc-900/60 p-8">
      <h1 className="text-xl font-semibold text-white">Workspace Invitation</h1>
      {error && (
        <div className="mt-4 rounded-lg border border-red-500/40 bg-red-950/50 px-3 py-2 text-xs text-red-200">
          {error}
        </div>
      )}
      {statusMsg && (
        <div className="mt-4 rounded-lg border border-emerald-500/40 bg-emerald-950/50 px-3 py-2 text-xs text-emerald-200">
          {statusMsg}
        </div>
      )}

      {preview && !statusMsg && (
        <div className="mt-4 space-y-4 text-sm text-zinc-300">
          <p>
            You have been invited to join <strong className="text-white">{preview.workspaceName}</strong>{' '}
            as <strong className="text-indigo-300">{preview.role}</strong>.
          </p>
          <p className="text-xs text-zinc-500">
            Issued to: {preview.invitedEmailMasked} • Expires:{' '}
            {new Date(preview.expiresAt).toLocaleString()}
          </p>
          <div className="flex gap-3 pt-2">
            <button
              disabled={busy}
              onClick={() => handleAction('accept')}
              className="flex-1 rounded-lg bg-indigo-600 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              Accept Invitation
            </button>
            <button
              disabled={busy}
              onClick={() => handleAction('decline')}
              className="rounded-lg border border-zinc-700 px-4 py-2 text-xs text-zinc-300 hover:border-red-500 hover:text-red-300"
            >
              Decline
            </button>
          </div>
          <p className="text-[11px] text-zinc-500">
            You must be signed in with the invited email address.{' '}
            <Link href="/login" className="text-indigo-400 underline">
              Sign in
            </Link>
          </p>
        </div>
      )}
    </div>
  );
}
