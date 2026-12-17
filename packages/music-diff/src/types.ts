/**
 * Core types for `@mis/music-diff` — UI-independent, deterministic Canonical Music IR v1.0.0
 * structural, note-level, and control-event diff engine.
 */

import type {
  MusicIrControlEventType,
  MusicIrKeyMode,
  MusicIrNoteEvent,
  MusicIrTrack,
} from '@mis/music-ir';

export type NoteMatchingMode = 'auto' | 'id_first' | 'musical_only';

export type NoteMatchMethod =
  | 'note_id'
  | 'exact_musical'
  | 'same_onset_musical'
  | 'tolerant_musical'
  | 'cross_track_exact';

export interface MusicDiffOptions {
  /** Matching strategy for pairing notes between base and compare (default 'auto'). */
  readonly matchingMode?: NoteMatchingMode;
  /** Maximum |Δonset| in base PPQ ticks for Stage 4 tolerant matching (default 16; 0 disables). */
  readonly onsetToleranceTicks?: number;
  /** Minimum overlap ratio [0..1] required for Stage 4 tolerant matching when durations differ (default 0.5). */
  readonly minOverlapRatio?: number;
  /** Pagination offset applied to each output change bucket and unified `changes` list (default 0). */
  readonly offset?: number;
  /** Maximum items returned per paginated bucket (default 500, max 10,000). */
  readonly limit?: number;
  /** Include actual unchanged note records in `unchanged.items` (default false — counts always exact). */
  readonly includeUnchangedItems?: boolean;
  /** Include compact viewport-indexed `overlay` notes for Visual Score Diff rendering (default true). */
  readonly includeOverlay?: boolean;
  /** Filter unified diff to a specific canonical track key / track_id (optional). */
  readonly trackId?: string;
}

export interface DiffPage<T> {
  readonly items: readonly T[];
  readonly totalCount: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly truncated: boolean;
}

export type NoteChangedField =
  | 'pitch'
  | 'onset'
  | 'duration'
  | 'velocity'
  | 'release_velocity'
  | 'track';

export interface NoteSnapshot {
  readonly noteId: string;
  readonly trackId: string;
  readonly pitchMidi: number;
  readonly onsetTicks: number;
  readonly durationTicks: number;
  readonly velocity: number | null;
  readonly releaseVelocity: number | null;
}

export interface DiffNoteAdded {
  readonly kind: 'added';
  readonly category: 'note';
  readonly id: string;
  readonly trackId: string;
  readonly canonicalTrackKey: string;
  readonly tick: number;
  readonly pitchMidi: number;
  readonly note: NoteSnapshot;
  readonly summary: string;
}

export interface DiffNoteRemoved {
  readonly kind: 'removed';
  readonly category: 'note';
  readonly id: string;
  readonly trackId: string;
  readonly canonicalTrackKey: string;
  readonly tick: number;
  readonly pitchMidi: number;
  readonly note: NoteSnapshot;
  readonly summary: string;
}

export interface DiffNoteModified {
  readonly kind: 'modified';
  readonly category: 'note';
  readonly id: string;
  readonly trackId: string;
  readonly baseTrackId: string;
  readonly canonicalTrackKey: string;
  readonly tick: number;
  readonly pitchMidi: number;
  readonly baseNote: NoteSnapshot;
  readonly compareNote: NoteSnapshot;
  readonly changedFields: readonly NoteChangedField[];
  readonly matchMethod: NoteMatchMethod;
  /** Matching certainty in [0, 1]. `1.0` for verified same-lineage `note_id` matches. */
  readonly matchConfidence: number;
  readonly summary: string;
}

export interface DiffNoteUnchanged {
  readonly baseNoteId: string;
  readonly compareNoteId: string;
  readonly trackId: string;
  readonly pitchMidi: number;
  readonly onsetTicks: number;
  readonly durationTicks: number;
  readonly matchMethod: NoteMatchMethod;
  readonly matchConfidence: number;
}

export interface DiffTrackChange {
  readonly kind: 'added' | 'removed' | 'modified';
  readonly category: 'track';
  readonly id: string;
  readonly tick: 0;
  readonly pitchMidi: null;
  readonly trackId: string;
  readonly baseTrackId: string | null;
  readonly compareTrackId: string | null;
  readonly name: string;
  readonly changes?: readonly {
    readonly field: 'name' | 'instrument_type' | 'instrument_program' | 'channel' | 'volume' | 'pan' | 'mute' | 'solo';
    readonly from: string | number | boolean;
    readonly to: string | number | boolean;
  }[];
  readonly summary: string;
}

export interface DiffTempoChange {
  readonly kind: 'added' | 'removed' | 'modified';
  readonly category: 'tempo';
  readonly id: string;
  readonly tick: number;
  readonly pitchMidi: null;
  readonly trackId: null;
  readonly fromBpm: number | null;
  readonly toBpm: number | null;
  readonly summary: string;
}

export interface DiffTimeSignatureChange {
  readonly kind: 'added' | 'removed' | 'modified';
  readonly category: 'time_signature';
  readonly id: string;
  readonly tick: number;
  readonly pitchMidi: null;
  readonly trackId: null;
  readonly from: { readonly numerator: number; readonly denominator: number } | null;
  readonly to: { readonly numerator: number; readonly denominator: number } | null;
  readonly summary: string;
}

export interface DiffKeySignatureChange {
  readonly kind: 'added' | 'removed' | 'modified';
  readonly category: 'key_signature';
  readonly id: string;
  readonly tick: number;
  readonly pitchMidi: null;
  readonly trackId: null;
  readonly from: { readonly fifths: number; readonly mode: MusicIrKeyMode } | null;
  readonly to: { readonly fifths: number; readonly mode: MusicIrKeyMode } | null;
  readonly summary: string;
}

export interface DiffControlEventChange {
  readonly kind: 'added' | 'removed' | 'modified';
  readonly category: 'control';
  readonly id: string;
  readonly tick: number;
  readonly pitchMidi: null;
  readonly trackId: string;
  readonly canonicalTrackKey: string;
  readonly controlType: MusicIrControlEventType;
  readonly controllerNumber: number | null;
  readonly fromTick: number | null;
  readonly toTick: number | null;
  readonly fromValue: number | null;
  readonly toValue: number | null;
  readonly summary: string;
}

export interface DiffMetadataChange {
  readonly kind: 'modified';
  readonly category: 'metadata';
  readonly id: string;
  readonly tick: 0;
  readonly pitchMidi: null;
  readonly trackId: null;
  readonly field: 'title' | 'copyright';
  readonly from: string | null;
  readonly to: string | null;
  readonly summary: string;
}

export interface DiffUnsupportedItem {
  readonly code: string;
  readonly path: string;
  readonly count: number;
  readonly message: string;
}

export type DiffEntry =
  | DiffNoteAdded
  | DiffNoteRemoved
  | DiffNoteModified
  | DiffTrackChange
  | DiffTempoChange
  | DiffTimeSignatureChange
  | DiffKeySignatureChange
  | DiffControlEventChange
  | DiffMetadataChange;

/**
 * Compact viewport-indexed overlay record for Canvas 2D Visual Score Diff rendering.
 * Sorted by `minStartTick ASC` paired with `prefixMaxEnd` for `O(log M + K)` culling.
 */
export interface DiffOverlayNote {
  readonly id: string;
  readonly kind: 'added' | 'removed' | 'modified';
  readonly trackId: string;
  readonly baseTrackId: string;
  readonly minStartTick: number;
  readonly maxEndTick: number;
  readonly pitchMidi: number;
  readonly onsetTicks: number;
  readonly durationTicks: number;
  readonly basePitchMidi: number | null;
  readonly baseOnsetTicks: number | null;
  readonly baseDurationTicks: number | null;
  readonly changedFields?: readonly NoteChangedField[];
}

export interface DiffOverlayIndex {
  readonly notes: readonly DiffOverlayNote[];
  readonly prefixMaxEnd: readonly number[];
  readonly totalChangedNotes: number;
}

export interface TrackMappingDiagnostic {
  readonly canonicalKey: string;
  readonly baseTrackId: string | null;
  readonly compareTrackId: string | null;
  readonly method: 'track_id' | 'channel_program_index' | 'unmatched_base' | 'unmatched_compare';
}

export interface DiffMatchingDiagnostics {
  readonly mode: NoteMatchingMode;
  readonly sameLineageDetected: boolean;
  readonly ppqBase: number;
  readonly ppqCompare: number;
  readonly ppqNormalized: boolean;
  readonly onsetToleranceTicks: number;
  readonly matchedById: number;
  readonly matchedExactMusical: number;
  readonly matchedSameOnset: number;
  readonly matchedTolerant: number;
  readonly matchedCrossTrack: number;
  readonly lowConfidenceMatches: number;
  readonly unmatchedBase: number;
  readonly unmatchedCompare: number;
  readonly trackMappings: readonly TrackMappingDiagnostic[];
}

export interface MusicDiffSummary {
  readonly hasChanges: boolean;
  readonly totalChanges: number;
  readonly notesAdded: number;
  readonly notesRemoved: number;
  readonly notesModified: number;
  readonly notesUnchanged: number;
  readonly pitchChanges: number;
  readonly onsetChanges: number;
  readonly durationChanges: number;
  readonly velocityChanges: number;
  readonly releaseVelocityChanges: number;
  readonly noteTrackChanges: number;
  readonly tracksAdded: number;
  readonly tracksRemoved: number;
  readonly tracksModified: number;
  readonly tracksRenamed: number;
  readonly trackInstrumentChanges: number;
  readonly tempoChanges: number;
  readonly timeSignatureChanges: number;
  readonly keySignatureChanges: number;
  readonly controlEventsAdded: number;
  readonly controlEventsRemoved: number;
  readonly controlEventsModified: number;
  readonly cc64Changes: number;
  readonly metadataChanges: number;
  readonly unsupportedCount: number;
}

export interface MusicDiffResult {
  readonly baseRevisionId: string | null;
  readonly compareRevisionId: string | null;
  readonly ppq: number;
  readonly summary: MusicDiffSummary;
  readonly added: DiffPage<DiffEntry>;
  readonly removed: DiffPage<DiffEntry>;
  readonly modified: DiffPage<DiffEntry>;
  readonly unchanged: DiffPage<DiffNoteUnchanged>;
  readonly unsupported: readonly DiffUnsupportedItem[];
  /** Unified tick-sorted paginated list of all added/removed/modified entries for UI navigation. */
  readonly changes: DiffPage<DiffEntry>;
  readonly matchingDiagnostics: DiffMatchingDiagnostics;
  readonly overlay: DiffOverlayIndex;
  readonly durationMs: number;
}

export interface IndexedNoteInternal {
  readonly index: number;
  readonly trackId: string;
  readonly canonicalTrackKey: string;
  readonly note: MusicIrNoteEvent;
  readonly onsetTicks: number;
  readonly durationTicks: number;
  readonly endTicks: number;
}

export interface TrackPairInternal {
  readonly canonicalKey: string;
  readonly baseTrack: MusicIrTrack | null;
  readonly compareTrack: MusicIrTrack | null;
  readonly method: TrackMappingDiagnostic['method'];
}
