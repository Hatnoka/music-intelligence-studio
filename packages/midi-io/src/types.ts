/**
 * Core types for `@mis/midi-io` — Standard MIDI File (SMF 0/1) parser, encoder,
 * import/export pipeline, security limits, and structured fidelity reporting.
 *
 * Strictly UI-independent and zero-external-dependency (depends only on `@mis/music-ir`).
 * Internal SMF AST types exist strictly as transient conversion structures during
 * parsing/encoding and NEVER act as a second canonical music data model.
 */

import type {
  MusicIrInstrumentType,
  MusicIrKeyMode,
  MusicIrScoreDocument,
  MusicIrValidationIssue,
} from '@mis/music-ir';

export type SmfFormat = 0 | 1;

export type MidiFidelityCategory =
  | 'preserved'
  | 'converted'
  | 'unsupported'
  | 'dropped'
  | 'defaulted';

export type MidiFidelitySeverity = 'info' | 'warning';

export interface MidiFidelityEntry {
  readonly category: MidiFidelityCategory;
  readonly eventType: string;
  readonly count: number;
  readonly reason: string;
  readonly severity: MidiFidelitySeverity;
}

export interface MidiFidelityTotals {
  readonly preserved: number;
  readonly converted: number;
  readonly unsupported: number;
  readonly dropped: number;
  readonly defaulted: number;
}

export interface MidiFidelityReport {
  readonly direction: 'import' | 'export';
  readonly lossless: boolean;
  readonly hasDataLossRisk: boolean;
  readonly totals: MidiFidelityTotals;
  readonly entries: readonly MidiFidelityEntry[];
  readonly warnings: readonly string[];
  readonly summaryByCategory: {
    readonly preserved: readonly MidiFidelityEntry[];
    readonly converted: readonly MidiFidelityEntry[];
    readonly unsupported: readonly MidiFidelityEntry[];
    readonly dropped: readonly MidiFidelityEntry[];
    readonly defaulted: readonly MidiFidelityEntry[];
  };
}

export interface MidiLimits {
  /** Maximum raw SMF byte size accepted for parsing (default 4 MiB). */
  readonly maxFileBytes: number;
  /** Maximum allowed MThd chunk body length in bytes (default 64 KiB). */
  readonly maxHeaderLength: number;
  /** Maximum SMF track chunks and resulting Music IR tracks (default 64). */
  readonly maxTracks: number;
  /** Maximum total RIFF/SMF chunks (MTrk + unknown) to guard against junk-chunk DoS (default 256). */
  readonly maxChunks: number;
  /** Maximum MIDI events permitted in a single track (default 250,000). */
  readonly maxEventsPerTrack: number;
  /** Maximum MIDI events permitted across the entire file (default 500,000). */
  readonly maxEventsTotal: number;
  /** Maximum paired notes permitted across the entire imported document (default 250,000). */
  readonly maxNotesTotal: number;
  /** Maximum payload length of a single Meta event (default 64 KiB). */
  readonly maxMetaEventBytes: number;
  /** Maximum payload length of a single SysEx event (default 64 KiB). */
  readonly maxSysexBytes: number;
  /** Maximum bytes allowed for a Variable Length Quantity (SMF 1.0 max is 4). */
  readonly maxVlqBytes: number;
  /** Maximum absolute tick (before and after PPQ scaling) to prevent integer overflow (default 100,000,000). */
  readonly maxTick: number;
  /** Maximum UTF-8 serialized size of the resulting Music IR JSON (default 10 MiB, ADR-013). */
  readonly maxMusicIrDocumentBytes: number;
  /** Maximum sanitized length of imported string metadata fields (default 200). */
  readonly maxTextLength: number;
}

export type MidiErrorCode =
  | 'INVALID_FILE_EXTENSION'
  | 'FILE_TOO_LARGE'
  | 'EMPTY_FILE'
  | 'INVALID_MIDI_SIGNATURE'
  | 'TRUNCATED_HEADER'
  | 'INVALID_MIDI_HEADER'
  | 'UNSUPPORTED_MIDI_FORMAT'
  | 'UNSUPPORTED_SMPTE_TIMING'
  | 'INVALID_PPQ'
  | 'TOO_MANY_TRACKS'
  | 'TOO_MANY_CHUNKS'
  | 'TRUNCATED_CHUNK'
  | 'INVALID_CHUNK_SIZE'
  | 'TRACK_COUNT_MISMATCH'
  | 'INVALID_VLQ'
  | 'VLQ_OVERFLOW'
  | 'INVALID_RUNNING_STATUS'
  | 'INVALID_STATUS_BYTE'
  | 'UNEXPECTED_EOF'
  | 'MALFORMED_META_EVENT'
  | 'META_EVENT_TOO_LARGE'
  | 'SYSEX_TOO_LARGE'
  | 'TOO_MANY_EVENTS'
  | 'TOO_MANY_NOTES'
  | 'TICK_OVERFLOW'
  | 'MUSIC_IR_TOO_LARGE'
  | 'INVALID_MUSIC_IR'
  | 'INVALID_EXPORT_OPTIONS'
  | 'NO_TRACKS_SELECTED';

export class MidiIoError extends Error {
  readonly code: MidiErrorCode;
  readonly offset?: number;
  readonly issues?: readonly MusicIrValidationIssue[];

  constructor(
    code: MidiErrorCode,
    message: string,
    details?: { offset?: number; issues?: readonly MusicIrValidationIssue[] },
  ) {
    super(message);
    this.name = 'MidiIoError';
    this.code = code;
    this.offset = details?.offset;
    this.issues = details?.issues;
  }
}

export interface MidiFileMetadataCheck {
  readonly valid: boolean;
  readonly warnings: readonly string[];
  readonly errorCode?: MidiErrorCode;
  readonly errorMessage?: string;
}

// =============================================================================
// TRANSIENT SMF AST (NOT A SECOND CANONICAL MUSIC IR)
// =============================================================================

export interface SmfHeader {
  readonly format: SmfFormat;
  readonly declaredTrackCount: number;
  readonly ticksPerQuarterNote: number;
  readonly headerLength: number;
}

export type SmfEvent =
  | {
      readonly kind: 'note_on';
      readonly tick: number;
      readonly channel: number;
      readonly pitch: number;
      readonly velocity: number;
    }
  | {
      readonly kind: 'note_off';
      readonly tick: number;
      readonly channel: number;
      readonly pitch: number;
      /** Explicit release velocity for 0x8n, or null when encoded as 0x9n with velocity 0. */
      readonly releaseVelocity: number | null;
      readonly viaZeroVelocityNoteOn: boolean;
    }
  | {
      readonly kind: 'control_change';
      readonly tick: number;
      readonly channel: number;
      readonly controller: number;
      readonly value: number;
    }
  | {
      readonly kind: 'program_change';
      readonly tick: number;
      readonly channel: number;
      readonly program: number;
    }
  | {
      readonly kind: 'pitch_bend';
      readonly tick: number;
      readonly channel: number;
      /** Signed 14-bit value (-8192..8191; raw 0..16383 minus 8192). */
      readonly value: number;
    }
  | {
      readonly kind: 'poly_aftertouch';
      readonly tick: number;
      readonly channel: number;
      readonly pitch: number;
      readonly pressure: number;
    }
  | {
      readonly kind: 'channel_pressure';
      readonly tick: number;
      readonly channel: number;
      readonly pressure: number;
    }
  | {
      readonly kind: 'meta_tempo';
      readonly tick: number;
      readonly microsecondsPerQuarter: number;
    }
  | {
      readonly kind: 'meta_time_signature';
      readonly tick: number;
      readonly numerator: number;
      readonly denominator: number;
      readonly denominatorPower: number;
      readonly clocksPerMetronomeClick: number;
      readonly thirtySecondNotesPerQuarter: number;
    }
  | {
      readonly kind: 'meta_key_signature';
      readonly tick: number;
      readonly fifths: number;
      readonly mode: MusicIrKeyMode;
    }
  | {
      readonly kind: 'meta_track_name';
      readonly tick: number;
      readonly text: string;
    }
  | {
      readonly kind: 'meta_copyright';
      readonly tick: number;
      readonly text: string;
    }
  | {
      readonly kind: 'meta_end_of_track';
      readonly tick: number;
    }
  | {
      readonly kind: 'meta_unsupported';
      readonly tick: number;
      readonly metaType: number;
      readonly byteLength: number;
    }
  | {
      readonly kind: 'sysex';
      readonly tick: number;
      readonly status: 0xf0 | 0xf7;
      readonly byteLength: number;
    };

export interface SmfTrack {
  readonly index: number;
  readonly byteLength: number;
  readonly endTick: number;
  readonly hasExplicitEndOfTrack: boolean;
  readonly events: readonly SmfEvent[];
}

export interface SmfParseResult {
  readonly header: SmfHeader;
  readonly tracks: readonly SmfTrack[];
  readonly totalEvents: number;
  readonly unknownChunkCount: number;
  readonly unknownChunkIds: readonly string[];
  readonly trailingBytes: number;
  readonly extraHeaderBytes: number;
  readonly byteLength: number;
}

// =============================================================================
// IMPORT PIPELINE TYPES
// =============================================================================

export type UnclosedNotePolicy = 'close_at_end_of_track' | 'drop';
export type ZeroDurationNotePolicy = 'clamp_to_one_tick' | 'drop';

export interface MidiImportContext {
  readonly scoreId: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly title?: string;
  readonly parentRevisionId?: string | null;
  readonly nowIso?: string;
  readonly fileName?: string;
  readonly mimeType?: string;
}

export interface MidiImportOptions {
  /** Target canonical Music IR PPQ (default 480). */
  readonly targetPpq?: number;
  /** How to handle Note On events that lack a matching Note Off before End of Track. */
  readonly unclosedNotePolicy?: UnclosedNotePolicy;
  /** How to handle raw zero-duration notes (Note On and Note Off at identical tick). */
  readonly zeroDurationPolicy?: ZeroDurationNotePolicy;
  /** Instrument type used when a MIDI track carries NO Program Change event (default 'other' — never guessed). */
  readonly defaultInstrumentType?: MusicIrInstrumentType;
  /** Optional security/resource limit overrides. */
  readonly limits?: Partial<MidiLimits>;
  /** Run full 3-layer `validateMusicIr()` after conversion (default true). */
  readonly validateDocument?: boolean;
}

export interface MidiImportTrackSummary {
  readonly trackId: string;
  readonly name: string;
  readonly sourceTrackIndex: number;
  readonly channel: number;
  readonly instrumentType: MusicIrInstrumentType;
  readonly instrumentProgram: number;
  readonly hasExplicitProgramChange: boolean;
  readonly noteCount: number;
  readonly sustainPedalEventCount: number;
  readonly controlEventCount: number;
}

export interface MidiImportPreview {
  readonly fileName: string;
  readonly fileBytes: number;
  readonly format: SmfFormat;
  readonly sourcePpq: number;
  readonly targetPpq: number;
  readonly sourceTrackCount: number;
  readonly trackCount: number;
  readonly totalNotes: number;
  readonly sustainPedalEventCount: number;
  readonly totalControlEvents: number;
  readonly totalRawEvents: number;
  readonly durationTicks: number;
  readonly durationSeconds: number;
  readonly tempoSummary: {
    readonly count: number;
    readonly minBpm: number;
    readonly maxBpm: number;
    readonly initialBpm: number;
  };
  readonly timeSignatures: readonly string[];
  readonly keySignatures: readonly string[];
  readonly tracks: readonly MidiImportTrackSummary[];
  readonly estimatedMusicIrBytes: number;
}

export interface MidiImportResult {
  readonly document: MusicIrScoreDocument;
  readonly preview: MidiImportPreview;
  readonly fidelity: MidiFidelityReport;
  readonly header: SmfHeader;
  readonly stats: {
    readonly totalRawEvents: number;
    readonly totalNotes: number;
    readonly totalControlEvents: number;
    readonly sustainPedalEventCount: number;
    readonly trackCount: number;
    readonly parseMs: number;
    readonly convertMs: number;
  };
}

// =============================================================================
// EXPORT PIPELINE TYPES
// =============================================================================

export interface MidiExportOptions {
  /** Target SMF format (`0` = single track, `1` = multi-track with tempo conductor track). Default: `1`. */
  readonly format?: SmfFormat;
  /** Target MIDI PPQ (`24..15360`). Default: `480`. */
  readonly targetPpq?: number;
  /** Subset of `track_id` values to export. Omit to export all tracks. */
  readonly trackIds?: readonly string[];
  /** Preserve per-track channel assignments (default true). When false, forces channel 0. */
  readonly preserveTrackAndChannel?: boolean;
  /** Include tempo, time signature, and key signature meta events (default true). */
  readonly includeTempoMap?: boolean;
  /** Include control events (CC64, CC7, CC11, midi_cc, pitch_bend) (default true). */
  readonly includeControlEvents?: boolean;
  /** MIDI velocity (1..127) emitted ONLY in the exported file when a Music IR note has `velocity: null` (default 80). */
  readonly nullVelocityFallback?: number;
  /** Optional base filename hint for download (`.mid` appended if missing). */
  readonly fileName?: string;
  /** Validate input Music IR before encoding (default true). */
  readonly validateInput?: boolean;
  /** Optional max Music IR document bytes for input validation. */
  readonly maxDocumentBytes?: number;
}

export interface MidiExportResult {
  readonly bytes: Uint8Array;
  readonly byteLength: number;
  readonly fileName: string;
  readonly format: SmfFormat;
  readonly sourcePpq: number;
  readonly targetPpq: number;
  readonly exportedMusicTrackCount: number;
  readonly smfTrackChunkCount: number;
  readonly noteCount: number;
  readonly sustainPedalEventCount: number;
  readonly eventCount: number;
  readonly fidelity: MidiFidelityReport;
  readonly exportMs: number;
}
