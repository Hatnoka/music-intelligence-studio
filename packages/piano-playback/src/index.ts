/**
 * @mis/piano-playback — Canonical Music IR v1.0.0 Piano Playback Engine Foundation (Phase 05.5).
 *
 * UI-independent core package providing:
 * - Multi-tempo piecewise `PlaybackTimeline` driven directly by `@mis/music-ir`
 * - Deterministic `compileScoreEvents` & `SustainPedalController` (MIDI CC64)
 * - Drift-free Web Audio `LookAheadScheduler` & strict state-machine `PianoPlaybackEngine`
 * - Pluggable `PianoAudioRenderer` port + zero-asset `WebAudioPianoSynthesizer`
 * - Framework-agnostic `createPlaybackUiAdapter` & `createWebAudioPlaybackEngine`
 */

export * from './types.js';
export * from './timeline/playback-timeline.js';
export * from './events/event-compiler.js';
export * from './events/sustain-pedal.js';
export * from './audio/piano-audio-renderer.js';
export * from './audio/web-audio-piano-synthesizer.js';
export * from './adapters/audio-clock.js';
export * from './adapters/ui-state-adapter.js';
export * from './scheduler/lookahead-scheduler.js';
export * from './scheduler/playback-engine.js';
export * from './samples/index.js';
