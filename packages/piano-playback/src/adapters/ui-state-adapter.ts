/**
 * Framework-Independent UI State Adapter & Browser Factory Helpers.
 *
 * Exposes a minimal `subscribe(listener)` + `getSnapshot()` store contract compatible
 * with React 19 `useSyncExternalStore`, Zustand, Vue, or vanilla JS — without importing
 * React or Next.js into `@mis/piano-playback`.
 */

import { WebAudioPianoSynthesizer, type WebAudioPianoSynthOptions } from '../audio/web-audio-piano-synthesizer.js';
import { PianoPlaybackEngine } from '../scheduler/playback-engine.js';
import type { PlaybackEngineOptions, PlaybackPosition, PlaybackState } from '../types.js';
import { WebAudioClockAdapter } from './audio-clock.js';

export interface PlaybackUiSnapshot {
  readonly state: PlaybackState;
  readonly position: PlaybackPosition;
}

export interface PlaybackUiAdapter {
  getSnapshot(): PlaybackUiSnapshot;
  subscribe(listener: () => void): () => void;
  destroy(): void;
}

export function createPlaybackUiAdapter(engine: PianoPlaybackEngine): PlaybackUiAdapter {
  let snapshot: PlaybackUiSnapshot = {
    state: engine.getPlaybackState(),
    position: engine.getCurrentPosition(),
  };
  const subscribers = new Set<() => void>();

  const refresh = () => {
    snapshot = {
      state: engine.getPlaybackState(),
      position: engine.getCurrentPosition(),
    };
    for (const sub of [...subscribers]) {
      sub();
    }
  };

  const unsubState = engine.on('stateChange', refresh);
  const unsubPos = engine.on('position', refresh);
  const unsubEnded = engine.on('ended', refresh);

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    destroy: () => {
      unsubState();
      unsubPos();
      unsubEnded();
      subscribers.clear();
    },
  };
}

/**
 * Convenience browser factory wiring a real Web Audio `AudioContext` (or `OfflineAudioContext`)
 * into `WebAudioClockAdapter` + `WebAudioPianoSynthesizer` + `PianoPlaybackEngine`.
 */
export function createWebAudioPlaybackEngine(params?: {
  audioContext?: BaseAudioContext;
  ownsAudioContext?: boolean;
  synthOptions?: WebAudioPianoSynthOptions;
  engineOptions?: PlaybackEngineOptions;
}): {
  engine: PianoPlaybackEngine;
  clock: WebAudioClockAdapter;
  renderer: WebAudioPianoSynthesizer;
} {
  const owns = params?.audioContext ? (params.ownsAudioContext ?? false) : true;
  let ctx: BaseAudioContext;
  if (params?.audioContext) {
    ctx = params.audioContext;
  } else {
    const AudioCtxCtor =
      globalThis.AudioContext ??
      (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtxCtor) {
      throw new Error('Web Audio API AudioContext is not available in this runtime.');
    }
    ctx = new AudioCtxCtor();
  }

  const clock = new WebAudioClockAdapter(ctx, owns);
  const renderer = new WebAudioPianoSynthesizer(ctx, {
    maxPolyphony: params?.engineOptions?.limits?.maxPolyphony ?? params?.synthOptions?.maxPolyphony,
    maxAuditionPolyphony: params?.synthOptions?.maxAuditionPolyphony,
    masterGain: params?.synthOptions?.masterGain,
  });
  const engine = new PianoPlaybackEngine(clock, renderer, params?.engineOptions);
  return { engine, clock, renderer };
}
