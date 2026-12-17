'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { MediaLibraryPanel } from '../../../../../features/media/MediaLibraryPanel';
import { ScoresListPanel } from '../../../../../features/piano-roll/ScoresListPanel';
import { apiRequest } from '../../../../../lib/api-client';

interface ActivityItem {
  id: string;
  activityType: string;
  summary: string;
  createdAt: string;
}

interface ProjectDetail {
  id: string;
  name: string;
  description: string | null;
  projectType: string;
  status: string;
  coverImageUrl: string | null;
  retentionExpiresAt: string | null;
  activities: ActivityItem[];
}

interface ProjectMemberItem {
  id: string;
  userId: string;
  email: string;
  displayName: string;
  role: string;
}

export default function ProjectDetailPage() {
  const params = useParams<{ workspaceId: string; projectId: string }>();
  const { workspaceId, projectId } = params;

  const [tab, setTab] = useState<'overview' | 'scores' | 'media' | 'members' | 'settings'>('overview');
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [permissions, setPermissions] = useState<string[]>([]);
  const [members, setMembers] = useState<ProjectMemberItem[]>([]);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [projectType, setProjectType] = useState('PIANO_TRANSCRIPTION');
  const [coverImageUrl, setCoverImageUrl] = useState('');

  const [newMemberUserId, setNewMemberUserId] = useState('');
  const [newMemberRole, setNewMemberRole] = useState<'EDITOR' | 'VIEWER'>('EDITOR');

  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const canUpdate = permissions.includes('project.update');
  const canArchive = permissions.includes('project.archive');
  const canRestore = permissions.includes('project.restore');
  const canDelete = permissions.includes('project.delete');
  const canManageMembers = permissions.includes('project.manage_members');
  const canTransfer = permissions.includes('project.transfer_ownership');

  const loadData = useCallback(async () => {
    try {
      setError(null);
      const [projRes, memRes] = await Promise.all([
        apiRequest<{ project: ProjectDetail; permissions: string[] }>(
          `/api/v1/workspaces/${workspaceId}/projects/${projectId}`,
        ),
        apiRequest<{ members: ProjectMemberItem[] }>(
          `/api/v1/workspaces/${workspaceId}/projects/${projectId}/members`,
        ),
      ]);
      setProject(projRes.project);
      setPermissions(projRes.permissions);
      setMembers(memRes.members);
      setName(projRes.project.name);
      setDescription(projRes.project.description ?? '');
      setProjectType(projRes.project.projectType);
      setCoverImageUrl(projRes.project.coverImageUrl ?? '');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load project.');
    }
  }, [workspaceId, projectId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  async function handleUpdate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setStatusMsg(null);
    try {
      await apiRequest(`/api/v1/workspaces/${workspaceId}/projects/${projectId}`, {
        method: 'PATCH',
        body: {
          name,
          description: description || null,
          projectType,
          coverImageUrl: coverImageUrl || null,
        },
      });
      setStatusMsg('Project updated.');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed.');
    }
  }

  async function handleLifecycle(action: 'archive' | 'restore' | 'delete') {
    const confirmMsg =
      action === 'delete'
        ? 'Soft-delete this project? It can be restored within the 30-day retention window.'
        : action === 'archive'
          ? 'Archive this project? Editing will be disabled until restored.'
          : 'Restore this project to ACTIVE status?';
    if (!window.confirm(confirmMsg)) return;

    setError(null);
    try {
      if (action === 'delete') {
        await apiRequest(`/api/v1/workspaces/${workspaceId}/projects/${projectId}`, {
          method: 'DELETE',
        });
      } else {
        await apiRequest(`/api/v1/workspaces/${workspaceId}/projects/${projectId}/${action}`, {
          method: 'POST',
        });
      }
      setStatusMsg(`Project ${action}d successfully.`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to ${action} project.`);
    }
  }

  async function handleAddMember(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await apiRequest(`/api/v1/workspaces/${workspaceId}/projects/${projectId}/members`, {
        method: 'POST',
        body: { userId: newMemberUserId.trim(), role: newMemberRole },
      });
      setNewMemberUserId('');
      setStatusMsg('Project collaborator added.');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add collaborator.');
    }
  }

  async function handleRemoveMember(memberId: string, email: string) {
    if (!window.confirm(`Remove ${email} from this project?`)) return;
    await apiRequest(`/api/v1/workspaces/${workspaceId}/projects/${projectId}/members/${memberId}`, {
      method: 'DELETE',
    });
    await loadData();
  }

  async function handleTransfer(memberId: string, email: string) {
    if (!window.confirm(`Transfer project OWNER role to ${email}?`)) return;
    await apiRequest(
      `/api/v1/workspaces/${workspaceId}/projects/${projectId}/transfer-ownership`,
      { method: 'POST', body: { targetMemberId: memberId } },
    );
    await loadData();
  }

  if (!project) {
    return (
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-8 text-center text-sm text-zinc-400">
        {error ?? 'Loading project...'}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <Link
            href={`/workspaces/${workspaceId}/projects`}
            className="text-xs text-indigo-400 hover:underline"
          >
            ← Back to Projects
          </Link>
          <h1 className="mt-1 text-2xl font-bold text-white">{project.name}</h1>
          <p className="text-xs text-zinc-400">
            {project.projectType.replace(/_/g, ' ')} • Status: {project.status}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {project.status === 'ACTIVE' && canArchive && (
            <button
              onClick={() => handleLifecycle('archive')}
              className="rounded-lg border border-amber-500/50 px-3 py-1.5 text-xs text-amber-300"
            >
              Archive
            </button>
          )}
          {project.status !== 'ACTIVE' && canRestore && (
            <button
              onClick={() => handleLifecycle('restore')}
              className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white"
            >
              Restore
            </button>
          )}
          {project.status !== 'DELETED' && canDelete && (
            <button
              onClick={() => handleLifecycle('delete')}
              className="rounded-lg border border-red-500/50 px-3 py-1.5 text-xs text-red-300"
            >
              Delete
            </button>
          )}
        </div>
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
        {(['overview', 'scores', 'media', 'members', 'settings'] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`rounded-md px-3 py-1.5 capitalize ${
              tab === t ? 'bg-indigo-600 text-white' : 'text-zinc-400 hover:text-white'
            }`}
          >
            {t === 'media' ? 'Audio & Media' : t === 'scores' ? 'Scores & Piano Roll' : t}
          </button>
        ))}
      </div>

      {tab === 'scores' && (
        <ScoresListPanel
          workspaceId={workspaceId}
          projectId={projectId}
          canEdit={canUpdate && project.status === 'ACTIVE'}
        />
      )}

      {tab === 'media' && <MediaLibraryPanel workspaceId={workspaceId} projectId={projectId} />}

      {tab === 'overview' && (
        <div className="grid gap-6 md:grid-cols-2">
          <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-6">
            <h2 className="text-sm font-semibold text-white">About this Project</h2>
            <p className="mt-2 text-xs text-zinc-400">
              {project.description || 'No description provided yet.'}
            </p>
            <p className="mt-4 text-[11px] text-zinc-500">
              Audio sources, AI transcription jobs, and Piano Editor views will attach here in
              upcoming phases.
            </p>
          </section>

          <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-6">
            <h2 className="text-sm font-semibold text-white">Recent Activity</h2>
            <ul className="mt-3 space-y-2 text-xs">
              {project.activities.map((a) => (
                <li key={a.id} className="border-b border-zinc-800/70 pb-2">
                  <p className="text-zinc-200">{a.summary}</p>
                  <p className="text-[11px] text-zinc-500">
                    {new Date(a.createdAt).toLocaleString()}
                  </p>
                </li>
              ))}
            </ul>
          </section>
        </div>
      )}

      {tab === 'members' && (
        <div className="space-y-6">
          {canManageMembers && project.status === 'ACTIVE' && (
            <form
              onSubmit={handleAddMember}
              className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5 flex flex-wrap gap-3 items-end"
            >
              <div className="flex-1 min-w-[220px]">
                <label className="block text-xs text-zinc-400">Workspace Member User UUID</label>
                <input
                  type="text"
                  required
                  value={newMemberUserId}
                  onChange={(e) => setNewMemberUserId(e.target.value)}
                  placeholder="UUID of an active workspace member"
                  className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-white"
                />
              </div>
              <select
                value={newMemberRole}
                onChange={(e) => setNewMemberRole(e.target.value as 'EDITOR' | 'VIEWER')}
                className="rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-white"
              >
                <option value="EDITOR">EDITOR</option>
                <option value="VIEWER">VIEWER</option>
              </select>
              <button
                type="submit"
                className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white"
              >
                Add Collaborator
              </button>
            </form>
          )}

          <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6">
            <h2 className="text-sm font-semibold text-white">
              Project Collaborators ({members.length})
            </h2>
            <div className="mt-4 divide-y divide-zinc-800">
              {members.map((m) => (
                <div key={m.id} className="flex items-center justify-between py-3 text-xs">
                  <div>
                    <p className="font-medium text-white">{m.displayName}</p>
                    <p className="text-zinc-400">
                      {m.email} • {m.role}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    {canTransfer && m.role !== 'OWNER' && (
                      <button
                        onClick={() => handleTransfer(m.id, m.email)}
                        className="rounded border border-amber-500/40 px-2.5 py-1 text-amber-300"
                      >
                        Make Owner
                      </button>
                    )}
                    {canManageMembers && m.role !== 'OWNER' && (
                      <button
                        onClick={() => handleRemoveMember(m.id, m.email)}
                        className="rounded border border-red-500/40 px-2.5 py-1 text-red-300"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      )}

      {tab === 'settings' && (
        <form
          onSubmit={handleUpdate}
          className="max-w-xl rounded-xl border border-zinc-800 bg-zinc-900/60 p-6 space-y-4"
        >
          <h2 className="text-sm font-semibold text-white">Project Settings</h2>
          <div>
            <label className="block text-xs text-zinc-400">Project Name</label>
            <input
              type="text"
              disabled={!canUpdate || project.status !== 'ACTIVE'}
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white disabled:opacity-50"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-400">Project Type</label>
            <select
              disabled={!canUpdate || project.status !== 'ACTIVE'}
              value={projectType}
              onChange={(e) => setProjectType(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white disabled:opacity-50"
            >
              <option value="PIANO_TRANSCRIPTION">PIANO TRANSCRIPTION</option>
              <option value="PIANO_ARRANGEMENT">PIANO ARRANGEMENT</option>
              <option value="MUSIC_COMPOSITION">MUSIC COMPOSITION</option>
              <option value="MUSIC_ANALYSIS">MUSIC ANALYSIS</option>
              <option value="GENERAL">GENERAL</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-zinc-400">Description</label>
            <textarea
              disabled={!canUpdate || project.status !== 'ACTIVE'}
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white disabled:opacity-50"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-400">Cover Image URL (metadata only)</label>
            <input
              type="url"
              disabled={!canUpdate || project.status !== 'ACTIVE'}
              value={coverImageUrl}
              onChange={(e) => setCoverImageUrl(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white disabled:opacity-50"
            />
          </div>
          {canUpdate && project.status === 'ACTIVE' && (
            <button
              type="submit"
              className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white"
            >
              Save Changes
            </button>
          )}
        </form>
      )}
    </div>
  );
}
