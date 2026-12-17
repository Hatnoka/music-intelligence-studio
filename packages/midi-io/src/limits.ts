/**
 * Configurable security/resource limits and safe text/metadata validators for `@mis/midi-io`.
 */

import {
  MAX_MUSIC_IR_DOCUMENT_BYTES,
  MAX_NOTES_PER_SCORE_DEFAULT,
  MAX_TRACKS_PER_SCORE_DEFAULT,
} from '@mis/music-ir';
import type { MidiFileMetadataCheck, MidiLimits } from './types.js';

/** Default velocity emitted ONLY at the MIDI export boundary when `note.velocity === null`. */
export const DEFAULT_EXPORT_NULL_VELOCITY = 80;

/** Supported advisory filename extensions (never trusted without `MThd` signature inspection). */
export const ALLOWED_MIDI_EXTENSIONS: readonly string[] = ['.mid', '.midi'];

/** Known Standard MIDI MIME types (advisory only — browsers often send `application/octet-stream` or `''`). */
export const KNOWN_MIDI_MIME_TYPES: ReadonlySet<string> = new Set([
  'audio/midi',
  'audio/mid',
  'audio/x-midi',
  'audio/x-mid',
  'audio/sp-midi',
  'application/midi',
  'application/x-midi',
  'music/crescendo',
  'x-music/x-midi',
]);

export const DEFAULT_MIDI_LIMITS: Readonly<MidiLimits> = {
  maxFileBytes: 4 * 1024 * 1024, // 4 MiB (~400k+ MIDI events; a 40k-note SMF is ~360 KiB)
  maxHeaderLength: 64 * 1024, // 64 KiB
  maxTracks: MAX_TRACKS_PER_SCORE_DEFAULT, // 64
  maxChunks: 256,
  maxEventsPerTrack: 250_000,
  maxEventsTotal: 500_000,
  maxNotesTotal: MAX_NOTES_PER_SCORE_DEFAULT, // 250,000
  maxMetaEventBytes: 64 * 1024, // 64 KiB
  maxSysexBytes: 64 * 1024, // 64 KiB
  maxVlqBytes: 4, // SMF 1.0 specification hard ceiling (0x0FFFFFFF)
  maxTick: 100_000_000, // Prevents integer overflow across scaling up to 15360/24
  maxMusicIrDocumentBytes: MAX_MUSIC_IR_DOCUMENT_BYTES, // 10 MiB (ADR-013)
  maxTextLength: 200,
};

export const SUPPORTED_EXPORT_PPQ_PRESETS: readonly number[] = [96, 192, 240, 480, 960];

export function resolveMidiLimits(overrides?: Partial<MidiLimits>): MidiLimits {
  if (!overrides) return DEFAULT_MIDI_LIMITS;
  return {
    maxFileBytes: overrides.maxFileBytes ?? DEFAULT_MIDI_LIMITS.maxFileBytes,
    maxHeaderLength: overrides.maxHeaderLength ?? DEFAULT_MIDI_LIMITS.maxHeaderLength,
    maxTracks: overrides.maxTracks ?? DEFAULT_MIDI_LIMITS.maxTracks,
    maxChunks: overrides.maxChunks ?? DEFAULT_MIDI_LIMITS.maxChunks,
    maxEventsPerTrack: overrides.maxEventsPerTrack ?? DEFAULT_MIDI_LIMITS.maxEventsPerTrack,
    maxEventsTotal: overrides.maxEventsTotal ?? DEFAULT_MIDI_LIMITS.maxEventsTotal,
    maxNotesTotal: overrides.maxNotesTotal ?? DEFAULT_MIDI_LIMITS.maxNotesTotal,
    maxMetaEventBytes: overrides.maxMetaEventBytes ?? DEFAULT_MIDI_LIMITS.maxMetaEventBytes,
    maxSysexBytes: overrides.maxSysexBytes ?? DEFAULT_MIDI_LIMITS.maxSysexBytes,
    maxVlqBytes: Math.min(4, Math.max(1, overrides.maxVlqBytes ?? DEFAULT_MIDI_LIMITS.maxVlqBytes)),
    maxTick: overrides.maxTick ?? DEFAULT_MIDI_LIMITS.maxTick,
    maxMusicIrDocumentBytes:
      overrides.maxMusicIrDocumentBytes ?? DEFAULT_MIDI_LIMITS.maxMusicIrDocumentBytes,
    maxTextLength: overrides.maxTextLength ?? DEFAULT_MIDI_LIMITS.maxTextLength,
  };
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const utf8Encoder = new TextEncoder();

/**
 * Strips C0/DEL/C1 control characters (including CR, LF, NUL, ESC, tab) and collapses whitespace
 * to prevent log injection, terminal escape injection, and malformed names.
 */
export function sanitizeMidiString(raw: string, maxLength = DEFAULT_MIDI_LIMITS.maxTextLength): string {
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d || code === 0x20) {
      if (!prevSpace && out.length > 0) {
        out += ' ';
        prevSpace = true;
      }
      continue;
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    out += raw[i] ?? '';
    prevSpace = false;
    if (out.length >= maxLength + 1) break;
  }
  const trimmed = out.trim();
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength).trim() : trimmed;
}

export function decodeAndSanitizeMidiBytes(
  bytes: Uint8Array,
  maxLength = DEFAULT_MIDI_LIMITS.maxTextLength,
): string {
  if (bytes.byteLength === 0) return '';
  // Cap decode slice generously so a huge meta payload isn't fully decoded for a 200-char label
  const slice = bytes.byteLength > maxLength * 4 ? bytes.subarray(0, maxLength * 4) : bytes;
  return sanitizeMidiString(utf8Decoder.decode(slice), maxLength);
}

export function encodeMidiText(text: string, maxBytes = 255): Uint8Array {
  const clean = sanitizeMidiString(text, maxBytes);
  const encoded = utf8Encoder.encode(clean);
  if (encoded.byteLength <= maxBytes) return encoded;
  return encoded.subarray(0, maxBytes);
}

/**
 * Sanitizes a score title into a safe `.mid` download filename without path traversal or control chars.
 */
export function buildSafeMidiFileName(rawTitle: string): string {
  const cleaned = sanitizeMidiString(rawTitle, 80);
  const stripped = cleaned.toLowerCase().endsWith('.midi')
    ? cleaned.slice(0, -5)
    : cleaned.toLowerCase().endsWith('.mid')
      ? cleaned.slice(0, -4)
      : cleaned;
  let safe = '';
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i] ?? '';
    const code = ch.charCodeAt(0);
    const isAlphaNum =
      (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (isAlphaNum || ch === '-' || ch === '_' || ch === ' ') {
      safe += ch;
    } else {
      safe += '_';
    }
  }
  const normalized = safe.replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  return `${normalized || 'mis_score'}.mid`;
}

/**
 * Pre-flight advisory metadata validation for browser/CLI file selection.
 * Never replaces `MThd` signature and structural byte verification in `parseMidi()`.
 */
export function validateMidiFileMetadata(
  meta: { name?: string; size?: number; type?: string },
  limitsOverrides?: Partial<MidiLimits>,
): MidiFileMetadataCheck {
  const limits = resolveMidiLimits(limitsOverrides);
  const warnings: string[] = [];

  if (typeof meta.size === 'number') {
    if (!Number.isFinite(meta.size) || meta.size <= 0) {
      return {
        valid: false,
        warnings,
        errorCode: 'EMPTY_FILE',
        errorMessage: 'Selected MIDI file is empty.',
      };
    }
    if (meta.size > limits.maxFileBytes) {
      return {
        valid: false,
        warnings,
        errorCode: 'FILE_TOO_LARGE',
        errorMessage: `MIDI file size (${meta.size} bytes) exceeds maximum allowed limit (${limits.maxFileBytes} bytes).`,
      };
    }
  }

  if (typeof meta.name === 'string' && meta.name.trim().length > 0) {
    const lower = meta.name.trim().toLowerCase();
    const hasAllowedExt = ALLOWED_MIDI_EXTENSIONS.some((ext) => lower.endsWith(ext));
    if (!hasAllowedExt) {
      return {
        valid: false,
        warnings,
        errorCode: 'INVALID_FILE_EXTENSION',
        errorMessage: 'Unsupported file extension. Please select a Standard MIDI File (.mid or .midi).',
      };
    }
  }

  if (typeof meta.type === 'string' && meta.type.trim().length > 0) {
    const normalizedMime = meta.type.trim().toLowerCase().split(';')[0]?.trim() ?? '';
    if (
      normalizedMime &&
      normalizedMime !== 'application/octet-stream' &&
      !KNOWN_MIDI_MIME_TYPES.has(normalizedMime)
    ) {
      warnings.push(
        `Unexpected MIME type '${sanitizeMidiString(normalizedMime, 64)}' — binary SMF header signature (MThd) will still be strictly verified.`,
      );
    }
  }

  return { valid: true, warnings };
}
