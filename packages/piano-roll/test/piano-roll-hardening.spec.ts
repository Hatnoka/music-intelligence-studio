/**
 * Phase 06.2.1 — Piano Roll Editor Hardening Tests (Audition Ownership, Velocity Null & Dispose).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createEmptyPianoScore, synchronizeDerivedSeconds } from '@mis/music-ir';
import { DEFAULT_VELOCITY_POLICY, PianoPlaybackEngine } from '@mis/piano-playback';
import { FakeAudioClock, RecordingPianoRenderer } from '@mis/piano-playback/testing';
import { NULL_VELOCITY_VISUAL_REF, PianoRollController } from '../src/index.js';

describe('Phase 06.2.1 — Piano Roll Hardening Suite', () => {
  it('1. Audition emits owner="audition", velocitySource="renderer_default", never steals/cancels playback, and dispose leaves 0 voices & 0 listeners', async () => {
    const doc = createEmptyPianoScore({
      scoreId: '11111111-1111-4111-8111-111111111111',
      workspaceId: '22222222-2222-4222-8222-222222222222',
      projectId: '33333333-3333-4333-8333-333333333333',
      title: 'Audition Isolation',
      ppq: 480,
    });
    doc.tracks[0]!.notes = [
      {
        // Literal colliding ID with PianoAuditionController's first generated noteId!
        note_id: 'audition_60_1',
        pitch_midi: 60,
        onset_ticks: 0,
        duration_ticks: 960,
        onset_seconds: 0,
        duration_seconds: 1,
        velocity: null,
        release_velocity: null,
        confidence: 0.9,
        source_note_id: 'bp_0',
        source_segment_id: 'seg_0',
      },
    ];
    doc.tracks[0]!.control_events = [
      { event_id: 'cc1', type: 'sustain_pedal', controller_number: 64, tick: 0, time_seconds: 0, value: 127 },
    ];
    doc.duration_ticks = 1920;
    const synced = synchronizeDerivedSeconds(doc);

    const clock = new FakeAudioClock(0);
    const renderer = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, renderer, {
      velocityPolicy: { defaultMidiVelocity: 55 },
    });
    const ctrl = new PianoRollController({
      initialDocument: synced,
      playbackEngine: engine,
      audioClock: clock,
      audioRenderer: renderer,
    });

    assert.equal(NULL_VELOCITY_VISUAL_REF, DEFAULT_VELOCITY_POLICY.defaultMidiVelocity);
    const unsub = ctrl.subscribe(() => undefined);

    await ctrl.playback.play();
    clock.advanceBy(0.1);
    assert.equal(renderer.getDiagnostics().playbackVoiceCount, 1);

    // Audition MIDI 60 (generates noteId "audition_60_1"!)
    ctrl.auditionKeyDown(60);
    assert.equal(renderer.getDiagnostics().playbackVoiceCount, 1);
    assert.equal(renderer.getDiagnostics().auditionVoiceCount, 1);
    assert.deepEqual(renderer.getActiveVoiceKeys(), ['audition:audition_60_1', 'playback:audition_60_1']);

    const audCmd = renderer.noteOns.find((n) => n.owner === 'audition');
    assert.ok(audCmd);
    assert.equal(audCmd.rawVelocity, null);
    assert.equal(audCmd.velocitySource, 'renderer_default');

    // Release audition while score CC64 is DOWN -> audition stops immediately, playback stays active!
    ctrl.auditionKeyUp(60);
    assert.equal(renderer.getDiagnostics().auditionVoiceCount, 0);
    assert.equal(renderer.getDiagnostics().playbackVoiceCount, 1);

    // Hold another audition key while stopping playback -> audition survives stop!
    ctrl.auditionKeyDown(72);
    ctrl.playback.stop();
    assert.equal(renderer.getDiagnostics().playbackVoiceCount, 0);
    assert.equal(renderer.getDiagnostics().pedalDown, false);
    assert.equal(renderer.getDiagnostics().auditionVoiceCount, 1);

    // Velocity null & provenance preserved in Music IR after play/stop & undo/redo
    assert.equal(ctrl.getDocument().tracks[0]!.notes[0]!.velocity, null);
    assert.equal(ctrl.getDocument().tracks[0]!.notes[0]!.source_note_id, 'bp_0');
    ctrl.setNoteVelocities([{ noteId: 'audition_60_1', velocity: 99 }]);
    assert.equal(ctrl.getDocument().tracks[0]!.notes[0]!.velocity, 99);
    ctrl.undo();
    assert.equal(ctrl.getDocument().tracks[0]!.notes[0]!.velocity, null);
    assert.equal(ctrl.getDocument().tracks[0]!.notes[0]!.source_note_id, 'bp_0');

    // Dispose full editor & engine -> 0 voices, 0 listeners, 0 timers, all nodes disposed
    unsub();
    const audRef = ctrl.audition!;
    ctrl.dispose();
    assert.equal(audRef.getListenerCount(), 0);
    assert.equal(renderer.getDiagnostics().activeVoiceCount, 0);
    await engine.dispose();
    assert.equal(engine.getDiagnostics().activeListenerCount, 0);
    assert.equal(clock.activeTimerCount, 0);
    assert.equal(renderer.getDiagnostics().totalNodesCreated, renderer.getDiagnostics().totalNodesDisposed);
  });
});
