/**
 * @mis/piano-roll — UI-Independent Professional Piano Roll Editor Foundation (Phase 06.1).
 *
 * Canonical Music IR v1.0.0 is the sole musical data source; all editing math, snapping,
 * commands, undo/redo history, spatial culling, layered Canvas 2D rendering, and playback/
 * revision adapters run independently of React or Next.js.
 */

export * from './core/pitch.js';
export * from './core/viewport.js';
export * from './core/coordinates.js';
export * from './core/snap.js';
export * from './core/timeline-grid.js';
export * from './state/editor-state.js';
export * from './commands/types.js';
export * from './commands/note-helpers.js';
export * from './commands/commands.js';
export * from './commands/expression-commands.js';
export * from './history/command-history.js';
export * from './performance/spatial-index.js';
export * from './performance/control-index.js';
export * from './renderer/theme.js';
export * from './renderer/canvas-renderer.js';
export * from './renderer/lane-renderer.js';
export * from './interactions/hit-test.js';
export * from './adapters/audition-controller.js';
export * from './adapters/revision-persistence.js';
export * from './adapters/playback-bridge.js';
export * from './adapters/piano-roll-controller.js';
