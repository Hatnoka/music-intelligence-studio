'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../../../lib/api-client';

interface WorkspaceDetail {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  logoUrl: string | null;
  status: string;
}

interface MemberItem {
  id: string;
  userId: string;
  email: string;
  displayName: string;
  role: string;
  status: string;
  joinedAt: string;
}

interface InvitationItem {
  id: string;
  email: string;
  role: string;
  effectiveStatus: string;
  expiresAt: string;
}

export default function WorkspaceManagePage() {
  const params = useParams<{ workspaceId: string }>();
  const workspaceId = params.workspaceId;

  const [tab, setTab] = useState<'settings' | 'members' | 'invitations'>('members');
  const [workspace, setWorkspace] = useState<WorkspaceDetail | null>(null);
  const [callerRole, setCallerRole] = useState<string>('MEMBER');
  const [permissions, setPermissions] = useState<string[]>([]);
  const [members, setMembers] = useState<MemberItem[]>([]);
  const [invitations, setInvitations] = useState<InvitationItem[]>([]);

  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  const [logoUrl, setLogoUrl] = useState('');

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<'ADMIN' | 'EDITOR' | 'MEMBER' | 'VIEWER'>('EDITOR');

  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const canUpdate = permissions.includes('workspace.update');
  const canArchive = permissions.includes('workspace.archive');
  const canManageMembers = permissions.includes('workspace.members.manage');
  const canManageInvites = permissions.includes('workspace.invitations.manage');
  const canTransfer = permissions.includes('workspace.transfer_ownership');

  const loadAll = useCallback(async () => {
    try {
      setError(null);
      const wsRes = await apiRequest<{
        workspace: WorkspaceDetail;
        callerRole: string;
        permissions: string[];
      }>(`/api/v1/workspaces/${workspaceId}`);

      setWorkspace(wsRes.workspace);
      setCallerRole(wsRes.callerRole);
      setPermissions(wsRes.permissions);
      setName(wsRes.workspace.name);
      setSlug(wsRes.workspace.slug);
      setDescription(wsRes.workspace.description ?? '');
      setLogoUrl(wsRes.workspace.logoUrl ?? '');

      if (wsRes.workspace.status === 'ACTIVE') {
        const memRes = await apiRequest<{ members: MemberItem[] }>(
          `/api/v1/workspaces/${workspaceId}/members`,
        );
        setMembers(memRes.members);

        if (wsRes.permissions.includes('workspace.invitations.read')) {
          const invRes = await apiRequest<{ invitations: InvitationItem[] }>(
            `/api/v1/workspaces/${workspaceId}/invitations`,
          );
          setInvitations(invRes.invitations);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load workspace.');
    }
  }, [workspaceId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleSaveSettings(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setStatusMsg(null);
    try {
      await apiRequest(`/api/v1/workspaces/${workspaceId}`, {
        method: 'PATCH',
        body: {
          name,
          slug,
          description: description || null,
          logoUrl: logoUrl || null,
        },
      });
      setStatusMsg('Workspace settings updated.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed.');
    }
  }

  async function handleArchiveOrRestore() {
    if (!workspace) return;
    const isArchived = workspace.status === 'ARCHIVED';
    if (!window.confirm(isArchived ? 'Restore this workspace?' : 'Archive this workspace?')) {
      return;
    }
    setError(null);
    try {
      await apiRequest(
        `/api/v1/workspaces/${workspaceId}/${isArchived ? 'restore' : 'archive'}`,
        { method: 'POST' },
      );
      setStatusMsg(isArchived ? 'Workspace restored.' : 'Workspace archived.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Lifecycle action failed.');
    }
  }

  async function handleInvite(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setStatusMsg(null);
    try {
      await apiRequest(`/api/v1/workspaces/${workspaceId}/invitations`, {
        method: 'POST',
        body: { email: inviteEmail, role: inviteRole },
      });
      setInviteEmail('');
      setStatusMsg('Invitation dispatched.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to invite member.');
    }
  }

  async function handleRoleChange(memberId: string, role: string) {
    setError(null);
    try {
      await apiRequest(`/api/v1/workspaces/${workspaceId}/members/${memberId}/role`, {
        method: 'PATCH',
        body: { role },
      });
      setStatusMsg('Member role updated.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Role update failed.');
    }
  }

  async function handleRemoveMember(memberId: string, email: string) {
    if (!window.confirm(`Remove ${email} from this workspace?`)) return;
    setError(null);
    try {
      await apiRequest(`/api/v1/workspaces/${workspaceId}/members/${memberId}`, {
        method: 'DELETE',
      });
      setStatusMsg('Member removed.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove member.');
    }
  }

  async function handleTransferOwnership(memberId: string, email: string) {
    if (!window.confirm(`Transfer workspace OWNER role to ${email}? You will become ADMIN.`)) {
      return;
    }
    setError(null);
    try {
      await apiRequest(`/api/v1/workspaces/${workspaceId}/transfer-ownership`, {
        method: 'POST',
        body: { targetMemberId: memberId },
      });
      setStatusMsg('Ownership transferred.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ownership transfer failed.');
    }
  }

  async function handleRevokeInvite(invitationId: string) {
    await apiRequest(`/api/v1/workspaces/${workspaceId}/invitations/${invitationId}/revoke`, {
      method: 'POST',
    });
    await loadAll();
  }

  async function handleResendInvite(invitationId: string) {
    await apiRequest(`/api/v1/workspaces/${workspaceId}/invitations/${invitationId}/resend`, {
      method: 'POST',
    });
    setStatusMsg('Invitation resent with a rotated token.');
    await loadAll();
  }

  if (!workspace) {
    return (
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-8 text-center text-sm text-zinc-400">
        {error ?? 'Loading workspace...'}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <Link href="/workspaces" className="text-xs text-indigo-400 hover:underline">
            ← Back to Workspaces
          </Link>
          <h1 className="mt-1 text-2xl font-bold text-white">{workspace.name}</h1>
          <p className="text-xs text-zinc-400">
            /{workspace.slug} • Status: {workspace.status} • Your role: {callerRole}
          </p>
        </div>
        {canArchive && (
          <button
            onClick={handleArchiveOrRestore}
            className="rounded-lg border border-amber-500/50 px-3 py-1.5 text-xs text-amber-300 hover:bg-amber-950/40"
          >
            {workspace.status === 'ARCHIVED' ? 'Restore Workspace' : 'Archive Workspace'}
          </button>
        )}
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

      <div className="flex gap-2 border-b border-zinc-800 pb-3 text-xs">
        {(['members', 'invitations', 'settings'] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`rounded-md px-3 py-1.5 capitalize ${
              tab === t ? 'bg-indigo-600 text-white' : 'text-zinc-400 hover:text-white'
            }`}
          >
            {t}
          </button>
        ))}
      </div>

      {tab === 'settings' && (
        <form
          onSubmit={handleSaveSettings}
          className="max-w-xl rounded-xl border border-zinc-800 bg-zinc-900/60 p-6 space-y-4"
        >
          <h2 className="text-sm font-semibold text-white">General Settings</h2>
          <div>
            <label className="block text-xs text-zinc-400">Name</label>
            <input
              type="text"
              disabled={!canUpdate}
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white disabled:opacity-50"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-400">Slug</label>
            <input
              type="text"
              disabled={!canUpdate}
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-sm text-white disabled:opacity-50"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-400">Description</label>
            <textarea
              disabled={!canUpdate}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={3}
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white disabled:opacity-50"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-400">Logo URL</label>
            <input
              type="url"
              disabled={!canUpdate}
              value={logoUrl}
              onChange={(e) => setLogoUrl(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white disabled:opacity-50"
            />
          </div>
          {canUpdate && (
            <button
              type="submit"
              className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-500"
            >
              Save Changes
            </button>
          )}
        </form>
      )}

      {tab === 'members' && (
        <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6">
          <h2 className="text-sm font-semibold text-white">Workspace Members ({members.length})</h2>
          <div className="mt-4 divide-y divide-zinc-800">
            {members.map((m) => (
              <div key={m.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-xs">
                <div>
                  <p className="font-medium text-white">{m.displayName}</p>
                  <p className="text-zinc-400">
                    {m.email} • {m.role} ({m.status})
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {canManageMembers && m.role !== 'OWNER' && (
                    <select
                      value={m.role}
                      onChange={(e) => handleRoleChange(m.id, e.target.value)}
                      className="rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-white"
                    >
                      {callerRole === 'OWNER' && <option value="ADMIN">ADMIN</option>}
                      <option value="EDITOR">EDITOR</option>
                      <option value="MEMBER">MEMBER</option>
                      <option value="VIEWER">VIEWER</option>
                    </select>
                  )}
                  {canTransfer && m.role !== 'OWNER' && (
                    <button
                      onClick={() => handleTransferOwnership(m.id, m.email)}
                      className="rounded border border-amber-500/40 px-2 py-1 text-amber-300 hover:bg-amber-950/40"
                    >
                      Make Owner
                    </button>
                  )}
                  {canManageMembers && m.role !== 'OWNER' && (
                    <button
                      onClick={() => handleRemoveMember(m.id, m.email)}
                      className="rounded border border-red-500/40 px-2 py-1 text-red-300 hover:bg-red-950/40"
                    >
                      Remove
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {tab === 'invitations' && (
        <div className="space-y-6">
          {canManageInvites && (
            <form
              onSubmit={handleInvite}
              className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6 flex flex-wrap gap-3 items-end"
            >
              <div className="flex-1 min-w-[220px]">
                <label className="block text-xs text-zinc-400">Invitee Email</label>
                <input
                  type="email"
                  required
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="collaborator@studio.com"
                  className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-zinc-400">Role</label>
                <select
                  value={inviteRole}
                  onChange={(e) =>
                    setInviteRole(e.target.value as 'ADMIN' | 'EDITOR' | 'MEMBER' | 'VIEWER')
                  }
                  className="mt-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white"
                >
                  {callerRole === 'OWNER' && <option value="ADMIN">ADMIN</option>}
                  <option value="EDITOR">EDITOR</option>
                  <option value="MEMBER">MEMBER</option>
                  <option value="VIEWER">VIEWER</option>
                </select>
              </div>
              <button
                type="submit"
                className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-500"
              >
                Send Invitation
              </button>
            </form>
          )}

          <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6">
            <h2 className="text-sm font-semibold text-white">Invitations</h2>
            {invitations.length === 0 ? (
              <p className="mt-3 text-xs text-zinc-500">No invitations sent yet.</p>
            ) : (
              <div className="mt-4 divide-y divide-zinc-800">
                {invitations.map((inv) => (
                  <div key={inv.id} className="flex items-center justify-between py-3 text-xs">
                    <div>
                      <p className="font-medium text-white">{inv.email}</p>
                      <p className="text-zinc-400">
                        Role: {inv.role} • Status: {inv.effectiveStatus}
                      </p>
                    </div>
                    {canManageInvites && inv.effectiveStatus === 'PENDING' && (
                      <div className="flex gap-2">
                        <button
                          onClick={() => handleResendInvite(inv.id)}
                          className="rounded border border-zinc-700 px-2.5 py-1 text-zinc-200 hover:border-indigo-500"
                        >
                          Resend
                        </button>
                        <button
                          onClick={() => handleRevokeInvite(inv.id)}
                          className="rounded border border-red-500/40 px-2.5 py-1 text-red-300 hover:bg-red-950/40"
                        >
                          Revoke
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
