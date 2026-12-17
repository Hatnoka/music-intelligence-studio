'use client';

import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../../lib/api-client';

interface ScoreListItem {
  id: string;
  title: string;
  version: number;
  currentRevisionId: string | null;
  updatedAt: string;
}

export function ScoresListPanel({
  workspaceId,
  projectId,
  canEdit,
}: {
  workspaceId: string;
  projectId: string;
  canEdit: boolean;
}) {
  const [scores, setScores] = useState<ScoreListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [title, setTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadScores = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ scores: ScoreListItem[] }>(
        `/api/v1/workspaces/${workspaceId}/scores?projectId=${projectId}`,
      );
      setScores(res.scores ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load scores.');
    } finally {
      setLoading(false);
    }
  }, [workspaceId, projectId]);

  useEffect(() => {
    void loadScores();
  }, [loadScores]);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (!title.trim() || !canEdit) return;
    setCreating(true);
    setError(null);
    try {
      await apiRequest(`/api/v1/workspaces/${workspaceId}/scores`, {
        method: 'POST',
        body: { projectId, title: title.trim() },
      });
      setTitle('');
      await loadScores();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create score.');
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="space-y-4">
      {canEdit && (
        <form onSubmit={handleCreate} className="flex flex-wrap gap-2">
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="New piano score title..."
            maxLength={200}
            className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
          />
          <button
            type="submit"
            disabled={creating || !title.trim()}
            className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            {creating ? 'Creating...' : 'New Piano Score'}
          </button>
        </form>
      )}

      {error && (
        <div className="rounded-lg border border-red-500/40 bg-red-950/50 px-4 py-2 text-xs text-red-200">
          {error}
        </div>
      )}

      {loading ? (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-6 text-center text-xs text-zinc-400">
          Loading project scores...
        </div>
      ) : scores.length === 0 ? (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-6 text-center text-xs text-zinc-400">
          No Music IR scores in this project yet.
        </div>
      ) : (
        <ul className="divide-y divide-zinc-800 rounded-xl border border-zinc-800 bg-zinc-900/40">
          {scores.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div>
                <p className="text-sm font-medium text-white">{s.title}</p>
                <p className="text-xs text-zinc-400">
                  Version {s.version} • Updated {new Date(s.updatedAt).toLocaleString()}
                </p>
              </div>
              <Link
                href={`/workspaces/${workspaceId}/projects/${projectId}/scores/${s.id}`}
                className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
              >
                Open Piano Roll
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
