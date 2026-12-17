'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../../../../lib/api-client';

interface ProjectListItem {
  id: string;
  name: string;
  description: string | null;
  projectType: string;
  status: string;
  projectRole: string | null;
  updatedAt: string;
}

const PROJECT_TYPES = [
  'PIANO_TRANSCRIPTION',
  'PIANO_ARRANGEMENT',
  'MUSIC_COMPOSITION',
  'MUSIC_ANALYSIS',
  'GENERAL',
] as const;

export default function WorkspaceProjectsPage() {
  const params = useParams<{ workspaceId: string }>();
  const workspaceId = params.workspaceId;

  const [projects, setProjects] = useState<ProjectListItem[]>([]);
  const [canCreate, setCanCreate] = useState(false);
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [sortBy, setSortBy] = useState<'updatedAt' | 'createdAt' | 'title'>('updatedAt');
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newType, setNewType] = useState<string>('PIANO_TRANSCRIPTION');
  const [creating, setCreating] = useState(false);

  const loadProjects = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({
        page: String(page),
        limit: '12',
        sortBy,
        sortOrder: sortBy === 'title' ? 'asc' : 'desc',
      });
      if (search.trim()) qs.set('search', search.trim());
      if (statusFilter) qs.set('status', statusFilter);
      if (typeFilter) qs.set('projectType', typeFilter);

      const res = await apiRequest<{
        canCreateProject: boolean;
        pagination: { totalPages: number };
        projects: ProjectListItem[];
      }>(`/api/v1/workspaces/${workspaceId}/projects?${qs.toString()}`);

      setProjects(res.projects);
      setCanCreate(res.canCreateProject);
      setTotalPages(res.pagination.totalPages);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load projects.');
    } finally {
      setLoading(false);
    }
  }, [workspaceId, page, search, statusFilter, typeFilter, sortBy]);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setCreating(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await apiRequest<{ project: { name: string } }>(
        `/api/v1/workspaces/${workspaceId}/projects`,
        {
          method: 'POST',
          body: {
            name: newName,
            ...(newDesc.trim() ? { description: newDesc.trim() } : {}),
            projectType: newType,
          },
        },
      );
      setNewName('');
      setNewDesc('');
      setShowCreate(false);
      setStatusMsg(`Project "${res.project.name}" created.`);
      await loadProjects();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create project.');
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <Link href="/workspaces" className="text-xs text-indigo-400 hover:underline">
            ← Back to Workspaces
          </Link>
          <h1 className="mt-1 text-2xl font-bold text-white">Projects</h1>
          <p className="text-xs text-zinc-400">
            Manage piano transcriptions, arrangements, and musical works in this workspace.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setViewMode(viewMode === 'grid' ? 'list' : 'grid')}
            className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:border-zinc-500"
          >
            {viewMode === 'grid' ? 'List View' : 'Grid View'}
          </button>
          {canCreate && (
            <button
              onClick={() => setShowCreate(!showCreate)}
              className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
            >
              {showCreate ? 'Close' : '+ New Project'}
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

      {showCreate && canCreate && (
        <form
          onSubmit={handleCreate}
          className="rounded-xl border border-indigo-500/30 bg-zinc-900/70 p-6 space-y-4"
        >
          <h2 className="text-sm font-semibold text-white">Create Project</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="block text-xs text-zinc-400">Project Name</label>
              <input
                type="text"
                required
                minLength={2}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="e.g., Chopin Nocturne Op. 9 No. 2"
                className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white"
              />
            </div>
            <div>
              <label className="block text-xs text-zinc-400">Project Type</label>
              <select
                value={newType}
                onChange={(e) => setNewType(e.target.value)}
                className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white"
              >
                {PROJECT_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t.replace(/_/g, ' ')}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div>
            <label className="block text-xs text-zinc-400">Description</label>
            <textarea
              rows={2}
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <button
            type="submit"
            disabled={creating}
            className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {creating ? 'Creating...' : 'Create Project'}
          </button>
        </form>
      )}

      {/* Search, Filter & Sort Toolbar */}
      <div className="flex flex-wrap gap-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
        <input
          type="search"
          value={search}
          onChange={(e) => {
            setPage(1);
            setSearch(e.target.value);
          }}
          placeholder="Search projects..."
          className="flex-1 min-w-[200px] rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-white"
        />
        <select
          value={statusFilter}
          onChange={(e) => {
            setPage(1);
            setStatusFilter(e.target.value);
          }}
          className="rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-white"
        >
          <option value="">Active &amp; Archived</option>
          <option value="ACTIVE">Active</option>
          <option value="ARCHIVED">Archived</option>
          <option value="DELETED">Deleted (Retention)</option>
        </select>
        <select
          value={typeFilter}
          onChange={(e) => {
            setPage(1);
            setTypeFilter(e.target.value);
          }}
          className="rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-white"
        >
          <option value="">All Types</option>
          {PROJECT_TYPES.map((t) => (
            <option key={t} value={t}>
              {t.replace(/_/g, ' ')}
            </option>
          ))}
        </select>
        <select
          value={sortBy}
          onChange={(e) => setSortBy(e.target.value as 'updatedAt' | 'createdAt' | 'title')}
          className="rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-white"
        >
          <option value="updatedAt">Sort: Recently Updated</option>
          <option value="createdAt">Sort: Newly Created</option>
          <option value="title">Sort: Name (A–Z)</option>
        </select>
      </div>

      {/* Loading Skeleton / Empty / Results */}
      {loading ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[1, 2, 3].map((n) => (
            <div key={n} className="h-32 animate-pulse rounded-xl border border-zinc-800 bg-zinc-900/50" />
          ))}
        </div>
      ) : projects.length === 0 ? (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-10 text-center">
          <p className="text-sm font-medium text-zinc-200">No projects found</p>
          <p className="mt-1 text-xs text-zinc-500">
            Adjust your filters or create your first piano transcription project.
          </p>
        </div>
      ) : (
        <div
          className={
            viewMode === 'grid' ? 'grid gap-4 sm:grid-cols-2 lg:grid-cols-3' : 'space-y-3'
          }
        >
          {projects.map((p) => (
            <Link
              key={p.id}
              href={`/workspaces/${workspaceId}/projects/${p.id}`}
              className="block rounded-xl border border-zinc-800 bg-zinc-900/50 p-5 hover:border-indigo-500/60 transition-colors"
            >
              <div className="flex items-start justify-between gap-2">
                <h3 className="font-semibold text-white">{p.name}</h3>
                <span className="rounded bg-zinc-800 px-2 py-0.5 text-[10px] text-zinc-300">
                  {p.status}
                </span>
              </div>
              <p className="mt-1 text-[11px] font-medium text-indigo-400">
                {p.projectType.replace(/_/g, ' ')}
              </p>
              {p.description && (
                <p className="mt-2 line-clamp-2 text-xs text-zinc-400">{p.description}</p>
              )}
              <p className="mt-3 text-[11px] text-zinc-500">
                Updated {new Date(p.updatedAt).toLocaleString()}
              </p>
            </Link>
          ))}
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-3 pt-2 text-xs">
          <button
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="rounded border border-zinc-700 px-3 py-1 text-zinc-300 disabled:opacity-40"
          >
            Previous
          </button>
          <span className="text-zinc-400">
            Page {page} of {totalPages}
          </span>
          <button
            disabled={page >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="rounded border border-zinc-700 px-3 py-1 text-zinc-300 disabled:opacity-40"
          >
            Next
          </button>
        </div>
      )}
    </div>
  );
}
