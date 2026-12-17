/**
 * Schema Version Migration Registry for Canonical Music IR.
 *
 * Enables safe, deterministic forward migrations between schema versions
 * (e.g., Phase 01 `1.0.0-draft` -> `1.0.0`, and extensible for future `1.0.0` -> `1.1.0` -> `2.0.0`)
 * while strictly rejecting unknown or unsupported future versions.
 */

import {
  DEFAULT_MUSIC_IR_PPQ,
  DEFAULT_TEMPO_BPM,
  DEFAULT_TIME_SIGNATURE_DENOMINATOR,
  DEFAULT_TIME_SIGNATURE_NUMERATOR,
  MUSIC_IR_SCHEMA_VERSION,
  type MusicIrScoreDocument,
} from './types.js';

export type MusicIrMigratorFn = (doc: Record<string, unknown>) => Record<string, unknown>;

export interface MusicIrMigrationStep {
  fromVersion: string;
  toVersion: string;
  migrate: MusicIrMigratorFn;
}

export class UnsupportedMusicIrSchemaVersionError extends Error {
  readonly code = 'UNSUPPORTED_SCHEMA_VERSION' as const;
  constructor(
    readonly foundVersion: string,
    readonly targetVersion: string,
  ) {
    super(
      `Unsupported Music IR schema version '${foundVersion}'; no migration path exists to '${targetVersion}'.`,
    );
    this.name = 'UnsupportedMusicIrSchemaVersionError';
  }
}

const DEFAULT_MIGRATIONS: MusicIrMigrationStep[] = [
  {
    fromVersion: '1.0.0-draft',
    toVersion: MUSIC_IR_SCHEMA_VERSION,
    migrate: (raw) => {
      const now = new Date().toISOString();
      return {
        score_id: typeof raw.score_id === 'string' ? raw.score_id : 'migrated_score',
        workspace_id: typeof raw.workspace_id === 'string' ? raw.workspace_id : 'migrated_ws',
        project_id: typeof raw.project_id === 'string' ? raw.project_id : 'migrated_project',
        title: typeof raw.title === 'string' ? raw.title : 'Untitled Score',
        schema_version: MUSIC_IR_SCHEMA_VERSION,
        revision_id: typeof raw.revision_id === 'string' ? raw.revision_id : null,
        parent_revision_id:
          typeof raw.parent_revision_id === 'string' ? raw.parent_revision_id : null,
        ppq: typeof raw.ppq === 'number' && Number.isInteger(raw.ppq) ? raw.ppq : DEFAULT_MUSIC_IR_PPQ,
        duration_ticks:
          typeof raw.duration_ticks === 'number' && Number.isInteger(raw.duration_ticks)
            ? raw.duration_ticks
            : 0,
        duration_seconds:
          typeof raw.duration_seconds === 'number' && Number.isFinite(raw.duration_seconds)
            ? raw.duration_seconds
            : 0,
        tempo_map: Array.isArray(raw.tempo_map)
          ? raw.tempo_map
          : [{ tick: 0, bpm: DEFAULT_TEMPO_BPM, source: 'migrated_default' }],
        time_signature_map: Array.isArray(raw.time_signature_map)
          ? raw.time_signature_map
          : [
              {
                tick: 0,
                numerator: DEFAULT_TIME_SIGNATURE_NUMERATOR,
                denominator: DEFAULT_TIME_SIGNATURE_DENOMINATOR,
              },
            ],
        key_signature_map: Array.isArray(raw.key_signature_map) ? raw.key_signature_map : [],
        tracks: Array.isArray(raw.tracks)
          ? raw.tracks
          : [
              {
                track_id: 'trk_piano_0',
                name: 'Piano',
                instrument_type: 'piano',
                instrument_program: 0,
                channel: 0,
                volume: 1.0,
                pan: 0.0,
                mute: false,
                solo: false,
                notes: [],
                control_events: [],
              },
            ],
        metadata:
          typeof raw.metadata === 'object' && raw.metadata !== null && !Array.isArray(raw.metadata)
            ? raw.metadata
            : {},
        source_provenance:
          typeof raw.source_provenance === 'object' &&
          raw.source_provenance !== null &&
          !Array.isArray(raw.source_provenance)
            ? raw.source_provenance
            : null,
        created_at: typeof raw.created_at === 'string' ? raw.created_at : now,
        updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : now,
      };
    },
  },
];

export interface MusicIrMigrationResult {
  document: Record<string, unknown>;
  migrated: boolean;
  appliedSteps: Array<{ from: string; to: string }>;
}

/**
 * Migrates a raw Music IR JSON object forward through registered schema migrations
 * until `targetVersion` is reached. Throws `UnsupportedMusicIrSchemaVersionError`
 * if the version is unknown or has no registered path.
 */
export function migrateMusicIrDocument(
  rawDoc: unknown,
  options?: {
    targetVersion?: string;
    customSteps?: readonly MusicIrMigrationStep[];
  },
): MusicIrMigrationResult {
  const targetVersion = options?.targetVersion ?? MUSIC_IR_SCHEMA_VERSION;
  if (typeof rawDoc !== 'object' || rawDoc === null || Array.isArray(rawDoc)) {
    throw new UnsupportedMusicIrSchemaVersionError('<non-object>', targetVersion);
  }
  const obj = rawDoc as Record<string, unknown>;
  const initialVersion =
    typeof obj.schema_version === 'string'
      ? obj.schema_version
      : typeof obj.schemaVersion === 'string'
        ? obj.schemaVersion
        : '';

  if (!initialVersion) {
    throw new UnsupportedMusicIrSchemaVersionError('<missing>', targetVersion);
  }

  if (initialVersion === targetVersion) {
    return { document: obj, migrated: false, appliedSteps: [] };
  }

  const allSteps = [...DEFAULT_MIGRATIONS, ...(options?.customSteps ?? [])];
  let current: Record<string, unknown> = { ...obj };
  let currentVersion = initialVersion;
  const appliedSteps: Array<{ from: string; to: string }> = [];
  const visited = new Set<string>([currentVersion]);

  while (currentVersion !== targetVersion) {
    const step = allSteps.find((s) => s.fromVersion === currentVersion);
    if (!step) {
      throw new UnsupportedMusicIrSchemaVersionError(initialVersion, targetVersion);
    }
    if (visited.has(step.toVersion)) {
      throw new Error(`Circular Music IR migration detected at version '${step.toVersion}'.`);
    }
    current = step.migrate(current);
    appliedSteps.push({ from: step.fromVersion, to: step.toVersion });
    currentVersion = step.toVersion;
    visited.add(currentVersion);
  }

  return {
    document: current,
    migrated: appliedSteps.length > 0,
    appliedSteps,
  };
}

export function isSupportedMusicIrVersion(version: string): version is MusicIrScoreDocument['schema_version'] {
  return version === MUSIC_IR_SCHEMA_VERSION;
}
