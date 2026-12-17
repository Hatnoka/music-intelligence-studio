/**
 * Browser-Only Demo Persistence Adapter (`ScoreRevisionPersistencePort`).
 *
 * - Runs 100% locally in the visitor's browser (zero `fetch`, zero backend API, zero uploads).
 * - Preserves immutable revision semantics, 3-layer Music IR v1.0.0 validation,
 *   derived-second synchronization, and strict optimistic concurrency (`expectedParentRevisionId`
 *   + `expectedVersion`).
 * - Stores demo state in memory and mirrors snapshots to `localStorage` when available and within
 *   a safe byte ceiling; gracefully falls back to memory-only if `localStorage` is blocked or full.
 */

import {
  synchronizeDerivedSeconds,
  validateMusicIr,
  type MusicIrScoreDocument,
} from '@mis/music-ir';
import {
  OptimisticConcurrencyConflictError,
  RevisionPersistenceError,
  type LoadedRevisionDetail,
  type LoadedScoreEnvelope,
  type PersistedRevisionSummary,
  type RestoreRevisionRequest,
  type RevisionHistoryPage,
  type SaveRevisionRequest,
  type SaveRevisionResponse,
  type ScoreRevisionPersistencePort,
} from '@mis/piano-roll';
import {
  DEMO_PROJECT_ID,
  DEMO_WORKSPACE_ID,
  buildRevisionSummary,
  createBlankDemoScoreRecord,
  createBuiltinDemoScores,
  type DemoRevisionRecord,
  type DemoScoreRecord,
} from './demo-seed';

export const DEMO_STORAGE_KEY = 'mis.public-demo.scores.v1';
const DEMO_STORAGE_MAX_BYTES = 2_500_000; // ~2.5 MiB safety cap for localStorage
const MAX_CUSTOM_SCORES = 12;

export interface DemoScoreCardInfo {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly description: string;
  readonly difficulty: DemoScoreRecord['difficulty'];
  readonly keyLabel: string;
  readonly tempoBpm: number;
  readonly meterLabel: string;
  readonly isBuiltin: boolean;
  readonly trackCount: number;
  readonly noteCount: number;
  readonly cc64Count: number;
  readonly revisionCount: number;
  readonly version: number;
  readonly updatedAt: string;
}

interface SerializedDemoState {
  readonly schemaVersion: 1;
  readonly scores: DemoScoreRecord[];
}

let fallbackCounter = 0;

function cloneValue<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function generateId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  fallbackCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${fallbackCounter.toString(36)}`;
}

function slugifyScoreId(title: string, existing: ReadonlySet<string>): string {
  const base =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'custom-score';
  let candidate = `custom-${base}`;
  let idx = 2;
  while (existing.has(candidate)) {
    candidate = `custom-${base}-${idx}`;
    idx += 1;
  }
  return candidate;
}

function keyLabelFromDoc(doc: MusicIrScoreDocument, fallback: string): string {
  const ks = doc.key_signature_map[0];
  if (!ks) return fallback;
  const majorNames: Record<number, string> = {
    [-7]: 'Cb',
    [-6]: 'Gb',
    [-5]: 'Db',
    [-4]: 'Ab',
    [-3]: 'Eb',
    [-2]: 'Bb',
    [-1]: 'F',
    0: 'C',
    1: 'G',
    2: 'D',
    3: 'A',
    4: 'E',
    5: 'B',
    6: 'F#',
    7: 'C#',
  };
  const minorNames: Record<number, string> = {
    [-7]: 'Ab',
    [-6]: 'Eb',
    [-5]: 'Bb',
    [-4]: 'F',
    [-3]: 'C',
    [-2]: 'G',
    [-1]: 'D',
    0: 'A',
    1: 'E',
    2: 'B',
    3: 'F#',
    4: 'C#',
    5: 'G#',
    6: 'D#',
    7: 'A#',
  };
  const tonic = ks.mode === 'minor' ? minorNames[ks.fifths] : majorNames[ks.fifths];
  return tonic ? `${tonic} ${ks.mode}` : fallback;
}

function isValidStoredState(parsed: unknown): parsed is SerializedDemoState {
  if (typeof parsed !== 'object' || parsed === null) return false;
  const rec = parsed as Record<string, unknown>;
  if (rec.schemaVersion !== 1 || !Array.isArray(rec.scores) || rec.scores.length === 0) {
    return false;
  }
  return rec.scores.every((item) => {
    if (typeof item !== 'object' || item === null) return false;
    const s = item as Record<string, unknown>;
    return (
      typeof s.id === 'string' &&
      typeof s.title === 'string' &&
      typeof s.currentRevisionId === 'string' &&
      typeof s.version === 'number' &&
      Array.isArray(s.revisions) &&
      s.revisions.length > 0
    );
  });
}

export class DemoScorePersistenceAdapter implements ScoreRevisionPersistencePort {
  private readonly scores = new Map<string, DemoScoreRecord>();
  private hydratedFromStorage = false;
  private storageWarning: string | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly useLocalStorage = true) {
    this.seedDefaults();
  }

  private seedDefaults(): void {
    this.scores.clear();
    for (const record of createBuiltinDemoScores()) {
      this.scores.set(record.id, record);
    }
  }

  private ensureHydrated(): void {
    if (this.hydratedFromStorage) return;
    this.hydratedFromStorage = true;
    if (!this.useLocalStorage || typeof window === 'undefined') return;
    try {
      const raw = window.localStorage.getItem(DEMO_STORAGE_KEY);
      if (!raw) return;
      if (new TextEncoder().encode(raw).byteLength > DEMO_STORAGE_MAX_BYTES) {
        return;
      }
      const parsed: unknown = JSON.parse(raw);
      if (!isValidStoredState(parsed)) return;

      const next = new Map<string, DemoScoreRecord>();
      for (const record of parsed.scores) {
        next.set(record.id, record);
      }
      // Guarantee every built-in demo score still exists even after schema updates
      for (const builtin of createBuiltinDemoScores()) {
        if (!next.has(builtin.id)) {
          next.set(builtin.id, builtin);
        }
      }
      this.scores.clear();
      for (const [id, rec] of next) {
        this.scores.set(id, rec);
      }
    } catch {
      // Ignore corrupt or restricted storage; keep fresh in-memory seed scores
      this.seedDefaults();
    }
  }

  private persistToStorage(): void {
    if (!this.useLocalStorage || typeof window === 'undefined') return;
    try {
      const payload: SerializedDemoState = {
        schemaVersion: 1,
        scores: [...this.scores.values()],
      };
      const serialized = JSON.stringify(payload);
      if (new TextEncoder().encode(serialized).byteLength > DEMO_STORAGE_MAX_BYTES) {
        this.storageWarning =
          'Demo state exceeds browser storage limit (~2.5 MiB). Newer edits stay in memory for this tab only.';
        return;
      }
      window.localStorage.setItem(DEMO_STORAGE_KEY, serialized);
      this.storageWarning = null;
    } catch {
      this.storageWarning =
        'Browser storage is unavailable or full. Newer edits stay in memory for this tab only.';
    }
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getStorageWarning(): string | null {
    return this.storageWarning;
  }

  hydrate(): void {
    this.ensureHydrated();
  }

  listScores(options?: { readonly includeStorage?: boolean }): DemoScoreCardInfo[] {
    if (options?.includeStorage !== false && this.hydratedFromStorage) {
      this.ensureHydrated();
    }
    return [...this.scores.values()].map((score) => {
      const head =
        score.revisions.find((r) => r.summary.id === score.currentRevisionId) ??
        score.revisions[score.revisions.length - 1]!;
      const doc = head.document;
      const noteCount = doc.tracks.reduce((sum, t) => sum + t.notes.length, 0);
      const cc64Count = doc.tracks.reduce(
        (sum, t) => sum + t.control_events.filter((e) => e.type === 'sustain_pedal').length,
        0,
      );
      const ts = doc.time_signature_map[0];
      return {
        id: score.id,
        title: score.title,
        subtitle: score.subtitle,
        description: score.description,
        difficulty: score.difficulty,
        keyLabel: keyLabelFromDoc(doc, score.keyLabel),
        tempoBpm: doc.tempo_map[0]?.bpm ?? score.tempoBpm,
        meterLabel: ts ? `${ts.numerator}/${ts.denominator}` : score.meterLabel,
        isBuiltin: score.isBuiltin,
        trackCount: doc.tracks.length,
        noteCount,
        cc64Count,
        revisionCount: score.revisions.length,
        version: score.version,
        updatedAt: score.updatedAt,
      };
    });
  }

  createBlankScore(rawTitle: string): DemoScoreCardInfo {
    this.ensureHydrated();
    const title = rawTitle.trim().slice(0, 120);
    if (!title) {
      throw new RevisionPersistenceError(400, 'INVALID_TITLE', 'Score title cannot be empty.');
    }
    const customCount = [...this.scores.values()].filter((s) => !s.isBuiltin).length;
    if (customCount >= MAX_CUSTOM_SCORES) {
      throw new RevisionPersistenceError(
        400,
        'DEMO_SCORE_LIMIT_REACHED',
        `Public Demo allows up to ${MAX_CUSTOM_SCORES} custom scores. Reset demo data to create more.`,
      );
    }
    const id = slugifyScoreId(title, new Set(this.scores.keys()));
    const record = createBlankDemoScoreRecord(id, title, false);
    this.scores.set(id, record);
    this.persistToStorage();
    this.notify();
    return this.listScores().find((s) => s.id === id)!;
  }

  resetScore(scoreId: string): boolean {
    this.ensureHydrated();
    const builtin = createBuiltinDemoScores().find((s) => s.id === scoreId);
    if (builtin) {
      this.scores.set(scoreId, builtin);
      this.persistToStorage();
      this.notify();
      return true;
    }
    const existing = this.scores.get(scoreId);
    if (!existing) return false;
    const fresh = createBlankDemoScoreRecord(scoreId, existing.title, false);
    this.scores.set(scoreId, fresh);
    this.persistToStorage();
    this.notify();
    return true;
  }

  resetAllScores(): void {
    this.hydratedFromStorage = true;
    this.seedDefaults();
    this.storageWarning = null;
    if (this.useLocalStorage && typeof window !== 'undefined') {
      try {
        window.localStorage.removeItem(DEMO_STORAGE_KEY);
      } catch {
        // Ignore storage errors
      }
    }
    this.notify();
  }

  private getScoreOrThrow(scoreId: string): DemoScoreRecord {
    this.ensureHydrated();
    const score = this.scores.get(scoreId);
    if (!score) {
      throw new RevisionPersistenceError(
        404,
        'DEMO_SCORE_NOT_FOUND',
        `Demo score '${scoreId}' was not found in this browser sandbox.`,
      );
    }
    return score;
  }

  async loadScore(_workspaceId: string, scoreId: string): Promise<LoadedScoreEnvelope> {
    const score = this.getScoreOrThrow(scoreId);
    const head =
      score.revisions.find((r) => r.summary.id === score.currentRevisionId) ??
      score.revisions[score.revisions.length - 1];
    if (!head) {
      throw new RevisionPersistenceError(
        404,
        'SCORE_DOCUMENT_UNAVAILABLE',
        'Demo score has no revisions available.',
      );
    }
    return {
      scoreId: score.id,
      workspaceId: DEMO_WORKSPACE_ID,
      projectId: DEMO_PROJECT_ID,
      title: score.title,
      currentRevisionId: head.summary.id,
      version: score.version,
      currentRevision: cloneValue(head.summary),
      document: cloneValue(head.document),
    };
  }

  async saveRevision(req: SaveRevisionRequest): Promise<SaveRevisionResponse> {
    const score = this.getScoreOrThrow(req.scoreId);

    if (
      req.expectedParentRevisionId !== score.currentRevisionId ||
      req.expectedVersion !== score.version
    ) {
      throw new OptimisticConcurrencyConflictError(
        'Score was updated to a newer local revision. Reload the latest revision before saving.',
        req.expectedParentRevisionId,
        score.currentRevisionId,
        score.version,
      );
    }

    const now = new Date().toISOString();
    const parentRecord = score.revisions.find((r) => r.summary.id === score.currentRevisionId);
    const nextRevisionNumber = (score.revisions[score.revisions.length - 1]?.summary.revisionNumber ?? 0) + 1;
    const nextVersion = score.version + 1;
    const nextRevId = generateId(`rev-${score.id.slice(0, 12)}`);

    const normalizedDoc = synchronizeDerivedSeconds({
      ...cloneValue(req.document),
      workspace_id: DEMO_WORKSPACE_ID,
      project_id: DEMO_PROJECT_ID,
      score_id: score.id,
      revision_id: nextRevId,
      parent_revision_id: score.currentRevisionId,
      updated_at: now,
    });

    const validation = validateMusicIr(normalizedDoc, {
      expectedWorkspaceId: DEMO_WORKSPACE_ID,
      expectedProjectId: DEMO_PROJECT_ID,
      expectedScoreId: score.id,
    });
    if (!validation.valid) {
      throw new RevisionPersistenceError(
        400,
        'MUSIC_IR_VALIDATION_FAILED',
        `Cannot save invalid Music IR (${validation.issues[0]?.message ?? 'validation failed'}).`,
      );
    }

    const summary = buildRevisionSummary({
      id: nextRevId,
      revisionNumber: nextRevisionNumber,
      parentRevisionId: score.currentRevisionId,
      parentRevisionNumber: parentRecord?.summary.revisionNumber ?? null,
      authorDisplayName: 'Demo Visitor (Local)',
      source: 'USER_EDIT',
      changeSummary: req.changeSummary?.trim() || 'Edited notes in Piano Roll (local demo)',
      createdAt: now,
      isCurrent: true,
      document: normalizedDoc,
    });

    const updatedRevisions: DemoRevisionRecord[] = [
      ...score.revisions.map((r) => ({
        summary: { ...r.summary, isCurrent: false },
        document: r.document,
      })),
      { summary, document: normalizedDoc },
    ];

    const updatedScore: DemoScoreRecord = {
      ...score,
      title: normalizedDoc.title.trim() || score.title,
      version: nextVersion,
      currentRevisionId: nextRevId,
      updatedAt: now,
      revisions: updatedRevisions,
    };
    this.scores.set(score.id, updatedScore);
    this.persistToStorage();
    this.notify();

    return {
      scoreId: score.id,
      version: nextVersion,
      revision: cloneValue(summary),
      document: cloneValue(normalizedDoc),
    };
  }

  async listRevisions(
    _workspaceId: string,
    scoreId: string,
    query?: {
      readonly limit?: number;
      readonly beforeRevisionNumber?: number;
      readonly order?: 'asc' | 'desc';
    },
  ): Promise<RevisionHistoryPage> {
    const score = this.getScoreOrThrow(scoreId);
    const limit = Math.max(1, Math.min(100, query?.limit ?? 25));
    const order = query?.order ?? 'desc';

    let items: PersistedRevisionSummary[] = score.revisions.map((r) =>
      cloneValue({
        ...r.summary,
        isCurrent: r.summary.id === score.currentRevisionId,
      }),
    );

    if (query?.beforeRevisionNumber !== undefined) {
      items = items.filter((r) => r.revisionNumber < query.beforeRevisionNumber!);
    }

    items.sort((a, b) =>
      order === 'asc'
        ? a.revisionNumber - b.revisionNumber
        : b.revisionNumber - a.revisionNumber,
    );

    const hasMore = items.length > limit;
    const pageItems = items.slice(0, limit);
    const nextCursor =
      hasMore && pageItems.length > 0
        ? pageItems[pageItems.length - 1]!.revisionNumber
        : null;

    return {
      scoreId: score.id,
      currentRevisionId: score.currentRevisionId,
      version: score.version,
      totalCount: score.revisions.length,
      limit,
      order,
      hasMore,
      nextCursor,
      revisions: pageItems,
    };
  }

  async getRevision(
    _workspaceId: string,
    scoreId: string,
    revisionId: string,
  ): Promise<LoadedRevisionDetail> {
    const score = this.getScoreOrThrow(scoreId);
    const found = score.revisions.find((r) => r.summary.id === revisionId);
    if (!found) {
      throw new RevisionPersistenceError(
        404,
        'REVISION_NOT_FOUND',
        `Revision '${revisionId}' was not found for this demo score.`,
      );
    }
    return {
      revision: cloneValue({
        ...found.summary,
        isCurrent: found.summary.id === score.currentRevisionId,
      }),
      document: cloneValue(found.document),
    };
  }

  async restoreRevision(req: RestoreRevisionRequest): Promise<SaveRevisionResponse> {
    const score = this.getScoreOrThrow(req.scoreId);

    if (
      req.expectedParentRevisionId !== score.currentRevisionId ||
      req.expectedVersion !== score.version
    ) {
      throw new OptimisticConcurrencyConflictError(
        'Score was modified while restoring. Reload the latest revision and retry.',
        req.expectedParentRevisionId,
        score.currentRevisionId,
        score.version,
      );
    }

    const target = score.revisions.find((r) => r.summary.id === req.targetRevisionId);
    if (!target) {
      throw new RevisionPersistenceError(
        404,
        'REVISION_NOT_FOUND',
        `Target revision '${req.targetRevisionId}' was not found.`,
      );
    }

    const now = new Date().toISOString();
    const parentRecord = score.revisions.find((r) => r.summary.id === score.currentRevisionId);
    const nextRevisionNumber = (score.revisions[score.revisions.length - 1]?.summary.revisionNumber ?? 0) + 1;
    const nextVersion = score.version + 1;
    const nextRevId = generateId(`rev-${score.id.slice(0, 12)}`);

    const restoredDoc = synchronizeDerivedSeconds({
      ...cloneValue(target.document),
      workspace_id: DEMO_WORKSPACE_ID,
      project_id: DEMO_PROJECT_ID,
      score_id: score.id,
      revision_id: nextRevId,
      parent_revision_id: score.currentRevisionId,
      updated_at: now,
    });

    const summary = buildRevisionSummary({
      id: nextRevId,
      revisionNumber: nextRevisionNumber,
      parentRevisionId: score.currentRevisionId,
      parentRevisionNumber: parentRecord?.summary.revisionNumber ?? null,
      restoredFromRevisionId: target.summary.id,
      restoredFromRevisionNumber: target.summary.revisionNumber,
      authorDisplayName: 'Demo Visitor (Local)',
      source: 'RESTORE',
      changeSummary:
        req.changeSummary?.trim() || `Restored from revision #${target.summary.revisionNumber}`,
      createdAt: now,
      isCurrent: true,
      document: restoredDoc,
    });

    const updatedRevisions: DemoRevisionRecord[] = [
      ...score.revisions.map((r) => ({
        summary: { ...r.summary, isCurrent: false },
        document: r.document,
      })),
      { summary, document: restoredDoc },
    ];

    const updatedScore: DemoScoreRecord = {
      ...score,
      title: restoredDoc.title.trim() || score.title,
      version: nextVersion,
      currentRevisionId: nextRevId,
      updatedAt: now,
      revisions: updatedRevisions,
    };
    this.scores.set(score.id, updatedScore);
    this.persistToStorage();
    this.notify();

    return {
      scoreId: score.id,
      version: nextVersion,
      revision: cloneValue(summary),
      document: cloneValue(restoredDoc),
    };
  }
}

let sharedAdapter: DemoScorePersistenceAdapter | null = null;

export function getDemoPersistenceAdapter(): DemoScorePersistenceAdapter {
  if (!sharedAdapter) {
    sharedAdapter = new DemoScorePersistenceAdapter(true);
  }
  return sharedAdapter;
}
