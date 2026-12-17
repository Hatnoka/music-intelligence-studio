'use client';

import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../../lib/api-client';

interface WorkspaceItem {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  type: string;
  status: string;
  role: string;
  isCurrent: boolean;
}

export default function WorkspacesPage() {
  const [workspaces, setWorkspaces] = useState<WorkspaceItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const [newName, setNewName] = useState('');
  const [newSlug, setNewSlug] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [creating, setCreating] = useState(false);

  const loadWorkspaces = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{
        activeWorkspaceId: string | null;
        workspaces: WorkspaceItem[];
      }>('/api/v1/workspaces');
      setWorkspaces(res.workspaces);
      setActiveId(res.activeWorkspaceId);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign in required to manage workspaces.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadWorkspaces();
  }, [loadWorkspaces]);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setCreating(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await apiRequest<{ workspace: { name: string } }>('/api/v1/workspaces', {
        method: 'POST',
        body: {
          name: newName,
          ...(newSlug.trim() ? { slug: newSlug.trim() } : {}),
          ...(newDescription.trim() ? { description: newDescription.trim() } : {}),
        },
      });
      setStatusMsg(`Workspace "${res.workspace.name}" created and selected.`);
      setNewName('');
      setNewSlug('');
      setNewDescription('');
      await loadWorkspaces();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create workspace.');
    } finally {
      setCreating(false);
    }
  }

  async function handleSwitch(workspaceId: string) {
    setError(null);
    setStatusMsg(null);
    try {
      const res = await apiRequest<{ activeWorkspace: { name: string } }>(
        `/api/v1/workspaces/${workspaceId}/switch`,
        { method: 'POST' },
      );
      setStatusMsg(`Switched active workspace to "${res.activeWorkspace.name}".`);
      await loadWorkspaces();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to switch workspace.');
    }
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white">Workspaces</h1>
          <p className="mt-1 text-xs text-zinc-400">
            Select, switch, or create multi-tenant workspaces isolated via PostgreSQL RLS.
          </p>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-red-500/40 bg-red-950/50 px-4 py-2 text-xs text-red-200">
          {error}{' '}
          {error.toLowerCase().includes('auth') && (
            <Link href="/login" className="underline">
              Sign in
            </Link>
          )}
        </div>
      )}
      {statusMsg && (
        <div className="rounded-lg border border-emerald-500/40 bg-emerald-950/50 px-4 py-2 text-xs text-emerald-200">
          {statusMsg}
        </div>
      )}

      {/* Create Workspace Form */}
      <form
        onSubmit={handleCreate}
        className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6 space-y-4"
      >
        <h2 className="text-sm font-semibold text-white">Create New Team Workspace</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="block text-xs text-zinc-400">Workspace Name</label>
            <input
              type="text"
              required
              minLength={2}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="e.g., Conservatory Piano Lab"
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-400">Slug (optional)</label>
            <input
              type="text"
              value={newSlug}
              onChange={(e) => setNewSlug(e.target.value)}
              placeholder="conservatory-piano-lab"
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-sm text-white"
            />
          </div>
        </div>
        <div>
          <label className="block text-xs text-zinc-400">Description (optional)</label>
          <input
            type="text"
            value={newDescription}
            onChange={(e) => setNewDescription(e.target.value)}
            placeholder="Shared piano transcription arrangements and scores"
            className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white"
          />
        </div>
        <button
          type="submit"
          disabled={creating}
          className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
        >
          {creating ? 'Creating...' : 'Create Workspace'}
        </button>
      </form>

      {/* Workspace List */}
      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-white">Your Workspaces</h2>
        {loading ? (
          <p className="text-xs text-zinc-400">Loading workspaces...</p>
        ) : workspaces.length === 0 ? (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-6 text-xs text-zinc-400">
            No active workspaces found. Create one above or accept an invitation.
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {workspaces.map((ws) => (
              <div
                key={ws.id}
                className={`rounded-xl border p-5 transition-colors ${
                  ws.isCurrent || ws.id === activeId
                    ? 'border-indigo-500/70 bg-indigo-950/20'
                    : 'border-zinc-800 bg-zinc-900/50'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h3 className="font-semibold text-white">{ws.name}</h3>
                    <p className="font-mono text-[11px] text-zinc-500">/{ws.slug}</p>
                  </div>
                  <div className="flex gap-1.5">
                    <span className="rounded bg-zinc-800 px-2 py-0.5 text-[10px] font-medium text-zinc-200">
                      {ws.role}
                    </span>
                    <span className="rounded bg-zinc-800 px-2 py-0.5 text-[10px] text-zinc-400">
                      {ws.status}
                    </span>
                  </div>
                </div>
                {ws.description && (
                  <p className="mt-2 text-xs text-zinc-400">{ws.description}</p>
                )}
                <div className="mt-4 flex flex-wrap gap-2">
                  {ws.status === 'ACTIVE' && !(ws.isCurrent || ws.id === activeId) && (
                    <button
                      onClick={() => handleSwitch(ws.id)}
                      className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
                    >
                      Switch Active
                    </button>
                  )}
                  {(ws.isCurrent || ws.id === activeId) && (
                    <span className="rounded-md border border-indigo-500/40 bg-indigo-500/10 px-3 py-1.5 text-xs text-indigo-300">
                      Active Workspace
                    </span>
                  )}
                  <Link
                    href={`/workspaces/${ws.id}/projects`}
                    className="rounded-md bg-zinc-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-600 transition-colors"
                  >
                    Open Projects
                  </Link>
                  <Link
                    href={`/workspaces/${ws.id}`}
                    className="rounded-md border border-zinc-700 px-3 py-1.5 text-xs text-zinc-200 hover:border-zinc-500"
                  >
                    Settings &amp; Members
                  </Link>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
