'use client';

import {
  HttpScoreRevisionPersistenceAdapter,
  type LoadedScoreEnvelope,
} from '@mis/piano-roll';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { PianoRollWorkspace } from '../../../../../../../features/piano-roll/PianoRollWorkspace';
import { apiRequest } from '../../../../../../../lib/api-client';

export default function ScorePianoRollPage() {
  const params = useParams<{ workspaceId: string; projectId: string; scoreId: string }>();
  const { workspaceId, projectId, scoreId } = params;

  const persistence = useMemo(() => new HttpScoreRevisionPersistenceAdapter(apiRequest), []);
  const [envelope, setEnvelope] = useState<LoadedScoreEnvelope | null>(null);
  const [headerOverride, setHeaderOverride] = useState<{
    revisionNumber: number;
    sourceType: string | null;
    title: string | null;
  } | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadScore = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [loaded, projRes] = await Promise.all([
        persistence.loadScore(workspaceId, scoreId),
        apiRequest<{ permissions: string[]; project: { status: string } }>(
          `/api/v1/workspaces/${workspaceId}/projects/${projectId}`,
        ),
      ]);
      setEnvelope(loaded);
      setHeaderOverride(null);
      setCanEdit(
        projRes.permissions.includes('project.update') && projRes.project.status === 'ACTIVE',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load score revision.');
    } finally {
      setLoading(false);
    }
  }, [persistence, workspaceId, projectId, scoreId]);

  useEffect(() => {
    void loadScore();
  }, [loadScore]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link
            href={`/workspaces/${workspaceId}/projects/${projectId}`}
            className="text-xs text-indigo-400 hover:underline"
          >
            &larr; Back to Project
          </Link>
          <h1 className="mt-1 text-xl font-semibold tracking-tight text-white">
            {headerOverride?.title ?? envelope?.title ?? 'Piano Roll Editor'}
          </h1>
          {envelope && (
            <p className="text-xs text-zinc-400" data-testid="score-header-meta">
              Canonical Music IR v{envelope.document.schema_version} • Revision #
              {headerOverride?.revisionNumber ?? envelope.currentRevision?.revisionNumber ?? envelope.version}
              {(headerOverride ? headerOverride.sourceType : envelope.document.source_provenance?.source_type)
                ? ` • Source: ${headerOverride ? headerOverride.sourceType : envelope.document.source_provenance?.source_type}`
                : ''}
            </p>
          )}
        </div>
      </div>

      {loading ? (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-12 text-center text-sm text-zinc-400">
          Loading verified Music IR revision...
        </div>
      ) : error || !envelope ? (
        <div className="space-y-3 rounded-xl border border-red-500/40 bg-red-950/40 p-6 text-sm text-red-200">
          <p>{error ?? 'Score not found.'}</p>
          <button
            type="button"
            onClick={() => void loadScore()}
            className="rounded-md border border-red-400/50 px-3 py-1.5 text-xs hover:bg-red-900/40"
          >
            Retry
          </button>
        </div>
      ) : (
        <PianoRollWorkspace
          key={`${envelope.scoreId}:${envelope.currentRevisionId}`}
          initialDocument={envelope.document}
          revisionId={envelope.currentRevisionId}
          version={envelope.version}
          readOnly={!canEdit}
          persistence={persistence}
          onReloadLatest={loadScore}
          onSaved={(info) =>
            setHeaderOverride((prev) => ({
              revisionNumber: info.revisionNumber,
              sourceType:
                info.sourceType !== undefined
                  ? info.sourceType
                  : (prev?.sourceType ?? envelope.document.source_provenance?.source_type ?? null),
              title: info.title ?? prev?.title ?? envelope.title,
            }))
          }
        />
      )}
    </div>
  );
}
