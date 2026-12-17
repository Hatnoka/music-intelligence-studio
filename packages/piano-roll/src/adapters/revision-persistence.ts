/**
 * Score Revision Persistence Adapter (`ScoreRevisionPersistencePort`).
 *
 * Aligns 1:1 with the existing Phase 05.4 NestJS `ScoresController` API:
 * - `GET  /api/v1/workspaces/:workspaceId/scores/:scoreId`
 * - `POST /api/v1/workspaces/:workspaceId/scores/:scoreId/revisions`
 *   Body: `{ expectedParentRevisionId, expectedVersion, document, source: 'USER_EDIT', changeSummary }`
 *
 * Guarantees:
 * - Zero new backend database tables or endpoints required.
 * - Strict optimistic concurrency (`expectedParentRevisionId` + `expectedVersion`).
 * - Typed `OptimisticConcurrencyConflictError` (HTTP 409) so unsaved edits are NEVER lost on conflict.
 * - Undo/Redo never modifies persisted revisions; persistence happens only on explicit `saveRevision()`.
 */

import { validateMusicIr, type MusicIrScoreDocument } from '@mis/music-ir';

export interface PersistedRevisionSummary {
  readonly id: string;
  readonly revisionNumber: number;
  readonly parentRevisionId: string | null;
  readonly parentRevisionNumber?: number | null;
  readonly restoredFromRevisionId?: string | null;
  readonly restoredFromRevisionNumber?: number | null;
  readonly authorUserId?: string | null;
  readonly authorDisplayName?: string | null;
  readonly source: string;
  readonly documentSourceType?: string | null;
  readonly irSchemaVersion: string;
  readonly trackCount?: number;
  readonly noteCount: number;
  readonly ppq?: number;
  readonly durationTicks: number;
  readonly initialTempoBpm?: number | null;
  readonly initialTimeSignature?: { readonly numerator: number; readonly denominator: number } | null;
  readonly isCurrent?: boolean;
  readonly storageMode?: string;
  readonly snapshotByteSize?: number;
  readonly changeSummary: string | null;
  readonly createdAt: string;
}

export interface RevisionHistoryPage {
  readonly scoreId: string;
  readonly currentRevisionId: string | null;
  readonly version: number;
  readonly totalCount: number;
  readonly limit: number;
  readonly order: 'asc' | 'desc';
  readonly hasMore: boolean;
  readonly nextCursor: number | null;
  readonly revisions: readonly PersistedRevisionSummary[];
}

export interface LoadedRevisionDetail {
  readonly revision: PersistedRevisionSummary;
  readonly document: MusicIrScoreDocument;
}

export interface RestoreRevisionRequest {
  readonly workspaceId: string;
  readonly scoreId: string;
  readonly targetRevisionId: string;
  readonly expectedParentRevisionId: string;
  readonly expectedVersion: number;
  readonly changeSummary?: string;
}

export interface LoadedScoreEnvelope {
  readonly scoreId: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly title: string;
  readonly currentRevisionId: string;
  readonly version: number;
  readonly currentRevision: PersistedRevisionSummary | null;
  readonly document: MusicIrScoreDocument;
}

export interface SaveRevisionRequest {
  readonly workspaceId: string;
  readonly scoreId: string;
  readonly expectedParentRevisionId: string;
  readonly expectedVersion: number;
  readonly document: MusicIrScoreDocument;
  readonly changeSummary?: string;
}

export interface SaveRevisionResponse {
  readonly scoreId: string;
  readonly version: number;
  readonly revision: PersistedRevisionSummary;
  readonly document: MusicIrScoreDocument;
}

export class OptimisticConcurrencyConflictError extends Error {
  readonly code = 'OPTIMISTIC_CONCURRENCY_CONFLICT' as const;
  constructor(
    message: string,
    readonly expectedParentRevisionId: string,
    readonly currentRevisionId: string | null,
    readonly currentVersion: number | null,
  ) {
    super(message);
    this.name = 'OptimisticConcurrencyConflictError';
  }
}

export class RevisionPersistenceError extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: string,
    message: string,
  ) {
    super(message);
    this.name = 'RevisionPersistenceError';
  }
}

export interface ScoreRevisionPersistencePort {
  loadScore(workspaceId: string, scoreId: string): Promise<LoadedScoreEnvelope>;
  saveRevision(request: SaveRevisionRequest): Promise<SaveRevisionResponse>;
  listRevisions?(
    workspaceId: string,
    scoreId: string,
    query?: { readonly limit?: number; readonly beforeRevisionNumber?: number; readonly order?: 'asc' | 'desc' },
  ): Promise<RevisionHistoryPage>;
  getRevision?(workspaceId: string, scoreId: string, revisionId: string): Promise<LoadedRevisionDetail>;
  restoreRevision?(request: RestoreRevisionRequest): Promise<SaveRevisionResponse>;
}

export type HttpJsonRequestFn = <T>(
  path: string,
  options?: { method?: 'GET' | 'POST'; body?: unknown },
) => Promise<T>;

export class HttpScoreRevisionPersistenceAdapter implements ScoreRevisionPersistencePort {
  constructor(private readonly request: HttpJsonRequestFn) {}

  async loadScore(workspaceId: string, scoreId: string): Promise<LoadedScoreEnvelope> {
    const res = await this.request<{
      score: {
        id: string;
        workspaceId: string;
        projectId: string;
        title: string;
        currentRevisionId: string | null;
        version: number;
      };
      currentRevision: PersistedRevisionSummary | null;
      document: MusicIrScoreDocument | null;
    }>(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/scores/${encodeURIComponent(scoreId)}`);

    if (!res.document || !res.score.currentRevisionId) {
      throw new RevisionPersistenceError(
        404,
        'SCORE_DOCUMENT_UNAVAILABLE',
        'Score has no persisted Music IR revision yet.',
      );
    }

    return {
      scoreId: res.score.id,
      workspaceId: res.score.workspaceId,
      projectId: res.score.projectId,
      title: res.score.title,
      currentRevisionId: res.score.currentRevisionId,
      version: res.score.version,
      currentRevision: res.currentRevision,
      document: res.document,
    };
  }

  async saveRevision(req: SaveRevisionRequest): Promise<SaveRevisionResponse> {
    // Client-side pre-flight validation (backend still authoritatively re-validates all 3 layers!)
    const check = validateMusicIr(req.document);
    if (!check.valid) {
      throw new RevisionPersistenceError(
        400,
        'MUSIC_IR_VALIDATION_FAILED',
        `Cannot save invalid Music IR (${check.issues[0]?.message ?? 'validation failed'}).`,
      );
    }

    try {
      return await this.request<SaveRevisionResponse>(
        `/api/v1/workspaces/${encodeURIComponent(req.workspaceId)}/scores/${encodeURIComponent(req.scoreId)}/revisions`,
        {
          method: 'POST',
          body: {
            expectedParentRevisionId: req.expectedParentRevisionId,
            expectedVersion: req.expectedVersion,
            document: req.document,
            source: 'USER_EDIT',
            changeSummary: req.changeSummary ?? 'Edited notes in Piano Roll',
          },
        },
      );
    } catch (err) {
      const maybe = err as {
        status?: number;
        errorCode?: string;
        message?: string;
        details?: { currentRevisionId?: string | null; currentVersion?: number | null };
      };
      if (maybe.status === 409 || maybe.errorCode === 'OPTIMISTIC_CONCURRENCY_CONFLICT') {
        throw new OptimisticConcurrencyConflictError(
          maybe.message ?? 'Score was modified elsewhere. Reload the latest revision before saving.',
          req.expectedParentRevisionId,
          maybe.details?.currentRevisionId ?? null,
          maybe.details?.currentVersion ?? null,
        );
      }
      throw new RevisionPersistenceError(
        maybe.status ?? 500,
        maybe.errorCode ?? 'SAVE_REVISION_FAILED',
        maybe.message ?? 'Failed to save score revision.',
      );
    }
  }

  async listRevisions(
    workspaceId: string,
    scoreId: string,
    query?: { readonly limit?: number; readonly beforeRevisionNumber?: number; readonly order?: 'asc' | 'desc' },
  ): Promise<RevisionHistoryPage> {
    const params = new URLSearchParams();
    if (query?.limit !== undefined) params.set('limit', String(query.limit));
    if (query?.beforeRevisionNumber !== undefined) {
      params.set('beforeRevisionNumber', String(query.beforeRevisionNumber));
    }
    if (query?.order) params.set('order', query.order);
    const qs = params.toString();
    return this.request<RevisionHistoryPage>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/scores/${encodeURIComponent(scoreId)}/revisions${qs ? `?${qs}` : ''}`,
    );
  }

  async getRevision(
    workspaceId: string,
    scoreId: string,
    revisionId: string,
  ): Promise<LoadedRevisionDetail> {
    return this.request<LoadedRevisionDetail>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/scores/${encodeURIComponent(scoreId)}/revisions/${encodeURIComponent(revisionId)}`,
    );
  }

  async restoreRevision(req: RestoreRevisionRequest): Promise<SaveRevisionResponse> {
    try {
      return await this.request<SaveRevisionResponse>(
        `/api/v1/workspaces/${encodeURIComponent(req.workspaceId)}/scores/${encodeURIComponent(req.scoreId)}/revisions/${encodeURIComponent(req.targetRevisionId)}/restore`,
        {
          method: 'POST',
          body: {
            expectedParentRevisionId: req.expectedParentRevisionId,
            expectedVersion: req.expectedVersion,
            changeSummary: req.changeSummary,
          },
        },
      );
    } catch (err) {
      const maybe = err as {
        status?: number;
        errorCode?: string;
        message?: string;
        details?: { currentRevisionId?: string | null; currentVersion?: number | null };
      };
      if (maybe.status === 409 && maybe.errorCode === 'OPTIMISTIC_CONCURRENCY_CONFLICT') {
        throw new OptimisticConcurrencyConflictError(
          maybe.message ?? 'Score was modified concurrently while restoring. Reload and retry.',
          req.expectedParentRevisionId,
          maybe.details?.currentRevisionId ?? null,
          maybe.details?.currentVersion ?? null,
        );
      }
      throw new RevisionPersistenceError(
        maybe.status ?? 500,
        maybe.errorCode ?? 'RESTORE_REVISION_FAILED',
        maybe.message ?? 'Failed to restore score revision.',
      );
    }
  }
}
