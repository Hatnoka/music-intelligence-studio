/**
 * Piano Sample Manifest Schema, Validator, Security URL/Asset-Key Guard & Pitch/Velocity Zone Mapper.
 *
 * Design Guarantees (Phase 05.6):
 * - Strictly validates manifest schema, commercial license metadata, SHA-256 format, asset key safety,
 *   HTTPS origin allowlist, credential-free URLs, and pitch-shift distortion bounds.
 * - Never trusts URLs coming from Canonical Music IR; sample URLs come exclusively from a validated
 *   `PianoSampleManifest`.
 * - Explicitly distinguishes single-velocity-layer packs from genuine multi-velocity-layer packs
 *   (`hasMultiVelocityLayers`) so the renderer never claims velocity layers that do not exist.
 */

import { redactSensitiveUrlText } from '../audio/piano-audio-renderer.js';

export const PIANO_SAMPLE_MANIFEST_SCHEMA_VERSION = '1.0.0' as const;

export type SampleAudioFormat =
  | 'audio/wav'
  | 'audio/ogg'
  | 'audio/mpeg'
  | 'audio/mp4'
  | 'audio/flac'
  | 'audio/webm';

export type SampleAccessScope = 'public_cdn' | 'private_signed';

export interface PianoSampleLicenseMetadata {
  readonly spdxId: string;
  readonly name: string;
  readonly author: string;
  readonly sourceUrl: string;
  readonly commercialUseAllowed: boolean;
  readonly redistributionAllowed: boolean;
  readonly attributionRequired: boolean;
  readonly attributionText: string | null;
  readonly formatConversionAllowed: boolean;
  readonly verifiedAt: string;
}

export interface PianoSampleLoopPoints {
  readonly startSeconds: number;
  readonly endSeconds: number;
}

export interface PianoSampleVelocityLayer {
  readonly layerId: string;
  readonly name: string;
  /** Inclusive MIDI velocity lower bound (1..127). */
  readonly minVelocity: number;
  /** Inclusive MIDI velocity upper bound (1..127). */
  readonly maxVelocity: number;
}

export interface PianoSampleZone {
  readonly zoneId: string;
  /** Recorded fundamental pitch of this sample in MIDI note number (21=A0 .. 108=C8). */
  readonly rootNote: number;
  /** Lowest MIDI pitch mapped to this zone (inclusive). */
  readonly minNote: number;
  /** Highest MIDI pitch mapped to this zone (inclusive). */
  readonly maxNote: number;
  /** Velocity layer identifier matching `manifest.velocityLayers`. */
  readonly velocityLayerId: string;
  /** Safe normalized asset key relative to bucket/CDN prefix (no traversal or query). */
  readonly assetKey: string;
  /** Absolute HTTPS URL (or allowlisted relative path) pointing to the immutable versioned sample. */
  readonly url: string;
  readonly format: SampleAudioFormat;
  readonly sampleRate: number;
  readonly byteLength: number;
  /** Lowercase 64-character hexadecimal SHA-256 checksum of the raw encoded audio file. */
  readonly sha256: string;
  readonly loopPoints?: PianoSampleLoopPoints | null;
  readonly attackSeconds?: number;
  readonly releaseSeconds?: number;
  readonly gainDb?: number;
}

export interface PianoSampleManifestDefaults {
  readonly sampleRate: number;
  readonly format: SampleAudioFormat;
  /** Maximum allowed semitone transposition from rootNote (default 3, hard ceiling 6). */
  readonly maxPitchShiftSemitones: number;
  readonly attackSeconds: number;
  readonly releaseSeconds: number;
}

export interface PianoSampleManifest {
  readonly schemaVersion: typeof PIANO_SAMPLE_MANIFEST_SCHEMA_VERSION;
  readonly manifestId: string;
  readonly instrumentName: string;
  /** Immutable sample release version used for cache namespacing and invalidation (e.g., '1.0.0'). */
  readonly sampleVersion: string;
  readonly accessScope: SampleAccessScope;
  /** Optional ISO-8601 expiration timestamp (e.g. for short-lived signed manifests). */
  readonly expiresAt?: string | null;
  readonly license: PianoSampleLicenseMetadata;
  readonly defaults: PianoSampleManifestDefaults;
  readonly velocityLayers: readonly PianoSampleVelocityLayer[];
  readonly zones: readonly PianoSampleZone[];
}

export interface SampleUrlSecurityPolicy {
  /** Explicitly allowlisted origins (e.g., ['https://cdn.mis.studio']). */
  readonly allowedOrigins: readonly string[];
  /** Allow same-origin relative URLs starting with '/' (default false for CDN security). */
  readonly allowRelativeSameOrigin?: boolean;
  /**
   * Local CI/development loopback override (`http://127.0.0.1:...` or `http://localhost:...`).
   * MUST remain `false` in production; only intended for automated localhost integration tests.
   */
  readonly allowInsecureLocalhostForTesting?: boolean;
  /** Maximum single-sample file size permitted (default 25 MiB). */
  readonly maxSampleBytes?: number;
}

export interface SampleManifestValidationIssue {
  readonly code:
    | 'INVALID_SAMPLE_MANIFEST'
    | 'UNSUPPORTED_MANIFEST_SCHEMA'
    | 'MANIFEST_EXPIRED'
    | 'UNVERIFIED_SAMPLE_LICENSE'
    | 'INVALID_ASSET_KEY'
    | 'UNTRUSTED_AUDIO_ASSET_URL'
    | 'INVALID_CHECKSUM_FORMAT'
    | 'EXCESSIVE_PITCH_SHIFT'
    | 'INVALID_VELOCITY_LAYERS'
    | 'INVALID_ZONE_DEFINITION'
    | 'SAMPLE_SIZE_LIMIT_EXCEEDED';
  readonly path: string;
  readonly message: string;
}

export class SampleManifestValidationError extends Error {
  constructor(
    readonly code: SampleManifestValidationIssue['code'],
    message: string,
    readonly issues: readonly SampleManifestValidationIssue[] = [],
  ) {
    super(message);
    this.name = 'SampleManifestValidationError';
  }
}

export interface ResolvedSampleZone {
  readonly zone: PianoSampleZone;
  readonly velocityLayer: PianoSampleVelocityLayer;
  readonly semitoneOffset: number;
  readonly playbackRate: number;
  readonly hasMultiVelocityLayers: boolean;
  readonly pitchShiftExceededLimit: boolean;
}

const VALID_FORMATS = new Set<SampleAudioFormat>([
  'audio/wav',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/flac',
  'audio/webm',
]);

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SAFE_ASSET_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,255}$/;
const SAFE_VERSION_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const DEFAULT_MAX_SAMPLE_BYTES = 25 * 1024 * 1024; // 25 MiB per individual note sample
const HARD_MAX_PITCH_SHIFT_SEMITONES = 6;
const PIANO_MIN_MIDI = 21; // A0
const PIANO_MAX_MIDI = 108; // C8

/**
 * Validates that an asset key is strictly safe (no path traversal, no leading slash, no control chars).
 */
export function assertSafeAssetKey(assetKey: string): string {
  const trimmed = assetKey.trim();
  if (
    !trimmed ||
    !SAFE_ASSET_KEY_RE.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/')
  ) {
    throw new SampleManifestValidationError(
      'INVALID_ASSET_KEY',
      `Invalid or unsafe sample asset key '${assetKey}'.`,
      [{ code: 'INVALID_ASSET_KEY', path: 'assetKey', message: `Unsafe asset key '${assetKey}'.` }],
    );
  }
  return trimmed;
}

/**
 * Enforces HTTPS-only, credential-free, traversal-free, origin-allowlisted URLs for piano samples.
 */
export function assertSafeSampleUrl(
  rawUrl: string,
  policy: SampleUrlSecurityPolicy,
  accessScope: SampleAccessScope = 'public_cdn',
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new SampleManifestValidationError(
      'UNTRUSTED_AUDIO_ASSET_URL',
      'Sample URL is empty or contains illegal path sequences.',
    );
  }

  const redactRawUrl = (raw: string): string => {
    const base = redactSensitiveUrlText(raw);
    if (base.startsWith('/') && !base.startsWith('//')) {
      const qIdx = base.indexOf('?');
      const hIdx = base.indexOf('#');
      const cut = qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : Math.max(qIdx, hIdx);
      return cut >= 0 ? `${base.slice(0, cut)}?[REDACTED]` : base;
    }
    return base;
  };

  // Reject encoded path traversal attempts (%2e%2e / %2f / %5c)
  const lower = trimmed.toLowerCase();
  if (lower.includes('%2e%2e') || lower.includes('%5c') || lower.includes('%00')) {
    throw new SampleManifestValidationError(
      'UNTRUSTED_AUDIO_ASSET_URL',
      `Sample URL '${redactRawUrl(trimmed)}' contains encoded path traversal or null-byte sequences.`,
    );
  }

  const allowRel = policy.allowRelativeSameOrigin ?? false;
  if (trimmed.startsWith('/')) {
    if (!allowRel || trimmed.startsWith('//')) {
      throw new SampleManifestValidationError(
        'UNTRUSTED_AUDIO_ASSET_URL',
        `Relative or protocol-relative sample URL '${redactRawUrl(trimmed)}' is not permitted by policy.`,
      );
    }
    return trimmed;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SampleManifestValidationError(
      'UNTRUSTED_AUDIO_ASSET_URL',
      `Malformed sample URL '${redactRawUrl(trimmed)}'.`,
    );
  }

  // Never allow credentials embedded in sample URLs (e.g. https://user:pass@cdn.example)
  if (parsed.username !== '' || parsed.password !== '') {
    throw new SampleManifestValidationError(
      'UNTRUSTED_AUDIO_ASSET_URL',
      'Sample URLs must never contain embedded username or password credentials.',
    );
  }

  // Block secret/credential query parameters on public CDN URLs
  if (accessScope === 'public_cdn') {
    for (const key of parsed.searchParams.keys()) {
      const k = key.toLowerCase();
      if (
        k.includes('token') ||
        k.includes('secret') ||
        k.includes('key') ||
        k.includes('password') ||
        k.includes('auth')
      ) {
        throw new SampleManifestValidationError(
          'UNTRUSTED_AUDIO_ASSET_URL',
          `Public CDN sample URL must not contain credential query parameter '${key}'.`,
        );
      }
    }
  }

  const isLocalLoopback =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
    policy.allowInsecureLocalhostForTesting === true;

  if (parsed.protocol !== 'https:' && !isLocalLoopback) {
    throw new SampleManifestValidationError(
      'UNTRUSTED_AUDIO_ASSET_URL',
      `Only HTTPS sample URLs are permitted (got '${parsed.protocol}').`,
    );
  }

  if (!policy.allowedOrigins.includes(parsed.origin)) {
    throw new SampleManifestValidationError(
      'UNTRUSTED_AUDIO_ASSET_URL',
      `Sample origin '${parsed.origin}' is not in the configured allowlist.`,
    );
  }

  return parsed.toString();
}

/**
 * Validates a `PianoSampleManifest` thoroughly against structural, musical, licensing, and security rules.
 */
export function validatePianoSampleManifest(
  manifest: unknown,
  urlPolicy: SampleUrlSecurityPolicy,
): { valid: boolean; issues: SampleManifestValidationIssue[] } {
  const issues: SampleManifestValidationIssue[] = [];

  if (!manifest || typeof manifest !== 'object') {
    return {
      valid: false,
      issues: [
        {
          code: 'INVALID_SAMPLE_MANIFEST',
          path: '$',
          message: 'Manifest must be a non-null object.',
        },
      ],
    };
  }

  const m = manifest as Partial<PianoSampleManifest>;

  if (m.schemaVersion !== PIANO_SAMPLE_MANIFEST_SCHEMA_VERSION) {
    issues.push({
      code: 'UNSUPPORTED_MANIFEST_SCHEMA',
      path: 'schemaVersion',
      message: `Unsupported manifest schemaVersion '${String(m.schemaVersion)}' (expected '${PIANO_SAMPLE_MANIFEST_SCHEMA_VERSION}').`,
    });
  }

  if (!m.manifestId || typeof m.manifestId !== 'string' || !SAFE_VERSION_RE.test(m.manifestId)) {
    issues.push({
      code: 'INVALID_SAMPLE_MANIFEST',
      path: 'manifestId',
      message: 'manifestId must be a safe non-empty identifier.',
    });
  }

  if (!m.instrumentName || typeof m.instrumentName !== 'string' || m.instrumentName.trim().length < 2) {
    issues.push({
      code: 'INVALID_SAMPLE_MANIFEST',
      path: 'instrumentName',
      message: 'instrumentName must be a non-empty string.',
    });
  }

  if (!m.sampleVersion || typeof m.sampleVersion !== 'string' || !SAFE_VERSION_RE.test(m.sampleVersion)) {
    issues.push({
      code: 'INVALID_SAMPLE_MANIFEST',
      path: 'sampleVersion',
      message: 'sampleVersion must be a valid version identifier for cache invalidation.',
    });
  }

  if (m.accessScope !== 'public_cdn' && m.accessScope !== 'private_signed') {
    issues.push({
      code: 'INVALID_SAMPLE_MANIFEST',
      path: 'accessScope',
      message: `accessScope must be 'public_cdn' or 'private_signed'.`,
    });
  }

  if (m.expiresAt !== undefined && m.expiresAt !== null) {
    const expMs = typeof m.expiresAt === 'string' ? Date.parse(m.expiresAt) : Number.NaN;
    if (!Number.isFinite(expMs)) {
      issues.push({
        code: 'INVALID_SAMPLE_MANIFEST',
        path: 'expiresAt',
        message: `expiresAt must be a valid ISO-8601 timestamp (got '${String(m.expiresAt)}').`,
      });
    } else if (expMs <= Date.now()) {
      issues.push({
        code: 'MANIFEST_EXPIRED',
        path: 'expiresAt',
        message: `Sample manifest expired at '${m.expiresAt}'.`,
      });
    }
  }

  // Commercial license verification gate — NEVER load unverified or non-commercial samples!
  if (!m.license || typeof m.license !== 'object') {
    issues.push({
      code: 'UNVERIFIED_SAMPLE_LICENSE',
      path: 'license',
      message: 'Sample manifest must declare explicit verified license metadata.',
    });
  } else {
    const lic = m.license;
    if (lic.commercialUseAllowed !== true) {
      issues.push({
        code: 'UNVERIFIED_SAMPLE_LICENSE',
        path: 'license.commercialUseAllowed',
        message: 'Samples without verified commercialUseAllowed=true are strictly forbidden in MIS.',
      });
    }
    if (!lic.spdxId || typeof lic.spdxId !== 'string' || lic.spdxId.trim().length === 0) {
      issues.push({
        code: 'UNVERIFIED_SAMPLE_LICENSE',
        path: 'license.spdxId',
        message: 'license.spdxId must be specified.',
      });
    }
    if (!lic.author || typeof lic.author !== 'string' || lic.author.trim().length === 0) {
      issues.push({
        code: 'UNVERIFIED_SAMPLE_LICENSE',
        path: 'license.author',
        message: 'license.author must be specified.',
      });
    }
    if (lic.attributionRequired && (!lic.attributionText || lic.attributionText.trim().length === 0)) {
      issues.push({
        code: 'UNVERIFIED_SAMPLE_LICENSE',
        path: 'license.attributionText',
        message: 'attributionText is mandatory when license.attributionRequired is true.',
      });
    }
  }

  // Defaults validation
  let maxShift = 3;
  if (!m.defaults || typeof m.defaults !== 'object') {
    issues.push({
      code: 'INVALID_SAMPLE_MANIFEST',
      path: 'defaults',
      message: 'Manifest defaults object is required.',
    });
  } else {
    const d = m.defaults;
    if (!Number.isInteger(d.sampleRate) || d.sampleRate < 22050 || d.sampleRate > 192000) {
      issues.push({
        code: 'INVALID_SAMPLE_MANIFEST',
        path: 'defaults.sampleRate',
        message: `defaults.sampleRate must be an integer in [22050, 192000].`,
      });
    }
    if (!VALID_FORMATS.has(d.format)) {
      issues.push({
        code: 'INVALID_SAMPLE_MANIFEST',
        path: 'defaults.format',
        message: `Unsupported default sample format '${String(d.format)}'.`,
      });
    }
    if (
      !Number.isInteger(d.maxPitchShiftSemitones) ||
      d.maxPitchShiftSemitones < 0 ||
      d.maxPitchShiftSemitones > HARD_MAX_PITCH_SHIFT_SEMITONES
    ) {
      issues.push({
        code: 'EXCESSIVE_PITCH_SHIFT',
        path: 'defaults.maxPitchShiftSemitones',
        message: `defaults.maxPitchShiftSemitones must be an integer in [0, ${HARD_MAX_PITCH_SHIFT_SEMITONES}].`,
      });
    } else {
      maxShift = d.maxPitchShiftSemitones;
    }
    if (!Number.isFinite(d.attackSeconds) || d.attackSeconds < 0 || d.attackSeconds > 0.5) {
      issues.push({
        code: 'INVALID_SAMPLE_MANIFEST',
        path: 'defaults.attackSeconds',
        message: 'defaults.attackSeconds must be in [0, 0.5].',
      });
    }
    if (!Number.isFinite(d.releaseSeconds) || d.releaseSeconds <= 0 || d.releaseSeconds > 5.0) {
      issues.push({
        code: 'INVALID_SAMPLE_MANIFEST',
        path: 'defaults.releaseSeconds',
        message: 'defaults.releaseSeconds must be in (0, 5.0].',
      });
    }
  }

  // Velocity layers validation
  const layerMap = new Map<string, PianoSampleVelocityLayer>();
  if (!Array.isArray(m.velocityLayers) || m.velocityLayers.length === 0) {
    issues.push({
      code: 'INVALID_VELOCITY_LAYERS',
      path: 'velocityLayers',
      message: 'velocityLayers must be a non-empty array covering MIDI velocities 1..127.',
    });
  } else {
    const sorted = [...m.velocityLayers].sort((a, b) => a.minVelocity - b.minVelocity);
    let expectedMin = 1;
    for (let i = 0; i < sorted.length; i += 1) {
      const layer = sorted[i]!;
      if (!layer.layerId || typeof layer.layerId !== 'string') {
        issues.push({
          code: 'INVALID_VELOCITY_LAYERS',
          path: `velocityLayers[${i}].layerId`,
          message: 'Velocity layer must have a non-empty layerId.',
        });
        continue;
      }
      if (layerMap.has(layer.layerId)) {
        issues.push({
          code: 'INVALID_VELOCITY_LAYERS',
          path: `velocityLayers[${i}].layerId`,
          message: `Duplicate velocity layerId '${layer.layerId}'.`,
        });
      }
      if (
        !Number.isInteger(layer.minVelocity) ||
        !Number.isInteger(layer.maxVelocity) ||
        layer.minVelocity < 1 ||
        layer.maxVelocity > 127 ||
        layer.minVelocity > layer.maxVelocity
      ) {
        issues.push({
          code: 'INVALID_VELOCITY_LAYERS',
          path: `velocityLayers[${i}]`,
          message: `Invalid velocity bounds [${layer.minVelocity}, ${layer.maxVelocity}].`,
        });
      } else if (layer.minVelocity !== expectedMin) {
        issues.push({
          code: 'INVALID_VELOCITY_LAYERS',
          path: `velocityLayers[${i}]`,
          message: `Velocity layers must be contiguous without gaps or overlaps (expected minVelocity=${expectedMin}, got ${layer.minVelocity}).`,
        });
      } else {
        expectedMin = layer.maxVelocity + 1;
      }
      layerMap.set(layer.layerId, layer);
    }
    if (expectedMin !== 128) {
      issues.push({
        code: 'INVALID_VELOCITY_LAYERS',
        path: 'velocityLayers',
        message: `Velocity layers must cover full MIDI velocity range 1..127 (stopped at ${expectedMin - 1}).`,
      });
    }
  }

  // Zones validation
  const maxBytes = urlPolicy.maxSampleBytes ?? DEFAULT_MAX_SAMPLE_BYTES;
  const seenZoneIds = new Set<string>();
  const scope: SampleAccessScope = m.accessScope === 'private_signed' ? 'private_signed' : 'public_cdn';

  if (!Array.isArray(m.zones) || m.zones.length === 0) {
    issues.push({
      code: 'INVALID_ZONE_DEFINITION',
      path: 'zones',
      message: 'Manifest must contain at least one sample zone.',
    });
  } else {
    for (let i = 0; i < m.zones.length; i += 1) {
      const z = m.zones[i]!;
      const p = `zones[${i}]`;

      if (!z.zoneId || typeof z.zoneId !== 'string') {
        issues.push({ code: 'INVALID_ZONE_DEFINITION', path: `${p}.zoneId`, message: 'Missing zoneId.' });
      } else if (seenZoneIds.has(z.zoneId)) {
        issues.push({
          code: 'INVALID_ZONE_DEFINITION',
          path: `${p}.zoneId`,
          message: `Duplicate zoneId '${z.zoneId}'.`,
        });
      } else {
        seenZoneIds.add(z.zoneId);
      }

      if (
        !Number.isInteger(z.rootNote) ||
        !Number.isInteger(z.minNote) ||
        !Number.isInteger(z.maxNote) ||
        z.minNote < PIANO_MIN_MIDI ||
        z.maxNote > PIANO_MAX_MIDI ||
        z.minNote > z.rootNote ||
        z.rootNote > z.maxNote
      ) {
        issues.push({
          code: 'INVALID_ZONE_DEFINITION',
          path: p,
          message: `Zone note range [${z.minNote}, ${z.maxNote}] with root ${z.rootNote} must satisfy 21 <= min <= root <= max <= 108.`,
        });
      } else {
        const worstShift = Math.max(z.rootNote - z.minNote, z.maxNote - z.rootNote);
        if (worstShift > maxShift) {
          issues.push({
            code: 'EXCESSIVE_PITCH_SHIFT',
            path: p,
            message: `Zone '${z.zoneId}' requires ${worstShift} semitones pitch shift, exceeding maxPitchShiftSemitones (${maxShift}).`,
          });
        }
      }

      if (!layerMap.has(z.velocityLayerId)) {
        issues.push({
          code: 'INVALID_VELOCITY_LAYERS',
          path: `${p}.velocityLayerId`,
          message: `Zone '${z.zoneId}' references unknown velocityLayerId '${z.velocityLayerId}'.`,
        });
      }

      try {
        assertSafeAssetKey(z.assetKey);
      } catch (err) {
        issues.push({
          code: 'INVALID_ASSET_KEY',
          path: `${p}.assetKey`,
          message: err instanceof Error ? err.message : 'Invalid asset key.',
        });
      }

      try {
        assertSafeSampleUrl(z.url, urlPolicy, scope);
      } catch (err) {
        issues.push({
          code: 'UNTRUSTED_AUDIO_ASSET_URL',
          path: `${p}.url`,
          message: err instanceof Error ? err.message : 'Untrusted sample URL.',
        });
      }

      if (!VALID_FORMATS.has(z.format)) {
        issues.push({
          code: 'INVALID_ZONE_DEFINITION',
          path: `${p}.format`,
          message: `Unsupported zone audio format '${String(z.format)}'.`,
        });
      }

      if (!Number.isInteger(z.sampleRate) || z.sampleRate < 22050 || z.sampleRate > 192000) {
        issues.push({
          code: 'INVALID_ZONE_DEFINITION',
          path: `${p}.sampleRate`,
          message: `Invalid zone sampleRate '${String(z.sampleRate)}'.`,
        });
      }

      if (!Number.isInteger(z.byteLength) || z.byteLength <= 0 || z.byteLength > maxBytes) {
        issues.push({
          code: 'SAMPLE_SIZE_LIMIT_EXCEEDED',
          path: `${p}.byteLength`,
          message: `Zone byteLength (${String(z.byteLength)}) must be in (0, ${maxBytes}].`,
        });
      }

      if (typeof z.sha256 !== 'string' || !SHA256_HEX_RE.test(z.sha256)) {
        issues.push({
          code: 'INVALID_CHECKSUM_FORMAT',
          path: `${p}.sha256`,
          message: `Zone '${z.zoneId}' sha256 must be a 64-character lowercase hexadecimal digest.`,
        });
      }

      if (z.loopPoints !== undefined && z.loopPoints !== null) {
        if (
          !Number.isFinite(z.loopPoints.startSeconds) ||
          !Number.isFinite(z.loopPoints.endSeconds) ||
          z.loopPoints.startSeconds < 0 ||
          z.loopPoints.endSeconds <= z.loopPoints.startSeconds
        ) {
          issues.push({
            code: 'INVALID_ZONE_DEFINITION',
            path: `${p}.loopPoints`,
            message: 'loopPoints must satisfy 0 <= startSeconds < endSeconds.',
          });
        }
      }
    }
  }

  return { valid: issues.length === 0, issues };
}

/**
 * Throws `SampleManifestValidationError` if the manifest fails validation.
 */
export function assertValidPianoSampleManifest(
  manifest: unknown,
  urlPolicy: SampleUrlSecurityPolicy,
): PianoSampleManifest {
  const result = validatePianoSampleManifest(manifest, urlPolicy);
  if (!result.valid) {
    const first = result.issues[0]!;
    throw new SampleManifestValidationError(
      first.code,
      `Piano sample manifest validation failed (${result.issues.length} issue(s)): ${first.message}`,
      result.issues,
    );
  }
  return manifest as PianoSampleManifest;
}

/**
 * Deterministically maps `(midiPitch, resolvedVelocity)` to the optimal sample zone and
 * computes pitch-shift playbackRate (`2^(semitoneOffset / 12)`).
 *
 * Pure and fast (suitable for audio-event scheduling without main-thread stalls).
 */
export function resolveSampleZoneForNote(
  manifest: PianoSampleManifest,
  midiPitch: number,
  resolvedVelocity: number,
): ResolvedSampleZone | null {
  const clampedVel = Math.max(1, Math.min(127, Math.round(resolvedVelocity)));
  const clampedPitch = Math.max(PIANO_MIN_MIDI, Math.min(PIANO_MAX_MIDI, Math.round(midiPitch)));

  // 1. Identify matching velocity layer
  let velocityLayer = manifest.velocityLayers.find(
    (l) => clampedVel >= l.minVelocity && clampedVel <= l.maxVelocity,
  );
  if (!velocityLayer) {
    velocityLayer = manifest.velocityLayers[manifest.velocityLayers.length - 1];
  }
  if (!velocityLayer) return null;

  // 2. Look for exact key-range match in the matched velocity layer
  const layerZones = manifest.zones.filter((z) => z.velocityLayerId === velocityLayer.layerId);
  const candidates = layerZones.length > 0 ? layerZones : manifest.zones;

  let bestZone: PianoSampleZone | null = null;
  let bestDist = Infinity;

  for (const z of candidates) {
    if (clampedPitch >= z.minNote && clampedPitch <= z.maxNote) {
      const dist = Math.abs(clampedPitch - z.rootNote);
      if (dist < bestDist) {
        bestDist = dist;
        bestZone = z;
      }
    }
  }

  // 3. Fallback to closest rootNote within manifest if a partial zone map leaves a gap
  if (!bestZone) {
    for (const z of candidates) {
      const dist = Math.abs(clampedPitch - z.rootNote);
      if (dist < bestDist) {
        bestDist = dist;
        bestZone = z;
      }
    }
  }

  if (!bestZone) return null;

  const rawOffset = clampedPitch - bestZone.rootNote;
  const maxShift = manifest.defaults.maxPitchShiftSemitones;
  const pitchShiftExceededLimit = Math.abs(rawOffset) > maxShift;
  const clampedOffset = Math.max(-maxShift, Math.min(maxShift, rawOffset));
  const playbackRate = Math.pow(2.0, clampedOffset / 12.0);

  return {
    zone: bestZone,
    velocityLayer,
    semitoneOffset: clampedOffset,
    playbackRate,
    hasMultiVelocityLayers: manifest.velocityLayers.length > 1,
    pitchShiftExceededLimit,
  };
}
