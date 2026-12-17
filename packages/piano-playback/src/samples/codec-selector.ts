/**
 * Browser Codec Capability Detection & Dual-Format Piano Sample Manifest Selector (Phase 05.7).
 *
 * Ensures Chrome/Edge/Firefox select compact Opus/OGG (`audio/ogg; codecs="opus"`),
 * while macOS Safari & iOS Safari seamlessly select native M4A/AAC (`audio/mp4; codecs="mp4a.40.2"`),
 * never assuming universal codec parity across browsers.
 */

import {
  assertValidPianoSampleManifest,
  type PianoSampleManifest,
  type SampleUrlSecurityPolicy,
} from './sample-manifest.js';

export type PreferredAudioCodec = 'opus' | 'aac';

export interface BrowserCodecCapabilities {
  readonly opusOgg: boolean;
  readonly aacMp4: boolean;
  readonly preferredCodec: PreferredAudioCodec;
  /** True when at least one of Opus/OGG or M4A/AAC is supported (or when no DOM probe exists in SSR). */
  readonly supported: boolean;
  /** Set to `'CODEC_UNSUPPORTED'` when an active probe reports neither Opus nor AAC support. */
  readonly unsupportedReasonCode: 'CODEC_UNSUPPORTED' | null;
}

export interface CodecProbeLike {
  canPlayType(mimeType: string): '' | 'maybe' | 'probably';
}

/**
 * Probes browser container/codec support safely without assuming DOM presence in Node/SSR.
 */
export function detectBrowserAudioCodecCapabilities(
  probe?: CodecProbeLike | null,
): BrowserCodecCapabilities {
  let effectiveProbe = probe ?? null;
  if (!effectiveProbe && typeof globalThis.document !== 'undefined') {
    try {
      const audioEl = globalThis.document.createElement('audio');
      if (audioEl && typeof audioEl.canPlayType === 'function') {
        effectiveProbe = audioEl;
      }
    } catch {
      effectiveProbe = null;
    }
  }

  if (!effectiveProbe) {
    // Conservative default when DOM probe is unavailable: AAC/MP4 has widest cross-engine parity
    return {
      opusOgg: false,
      aacMp4: true,
      preferredCodec: 'aac',
      supported: true,
      unsupportedReasonCode: null,
    };
  }

  const opusSupport = effectiveProbe.canPlayType('audio/ogg; codecs="opus"');
  const aacSupport = effectiveProbe.canPlayType('audio/mp4; codecs="mp4a.40.2"');
  const opusOgg = opusSupport === 'probably' || opusSupport === 'maybe';
  const aacMp4 = aacSupport === 'probably' || aacSupport === 'maybe';
  const supported = opusOgg || aacMp4;

  return {
    opusOgg,
    aacMp4,
    preferredCodec: opusOgg ? 'opus' : 'aac',
    supported,
    unsupportedReasonCode: supported ? null : 'CODEC_UNSUPPORTED',
  };
}

/**
 * Selects the optimal manifest for the current browser runtime (Opus/OGG when supported,
 * M4A/AAC fallback for Safari/iOS). When a live probe reports neither codec supported,
 * `supported` is `false` and `unsupportedReasonCode` is `'CODEC_UNSUPPORTED'` so callers
 * can pass `codecSupported: false` to `SamplePianoRenderer` without issuing doomed fetches.
 */
export function selectCompatibleSampleManifest(params: {
  opusManifest: PianoSampleManifest;
  aacManifest: PianoSampleManifest;
  probe?: CodecProbeLike | null;
}): {
  manifest: PianoSampleManifest;
  selectedCodec: PreferredAudioCodec;
  supported: boolean;
  unsupportedReasonCode: 'CODEC_UNSUPPORTED' | null;
  capabilities: BrowserCodecCapabilities;
} {
  const capabilities = detectBrowserAudioCodecCapabilities(params.probe);
  if (capabilities.preferredCodec === 'opus') {
    return {
      manifest: params.opusManifest,
      selectedCodec: 'opus',
      supported: capabilities.supported,
      unsupportedReasonCode: capabilities.unsupportedReasonCode,
      capabilities,
    };
  }
  return {
    manifest: params.aacManifest,
    selectedCodec: 'aac',
    supported: capabilities.supported,
    unsupportedReasonCode: capabilities.unsupportedReasonCode,
    capabilities,
  };
}

/**
 * Rewrites all zone URLs in a manifest to an environment-specific CDN/staging base origin
 * and immediately re-validates against `urlPolicy` so untrusted origins can NEVER bypass checks.
 */
export function bindManifestToCdnOrigin(
  manifest: PianoSampleManifest,
  cdnBaseUrl: string,
  urlPolicy: SampleUrlSecurityPolicy,
): PianoSampleManifest {
  const base = cdnBaseUrl.replace(/\/$/, '');
  const rebound: PianoSampleManifest = {
    ...manifest,
    zones: manifest.zones.map((z) => ({
      ...z,
      url: `${base}/${z.assetKey}`,
    })),
  };
  return assertValidPianoSampleManifest(rebound, urlPolicy);
}
