/**
 * @mis/music-ir — Canonical Music Intermediate Representation (Music IR) v1.0.0
 *
 * Standalone, zero-dependency domain package shared across Backend (`@mis/api`),
 * Frontend (`@mis/web`, `@mis/admin`), and future MIDI/MusicXML/Playback/Editor tools.
 */

export * from './types.js';
export * from './timeline.js';
export * from './validators.js';
export * from './converter.js';
export * from './revision-diff.js';
export * from './migrations.js';
export * from './serialization.js';
