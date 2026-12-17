/**
 * Pluggable Piano Audio Renderer Abstraction (`PianoAudioRenderer`).
 *
 * Isolates sound synthesis / sample playback completely from Music IR and the Scheduler:
 * - Phase 05.5 ships with zero-asset `WebAudioPianoSynthesizer` (native Web Audio API).
 * - Future Phase 05.6+ can drop in a sample-based piano renderer (e.g., licensed Salamander
 *   Grand or MIS commercial studio recordings via CDN/signed private S3) without touching
 *   Music IR or LookAheadScheduler.
 * - Explicitly separates original nullable Music IR velocity from renderer fallback defaults.
 * - Enforces safe audio asset URL allowlist validation (`assertSafeAudioAssetUrl`) so
 *   no renderer can load unauthorized URLs or dangerous protocols.
 */

import {
  DEFAULT_VELOCITY_POLICY,
  PlaybackValidationError,
  type DefaultVelocityPolicy,
  type RendererKind,
  type VelocitySource,
  type VoiceOwner,
} from '../types.js';

export function resolveVoiceOwner(owner?: VoiceOwner): VoiceOwner {
  return owner === 'audition' ? 'audition' : 'playback';
}

/**
 * Produces a collision-proof internal voice key (`"${owner}:${noteId}"`) so a Music IR note
 * with an arbitrary ID (even `"audition_60_1"`) can never collide with a live audition voice.
 */
export function toVoiceKey(noteId: string, owner?: VoiceOwner): string {
  return `${resolveVoiceOwner(owner)}:${noteId}`;
}

export interface AllNotesOffOptions {
  /** When set, releases ONLY voices belonging to this owner; when omitted, releases all voices. */
  readonly owner?: VoiceOwner;
}

/**
 * Strips query parameters, fragments, and embedded userinfo credentials from any URL occurring
 * in error or diagnostic text so signed URLs or tokens cannot leak into logs or health events.
 */
export function redactSensitiveUrlText(text: string): string {
  return text.replace(
    /((?:https?:)?\/\/)([^\s/@]+@)?([^\s/?#]+)([^\s?#]*)(\?[^\s#]*)?(#[^\s]*)?/gi,
    (_match, scheme: string, userinfo: string | undefined, host: string, path: string, query: string | undefined, hash: string | undefined) => {
      const safeUser = userinfo ? '[REDACTED]@' : '';
      const safeQuery = query ? '?[REDACTED]' : '';
      const safeHash = hash ? '#[REDACTED]' : '';
      return `${scheme}${safeUser}${host}${path}${safeQuery}${safeHash}`;
    },
  );
}

export interface ScheduledNoteOnCommand {
  readonly audioTime: number;
  readonly tick: number;
  readonly trackId: string;
  readonly noteId: string;
  readonly midiPitch: number;
  /** Original nullable Music IR velocity (preserved for inspection, never mutated). */
  readonly rawVelocity: number | null;
  /** Effective velocity (1..127) passed to the audio renderer. */
  readonly resolvedVelocity: number;
  /** Explicit provenance tag distinguishing Music IR data vs renderer fallback default. */
  readonly velocitySource: VelocitySource;
  readonly channel: number;
  /** Ownership namespace isolating score playback voices from live keyboard audition (default 'playback'). */
  readonly owner?: VoiceOwner;
}

export interface ScheduledNoteOffCommand {
  readonly audioTime: number;
  readonly tick: number;
  readonly trackId: string;
  readonly noteId: string;
  readonly midiPitch: number;
  readonly releaseVelocity: number | null;
  readonly channel: number;
  /** Ownership namespace matching the originating `noteOn` (default 'playback'). */
  readonly owner?: VoiceOwner;
}

export interface ScheduledControlCommand {
  readonly audioTime: number;
  readonly tick: number;
  readonly trackId: string;
  readonly controlType: 'sustain_pedal' | 'volume' | 'expression' | 'pitch_bend' | 'midi_cc';
  readonly controllerNumber: number | null;
  readonly value: number;
  readonly channel: number;
}

export interface RendererDiagnostics {
  readonly rendererName: string;
  readonly rendererKind: RendererKind;
  readonly activeVoiceCount: number;
  readonly playbackVoiceCount: number;
  readonly auditionVoiceCount: number;
  readonly sustainedVoiceCount: number;
  readonly pedalDown: boolean;
  readonly totalNotesTriggered: number;
  readonly totalVoicesStolen: number;
  readonly totalNodesCreated: number;
  readonly totalNodesDisposed: number;
  readonly disposed: boolean;
}

export interface PianoAudioRenderer {
  readonly name: string;
  /** Initializes audio graph resources (idempotent). */
  initialize(): Promise<void>;
  /** Schedules a piano key strike at exact Web Audio `audioTime`. */
  noteOn(cmd: ScheduledNoteOnCommand): void;
  /** Schedules a piano key release at exact Web Audio `audioTime` (respects CC64 sustain for playback). */
  noteOff(cmd: ScheduledNoteOffCommand): void;
  /** Schedules a MIDI/piano control event (CC64 sustain, CC7 volume, CC11 expression, pitch bend). */
  controlChange(cmd: ScheduledControlCommand): void;
  /**
   * Immediately releases sounding & sustained voices cleanly (stop, seek, loop wrap).
   * Pass `{ owner: 'playback' }` to avoid interrupting an actively held live audition key.
   */
  allNotesOff(audioTime?: number, options?: AllNotesOffOptions): void;
  /**
   * Idempotently resets MIDI controller state (CC64 sustain OFF releasing sustained playback voices,
   * CC7 volume -> 1.0, CC11 expression -> 1.0) independently of `allNotesOff` (MIDI CC 121 semantics).
   * Does not kill actively held audition keys.
   */
  resetControllers?(audioTime?: number): void;
  /** Exposes live voice and node accounting for observability and leak detection tests. */
  getDiagnostics(): RendererDiagnostics;
  /** Permanently disconnects and releases all audio nodes and timers (idempotent). */
  dispose(): Promise<void>;
}

/**
 * Pure renderer-layer velocity resolution policy.
 * Never mutates Music IR; explicitly reports whether the value came from Music IR or fallback default.
 */
export function resolveRendererVelocity(
  rawVelocity: number | null,
  policy: DefaultVelocityPolicy = DEFAULT_VELOCITY_POLICY,
): { resolvedVelocity: number; velocitySource: VelocitySource } {
  if (
    rawVelocity !== null &&
    Number.isInteger(rawVelocity) &&
    rawVelocity >= 1 &&
    rawVelocity <= 127
  ) {
    return { resolvedVelocity: rawVelocity, velocitySource: 'music_ir' };
  }
  const rawFallback = Number.isFinite(policy.defaultMidiVelocity)
    ? policy.defaultMidiVelocity
    : DEFAULT_VELOCITY_POLICY.defaultMidiVelocity;
  const fallback = Math.max(1, Math.min(127, Math.round(rawFallback)));
  return { resolvedVelocity: fallback, velocitySource: 'renderer_default' };
}

export interface AudioAssetUrlPolicy {
  /** Allowed origins for future sample-based renderers (e.g., ['https://cdn.mis.studio']). */
  allowedOrigins: readonly string[];
  /** Allow relative same-origin paths starting with '/' (default true). */
  allowRelativeSameOrigin?: boolean;
}

/**
 * Security boundary preventing future sample-based renderers from fetching untrusted URLs,
 * `file://`, `javascript:`, `data:`, SSRF targets, or unauthorized third-party hosts.
 */
export function assertSafeAudioAssetUrl(url: string, policy: AudioAssetUrlPolicy): string {
  const trimmed = url.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('..')) {
    throw new PlaybackValidationError(
      'UNTRUSTED_AUDIO_ASSET_URL',
      'Audio asset URL is empty or contains illegal path sequences.',
    );
  }

  const allowRel = policy.allowRelativeSameOrigin ?? true;
  if (trimmed.startsWith('/')) {
    if (!allowRel || trimmed.startsWith('//')) {
      throw new PlaybackValidationError(
        'UNTRUSTED_AUDIO_ASSET_URL',
        `Relative or protocol-relative audio asset URL '${trimmed}' is not permitted.`,
      );
    }
    return trimmed;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PlaybackValidationError(
      'UNTRUSTED_AUDIO_ASSET_URL',
      `Malformed audio asset URL '${trimmed}'.`,
    );
  }

  if (parsed.protocol !== 'https:') {
    throw new PlaybackValidationError(
      'UNTRUSTED_AUDIO_ASSET_URL',
      `Only HTTPS audio asset URLs are permitted (got '${parsed.protocol}').`,
    );
  }
  if (!policy.allowedOrigins.includes(parsed.origin)) {
    throw new PlaybackValidationError(
      'UNTRUSTED_AUDIO_ASSET_URL',
      `Audio asset origin '${parsed.origin}' is not in the configured allowlist.`,
    );
  }
  return parsed.toString();
}
