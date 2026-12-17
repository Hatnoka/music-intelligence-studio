/**
 * Canonical Deterministic Serialization & Deserialization for Music IR v1.0.0.
 *
 * Security & Integrity Guarantees:
 * - ALWAYS validates the document (structural + semantic + business) BEFORE serializing.
 * - Enforces byte-length ceilings BEFORE `JSON.parse` during deserialization (mitigates DoS).
 * - Uses deterministic lexicographic key sorting (`canonicalizeJson`) so logically identical
 *   Music IR documents always produce identical bytes and identical SHA-256 content hashes.
 */

import {
  migrateMusicIrDocument,
  UnsupportedMusicIrSchemaVersionError,
} from './migrations.js';
import {
  MAX_MUSIC_IR_DOCUMENT_BYTES,
  type MusicIrScoreDocument,
} from './types.js';
import {
  validateMusicIr,
  type MusicIrBusinessValidationOptions,
  type MusicIrValidationIssue,
} from './validators.js';

export class MusicIrValidationError extends Error {
  readonly code = 'MUSIC_IR_VALIDATION_FAILED' as const;
  constructor(
    message: string,
    readonly issues: readonly MusicIrValidationIssue[],
  ) {
    super(message);
    this.name = 'MusicIrValidationError';
  }
}

export class MusicIrSerializationError extends Error {
  constructor(
    readonly code: 'DOCUMENT_TOO_LARGE' | 'INVALID_JSON' | 'UNSUPPORTED_SCHEMA_VERSION',
    message: string,
  ) {
    super(message);
    this.name = 'MusicIrSerializationError';
  }
}

/**
 * Recursively clones JSON values with lexicographically sorted object keys
 * for deterministic byte representation across JS runtimes.
 */
export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJson(item));
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const sorted: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      sorted[k] = canonicalizeJson(v);
    }
    return sorted;
  }
  return value;
}

export function utf8ByteLength(str: string): number {
  return new TextEncoder().encode(str).byteLength;
}

/**
 * Validates and deterministically serializes a Music IR document to canonical JSON.
 * Throws `MusicIrValidationError` if any structural, semantic, or business invariant fails.
 */
export function serializeMusicIr(
  doc: MusicIrScoreDocument,
  options?: MusicIrBusinessValidationOptions,
): { json: string; byteSize: number } {
  const maxBytes = options?.maxDocumentBytes ?? MAX_MUSIC_IR_DOCUMENT_BYTES;
  const validation = validateMusicIr(doc, options);
  if (!validation.valid) {
    const first = validation.issues[0];
    throw new MusicIrValidationError(
      `Music IR validation failed before serialization (${validation.issues.length} issue(s)): ${first?.code ?? 'UNKNOWN'} at ${first?.path ?? '$'} — ${first?.message ?? ''}`,
      validation.issues,
    );
  }

  const json = JSON.stringify(canonicalizeJson(doc));
  const byteSize = utf8ByteLength(json);
  if (byteSize > maxBytes) {
    throw new MusicIrSerializationError(
      'DOCUMENT_TOO_LARGE',
      `Serialized Music IR (${byteSize} bytes) exceeds maximum allowed limit (${maxBytes} bytes).`,
    );
  }
  return { json, byteSize };
}

/**
 * Safely deserializes a Music IR JSON string (enforcing byte limits prior to parsing),
 * optionally runs schema version migrations, and enforces full 3-layer validation.
 */
export function deserializeMusicIr(
  rawJson: string,
  options?: MusicIrBusinessValidationOptions & { allowMigration?: boolean },
): {
  document: MusicIrScoreDocument;
  byteSize: number;
  migrated: boolean;
} {
  const maxBytes = options?.maxDocumentBytes ?? MAX_MUSIC_IR_DOCUMENT_BYTES;
  const byteSize = utf8ByteLength(rawJson);
  if (byteSize > maxBytes) {
    throw new MusicIrSerializationError(
      'DOCUMENT_TOO_LARGE',
      `Music IR payload (${byteSize} bytes) exceeds maximum allowed limit (${maxBytes} bytes).`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new MusicIrSerializationError(
      'INVALID_JSON',
      `Invalid Music IR JSON syntax: ${err instanceof Error ? err.message : 'parse error'}.`,
    );
  }

  let candidate: unknown = parsed;
  let migrated = false;
  if (options?.allowMigration) {
    try {
      const mig = migrateMusicIrDocument(parsed);
      candidate = mig.document;
      migrated = mig.migrated;
    } catch (err) {
      if (err instanceof UnsupportedMusicIrSchemaVersionError) {
        throw new MusicIrSerializationError('UNSUPPORTED_SCHEMA_VERSION', err.message);
      }
      throw err;
    }
  }

  const validation = validateMusicIr(candidate, options);
  if (!validation.valid) {
    const first = validation.issues[0];
    throw new MusicIrValidationError(
      `Deserialized Music IR failed validation (${validation.issues.length} issue(s)): ${first?.code ?? 'UNKNOWN'} at ${first?.path ?? '$'} — ${first?.message ?? ''}`,
      validation.issues,
    );
  }

  return {
    document: candidate as MusicIrScoreDocument,
    byteSize,
    migrated,
  };
}
