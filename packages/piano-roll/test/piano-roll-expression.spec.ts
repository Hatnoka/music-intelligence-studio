/**
 * Phase 06.2 — Musical Expression & Performance Editing Unit + Integration Test Suite.
 *
 * Covers:
 * 1. Velocity Lane: null preservation, range validation, single/multi-note relative editing,
 *    untouched null AI notes staying null, explicit null reset, undo/redo restoring exact null,
 *    copy/paste/duplicate/delete consistency, and defaultNewNoteVelocity creation policy.
 * 2. Sustain Pedal (CC64) Lane: create, move (snapped/clamped/multi), update value, delete,
 *    undo/redo, duration_ticks expansion/contraction without clipping CC64, canonical ordering,
 *    same-timestamp OFF-before-ON ordering, validation, and ControlEventIndex queries.
 * 3. Piano Keyboard Audition: noteOn/noteOff, glissando, multi-touch shared pitch, pointer cancel/
 *    leave, release-before-async-resume cancellation (zero stuck noteOn), failed resume / non-running
 *    state guard, polyphony cap stealing, interruption release, dispose without closing shared
 *    clock/renderer, and zero Music IR / history / selection / isDirty mutation.
 * 4. Selective Dirty-Flag Redraw Isolation: velocity drag/commit triggers 0 grid/ruler/keyboard/
 *    overlay/CC64 redraws; CC64 edit triggers 0 notes/velocity/keyboard redraws; 60 playback
 *    frames trigger 0 velocity/CC64 canvas redraws (CSS translate3d playhead updates only).
 * 5. Playback Integration & Read-Only Guard: edited velocity & CC64 propagate into
 *    PianoPlaybackEngine (velocitySource 'music_ir' vs 'renderer_default', sustain hold/release,
 *    seek into pedal ON, loop without stuck sustain, stop cleanup); read-only blocks velocity/CC64
 *    mutations while still permitting live audition; 409 conflict preserves velocity & CC64 edits.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createEmptyPianoScore,
  synchronizeDerivedSeconds,
  validateMusicIr,
  type MusicIrControlEvent,
  type MusicIrNoteEvent,
  type MusicIrScoreDocument,
} from '@mis/music-ir';
import { PianoPlaybackEngine, type AudioClockPort, type AudioClockState } from '@mis/piano-playback';
import { FakeAudioClock, RecordingPianoRenderer } from '@mis/piano-playback/testing';
import {
  ControlEventIndex,
  CreateControlEventsCommand,
  DeleteControlEventsCommand,
  MoveControlEventsCommand,
  OptimisticConcurrencyConflictError,
  PianoAuditionController,
  PianoRollController,
  SetNoteVelocitiesCommand,
  UpdateControlEventValuesCommand,
  cc64ToLaneY,
  createDefaultViewport,
  laneYToCc64,
  laneYToVelocity,
  midiToY,
  tickToX,
  velocityToLaneY,
  type PianoRollCanvasRefs,
  type ScoreRevisionPersistencePort,
} from '../src/index.js';

function makeNote(
  id: string,
  pitch: number,
  onset: number,
  dur: number,
  velocity: number | null,
): MusicIrNoteEvent {
  return {
    note_id: id,
    pitch_midi: pitch,
    onset_ticks: onset,
    duration_ticks: dur,
    onset_seconds: onset * (0.5 / 480),
    duration_seconds: dur * (0.5 / 480),
    velocity,
    release_velocity: null,
    confidence: velocity === null ? 0.87 : null,
    source_note_id: velocity === null ? `bp_${id}` : null,
    source_segment_id: velocity === null ? 'seg_1' : null,
  };
}

function makeDoc(
  notes: MusicIrNoteEvent[] = [],
  controls: MusicIrControlEvent[] = [],
): MusicIrScoreDocument {
  const doc = createEmptyPianoScore({
    scoreId: '11111111-1111-4111-8111-111111111111',
    workspaceId: '22222222-2222-4222-8222-222222222222',
    projectId: '33333333-3333-4333-8333-333333333333',
    title: 'Phase 06.2 Expression Test',
    revisionId: '44444444-4444-4444-8444-444444444444',
    ppq: 480,
    tempoBpm: 120,
    timeSignature: { numerator: 4, denominator: 4 },
  });
  doc.tracks[0]!.notes = notes;
  doc.tracks[0]!.control_events = controls;
  const maxEnd = Math.max(
    480 * 8,
    ...notes.map((n) => n.onset_ticks + n.duration_ticks),
    ...controls.map((c) => c.tick),
  );
  doc.duration_ticks = maxEnd;
  return synchronizeDerivedSeconds(doc);
}

function makeMockCanvas(): HTMLCanvasElement {
  const noop = () => undefined;
  const ctx = new Proxy(
    {
      measureText: (text: string) => ({ width: text.length * 6 }),
    } as Record<string, unknown>,
    {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        return noop;
      },
      set(target, prop, value) {
        target[prop as string] = value;
        return true;
      },
    },
  );
  return {
    width: 0,
    height: 0,
    style: { width: '', height: '' },
    getContext: (kind: string) => (kind === '2d' ? ctx : null),
  } as unknown as HTMLCanvasElement;
}

function makeMockEl(): HTMLElement {
  return {
    style: { display: '', transform: '' },
  } as unknown as HTMLElement;
}

function makeDeferred() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Phase 06.2 — Musical Expression & Performance Editing Suite', () => {
  it('1. Velocity Lane: null preservation, validation, single & multi-note relative edit, undo/redo, copy/paste/duplicate/delete & defaultNewNoteVelocity policy', () => {
    const doc = makeDoc([
      makeNote('ai_null_1', 60, 0, 480, null),
      makeNote('n_60', 64, 480, 480, 60),
      makeNote('n_100', 67, 960, 480, 100),
      makeNote('ai_null_2', 72, 1440, 480, null),
    ]);
    const trackId = doc.tracks[0]!.track_id;
    const ctrl = new PianoRollController({
      initialDocument: doc,
      initialViewport: createDefaultViewport(1000, 500, 480),
    });

    // Null AI notes MUST stay null on load (never auto-converted to 80)
    assert.equal(ctrl.spatialIndex.getById('ai_null_1')?.velocity, null);
    assert.equal(ctrl.spatialIndex.getById('ai_null_2')?.velocity, null);
    assert.equal(ctrl.store.getSnapshot().defaultNewNoteVelocity, null);

    // Invalid velocity values rejected cleanly
    for (const bad of [0, -1, 128, 64.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => {
        new SetNoteVelocitiesCommand(trackId, [{ noteId: 'n_60', velocity: bad }]).execute(
          ctrl.getDocument(),
        );
      });
    }
    assert.throws(() => ctrl.setDefaultNewNoteVelocity(0));
    assert.throws(() => ctrl.setDefaultNewNoteVelocity(128));

    // Coordinate mapping round-trip
    const laneH = 120;
    for (const v of [1, 32, 64, 80, 100, 127]) {
      assert.equal(laneYToVelocity(velocityToLaneY(v, laneH), laneH), v);
    }

    // Single-note pointer drag on ai_null_1 sets explicit velocity; undo restores exact null
    const vp = ctrl.store.getSnapshot().viewport;
    ctrl.onVelocityPointerDown({
      x: tickToX(0, vp),
      y: velocityToLaneY(92, laneH),
      laneHeight: laneH,
    });
    ctrl.onVelocityPointerMove({
      x: tickToX(0, vp),
      y: velocityToLaneY(95, laneH),
      laneHeight: laneH,
    });
    ctrl.onVelocityPointerUp();
    assert.equal(ctrl.spatialIndex.getById('ai_null_1')?.velocity, 95);
    assert.equal(ctrl.spatialIndex.getById('ai_null_1')?.source_note_id, 'bp_ai_null_1');
    assert.equal(ctrl.spatialIndex.getById('ai_null_2')?.velocity, null);
    assert.doesNotThrow(() => validateMusicIr(ctrl.getDocument()));

    ctrl.undo();
    assert.equal(ctrl.spatialIndex.getById('ai_null_1')?.velocity, null);
    assert.equal(ctrl.getSnapshot().history.isDirty, false);

    // Multi-note relative drag: select n_60 (60), n_100 (100), and ai_null_2 (null).
    // Drag n_60 up by +15 -> n_60=75, n_100=115, ai_null_2 MUST remain null!
    ctrl.store.setSelection(['n_60', 'n_100', 'ai_null_2']);
    ctrl.onVelocityPointerDown({
      x: tickToX(480, vp),
      y: velocityToLaneY(60, laneH),
      laneHeight: laneH,
    });
    ctrl.onVelocityPointerMove({
      x: tickToX(480, vp),
      y: velocityToLaneY(75, laneH),
      laneHeight: laneH,
    });
    ctrl.onVelocityPointerUp();
    assert.equal(ctrl.spatialIndex.getById('n_60')?.velocity, 75);
    assert.equal(ctrl.spatialIndex.getById('n_100')?.velocity, 115);
    assert.equal(ctrl.spatialIndex.getById('ai_null_2')?.velocity, null);
    assert.doesNotThrow(() => validateMusicIr(ctrl.getDocument()));

    // Undo restores 60, 100, null
    ctrl.undo();
    assert.equal(ctrl.spatialIndex.getById('n_60')?.velocity, 60);
    assert.equal(ctrl.spatialIndex.getById('n_100')?.velocity, 100);
    assert.equal(ctrl.spatialIndex.getById('ai_null_2')?.velocity, null);

    // All-null multi-select drag assigns velocity to all selected null notes
    ctrl.store.setSelection(['ai_null_1', 'ai_null_2']);
    ctrl.onVelocityPointerDown({
      x: tickToX(0, vp),
      y: velocityToLaneY(88, laneH),
      laneHeight: laneH,
    });
    ctrl.onVelocityPointerUp();
    assert.equal(ctrl.spatialIndex.getById('ai_null_1')?.velocity, 88);
    assert.equal(ctrl.spatialIndex.getById('ai_null_2')?.velocity, 88);

    // Explicit null reset via setSelectedVelocities(null)
    ctrl.store.selectSingle('ai_null_2');
    ctrl.setSelectedVelocities(null);
    assert.equal(ctrl.spatialIndex.getById('ai_null_2')?.velocity, null);
    ctrl.undo();
    assert.equal(ctrl.spatialIndex.getById('ai_null_2')?.velocity, 88);
    ctrl.redo();
    assert.equal(ctrl.spatialIndex.getById('ai_null_2')?.velocity, null);

    // Copy/paste & duplicate preserve BOTH numeric and null velocities
    ctrl.store.setSelection(['n_60', 'ai_null_2']);
    assert.equal(ctrl.copySelected(), 2);
    ctrl.playback.seek(2400);
    assert.equal(ctrl.pasteAtPlayhead(), true);
    const pastedIds = [...ctrl.store.getSnapshot().selectedNoteIds];
    const pastedVels = pastedIds
      .map((id) => ctrl.spatialIndex.getById(id)!.velocity)
      .sort((a, b) => (a ?? -1) - (b ?? -1));
    assert.deepEqual(pastedVels, [null, 60]);

    assert.equal(ctrl.duplicateSelected(), true);
    const dupIds = [...ctrl.store.getSnapshot().selectedNoteIds];
    const dupVels = dupIds
      .map((id) => ctrl.spatialIndex.getById(id)!.velocity)
      .sort((a, b) => (a ?? -1) - (b ?? -1));
    assert.deepEqual(dupVels, [null, 60]);

    // Deleting a note removes it cleanly from the spatial index & velocity link
    ctrl.store.selectSingle('n_100');
    assert.equal(ctrl.deleteSelected(), true);
    assert.equal(ctrl.spatialIndex.getById('n_100'), undefined);

    // defaultNewNoteVelocity applies ONLY to newly drawn notes, NOT existing null notes
    ctrl.setDefaultNewNoteVelocity(96);
    assert.equal(ctrl.spatialIndex.getById('ai_null_2')?.velocity, null);
    ctrl.setTool('draw');
    ctrl.setSnapDivision('quarter');
    const yC5 = midiToY(72, vp) + vp.rowHeightPx / 2;
    ctrl.onGridPointerDown({ x: tickToX(6720, vp), y: yC5 });
    ctrl.onGridPointerUp();
    const drawnId = [...ctrl.store.getSnapshot().selectedNoteIds][0];
    assert.ok(drawnId);
    const drawn = ctrl.spatialIndex.getById(drawnId);
    assert.ok(drawn);
    assert.equal(drawn.onset_ticks, 6720);
    assert.equal(drawn.velocity, 96);
    assert.equal(ctrl.spatialIndex.getById('ai_null_2')?.velocity, null);
    assert.doesNotThrow(() => validateMusicIr(ctrl.getDocument()));

    ctrl.dispose();
  });

  it('2. Sustain Pedal (CC64) Lane: create, move, update value, delete, same-tick OFF-before-ON ordering, duration safety, validation & index', () => {
    const doc = makeDoc([makeNote('n1', 60, 0, 480, 90)]);
    const trackId = doc.tracks[0]!.track_id;

    // Validation rejections
    assert.throws(() => {
      new CreateControlEventsCommand(trackId, [{ tick: -1, value: 127 }]).execute(doc);
    });
    assert.throws(() => {
      new CreateControlEventsCommand(trackId, [{ tick: 0, value: 128 }]).execute(doc);
    });
    assert.throws(() => {
      new CreateControlEventsCommand(trackId, [{ tick: 0, value: -1 }]).execute(doc);
    });
    assert.throws(() => {
      new CreateControlEventsCommand(trackId, [{ tick: 0, value: 64.5 }]).execute(doc);
    });
    assert.throws(() => {
      new CreateControlEventsCommand(trackId, [
        { eventId: 'dup', tick: 0, value: 127 },
        { eventId: 'dup', tick: 480, value: 0 },
      ]).execute(doc);
    });

    // Coordinate round-trip
    for (const v of [0, 32, 63, 64, 100, 127]) {
      assert.equal(laneYToCc64(cc64ToLaneY(v, 100), 100), v);
    }

    const ctrl = new PianoRollController({
      initialDocument: doc,
      initialViewport: createDefaultViewport(1000, 500, 480),
    });

    // Click upper half -> ON (127), click lower half -> OFF (0), Shift+click -> exact value
    ctrl.setSnapDivision('quarter');
    const vp = ctrl.store.getSnapshot().viewport;
    ctrl.onCc64PointerDown({ x: tickToX(480, vp), y: cc64ToLaneY(110, 90), laneHeight: 90 });
    ctrl.onCc64PointerUp();
    ctrl.onCc64PointerDown({ x: tickToX(1920, vp), y: cc64ToLaneY(15, 90), laneHeight: 90 });
    ctrl.onCc64PointerUp();
    ctrl.onCc64PointerDown({
      x: tickToX(960, vp),
      y: cc64ToLaneY(82, 90),
      laneHeight: 90,
      shiftKey: true,
    });
    ctrl.onCc64PointerUp();

    const controls = ctrl.getActiveTrackControls();
    assert.equal(controls.length, 3);
    assert.deepEqual(
      controls.map((c) => ({ tick: c.tick, type: c.type, cc: c.controller_number, val: c.value })),
      [
        { tick: 480, type: 'sustain_pedal', cc: 64, val: 127 },
        { tick: 960, type: 'sustain_pedal', cc: 64, val: 82 },
        { tick: 1920, type: 'sustain_pedal', cc: 64, val: 0 },
      ],
    );
    assert.doesNotThrow(() => validateMusicIr(ctrl.getDocument()));

    // Same-timestamp re-pedaling: OFF (<64) sorts before ON (>=64)
    assert.equal(ctrl.createCc64Event(960, 0, 'cc_repedal_off'), true);
    const at960 = ctrl.getActiveTrackControls().filter((c) => c.tick === 960);
    assert.equal(at960.length, 2);
    assert.equal(at960[0]!.value, 0);
    assert.equal(at960[1]!.value, 82);

    // ControlEventIndex lookups
    const idx = new ControlEventIndex();
    idx.rebuild(ctrl.getActiveTrackControls());
    assert.equal(idx.getEffectiveEventBeforeTick(480), null);
    assert.equal(idx.getEffectiveEventBeforeTick(481)?.value, 127);
    assert.equal(idx.getEffectiveEventAtOrBeforeTick(960)?.value, 82); // ON after OFF at same tick
    assert.equal(idx.getEffectiveEventAtOrBeforeTick(2000)?.value, 0);

    // Double-click toggles ON -> OFF
    ctrl.onCc64DoubleClick({ x: tickToX(480, vp), y: cc64ToLaneY(127, 90), laneHeight: 90 });
    assert.equal(ctrl.getActiveTrackControls()[0]!.value, 0);
    ctrl.undo();
    assert.equal(ctrl.getActiveTrackControls()[0]!.value, 127);

    // CC64 beyond current duration_ticks expands duration_ticks; deleting a note does NOT clip CC64
    const farTick = 9600;
    assert.equal(ctrl.createCc64Event(farTick, 127, 'cc_far'), true);
    assert.ok(ctrl.getDocument().duration_ticks >= farTick);
    ctrl.store.selectSingle('n1');
    ctrl.deleteSelected();
    assert.ok(ctrl.getDocument().duration_ticks >= farTick);
    assert.doesNotThrow(() => validateMusicIr(ctrl.getDocument()));

    // Multi-select move clamped to >= 0 preserving relative spacing
    const firstId = ctrl.getActiveTrackControls()[0]!.event_id;
    const lastId = 'cc_far';
    ctrl.store.setControlSelection([firstId, lastId]);
    assert.equal(ctrl.moveSelectedCc64Events(-10000), true);
    assert.equal(ctrl.controlIndex.getById(firstId)?.tick, 0);
    assert.equal(ctrl.controlIndex.getById(lastId)?.tick, farTick - 480);

    // Update value & delete via keyboard Delete when CC64 selected
    assert.equal(ctrl.updateSelectedCc64Values(64), true);
    assert.equal(ctrl.controlIndex.getById(firstId)?.value, 64);
    assert.equal(ctrl.onKeyDown({ key: 'Delete' }), true);
    assert.equal(ctrl.controlIndex.getById(firstId), undefined);
    assert.equal(ctrl.controlIndex.getById(lastId), undefined);

    // Direct MoveControlEventsCommand / UpdateControlEventValuesCommand / DeleteControlEventsCommand undo
    ctrl.undo();
    assert.ok(ctrl.controlIndex.getById(lastId));
    assert.doesNotThrow(() => validateMusicIr(ctrl.getDocument()));

    const d2 = new MoveControlEventsCommand(trackId, [lastId], 120).execute(ctrl.getDocument());
    assert.equal(d2.changeKind, 'control_events');
    const d3 = new UpdateControlEventValuesCommand(trackId, [{ eventId: lastId, value: 0 }]).execute(
      d2.document,
    );
    assert.equal(d3.changeKind, 'control_events');
    const d4 = new DeleteControlEventsCommand(trackId, [lastId]).execute(d3.document);
    assert.equal(d4.changeKind, 'control_events');

    ctrl.dispose();
  });

  it('3. Piano Keyboard Audition: lifecycle, glissando, async resume cancellation, polyphony cap, interruption, shared-clock safety & zero document mutation', async () => {
    const deferred = makeDeferred();
    let clockState: AudioClockState = 'suspended';
    let clockDisposed = false;
    const mockClock: AudioClockPort = {
      get currentTime() {
        return 1.25;
      },
      get state() {
        return clockState;
      },
      async resume() {
        await deferred.promise;
        clockState = 'running';
      },
      async suspend() {
        clockState = 'suspended';
      },
      setInterval: () => 1,
      clearInterval: () => undefined,
      async dispose() {
        clockDisposed = true;
        clockState = 'closed';
      },
    };
    const renderer = new RecordingPianoRenderer();
    const audition = new PianoAuditionController(mockClock, renderer, {
      defaultVelocity: 90,
      maxSimultaneousKeys: 3,
    });

    // Release BEFORE async resume resolves -> ZERO orphaned noteOn, cancelledBeforeResumeCount === 1
    audition.noteOn(60);
    assert.deepEqual([...audition.getActivePitches()], [60]);
    assert.equal(renderer.noteOns.length, 0);
    audition.noteOff(60);
    assert.deepEqual([...audition.getActivePitches()], []);
    deferred.resolve();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(renderer.noteOns.length, 0);
    assert.equal(renderer.noteOffs.length, 0);
    assert.equal(audition.getDiagnostics().cancelledBeforeResumeCount, 1);

    // Now clock is running: polyphony cap = 3 steals oldest (60) when 67 is pressed
    audition.noteOn(60);
    audition.noteOn(62);
    audition.noteOn(64);
    assert.equal(renderer.noteOns.length, 3);
    assert.ok(renderer.noteOns[0]!.noteId.startsWith('audition_60_'));
    audition.noteOn(67);
    assert.deepEqual(audition.getDiagnostics().activePitches, [62, 64, 67]);
    assert.equal(renderer.noteOffs.length, 1);
    assert.equal(renderer.noteOffs[0]!.midiPitch, 60);

    // OS AudioContext interruption releases all active audition voices
    clockState = 'interrupted';
    audition.handleAudioStateChange('interrupted');
    assert.equal(audition.getDiagnostics().activeKeyCount, 0);
    assert.equal(audition.getDiagnostics().interruptionReleaseCount, 3);
    assert.equal(renderer.noteOffs.length, 4);

    // Failed resume or non-running resume removes ghost pitch without firing noteOn
    let failMode = true;
    const flakyClock: AudioClockPort = {
      ...mockClock,
      get state(): AudioClockState {
        return 'suspended';
      },
      async resume() {
        if (failMode) throw new Error('Autoplay blocked');
      },
    };
    const audFlaky = new PianoAuditionController(flakyClock, renderer);
    audFlaky.noteOn(72);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(audFlaky.getDiagnostics().activeKeyCount, 0);
    assert.equal(audFlaky.getDiagnostics().cancelledBeforeResumeCount, 1);
    failMode = false;
    audFlaky.noteOn(74);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(audFlaky.getDiagnostics().activeKeyCount, 0);
    assert.equal(audFlaky.getDiagnostics().cancelledBeforeResumeCount, 2);
    audFlaky.dispose();

    // dispose() releases held keys WITHOUT disposing shared clock or renderer
    clockState = 'running';
    audition.noteOn(69);
    audition.dispose();
    assert.equal(audition.getDiagnostics().activeKeyCount, 0);
    assert.equal(clockDisposed, false);
    assert.equal(renderer.getDiagnostics().disposed, false);
    assert.equal(renderer.noteOns.length, renderer.noteOffs.length);

    // Controller-level glissando + multi-touch + cancel + leave + zero Music IR mutation
    const clock = new FakeAudioClock(0);
    await clock.resume();
    const sharedRenderer = new RecordingPianoRenderer();
    const doc = makeDoc([makeNote('n1', 60, 0, 480, null)]);
    const initialJson = JSON.stringify(doc);
    const ctrl = new PianoRollController({
      initialDocument: doc,
      audioClock: clock,
      audioRenderer: sharedRenderer,
      initialViewport: createDefaultViewport(1000, 500, 480),
    });
    ctrl.store.selectSingle('n1');
    const vp = ctrl.store.getSnapshot().viewport;
    // White key right side (x=55) to avoid black key overlap
    const yC4 = midiToY(60, vp) + vp.rowHeightPx / 2;
    const yD4 = midiToY(62, vp) + vp.rowHeightPx / 2;
    ctrl.onKeyboardPointerDown({ x: 55, y: yC4, keyboardWidth: 64, pointerId: 1 });
    assert.deepEqual(ctrl.getSnapshot().activeAuditionPitches, [60]);
    // Second finger on same pitch C4
    ctrl.onKeyboardPointerDown({ x: 55, y: yC4, keyboardWidth: 64, pointerId: 2 });
    // Finger 1 glissandos to D4 -> C4 stays held by finger 2!
    ctrl.onKeyboardPointerMove({ x: 55, y: yD4, keyboardWidth: 64, pointerId: 1 });
    assert.deepEqual(ctrl.getSnapshot().activeAuditionPitches, [60, 62]);
    // Pointer cancel clears all
    ctrl.onKeyboardPointerCancel();
    assert.deepEqual(ctrl.getSnapshot().activeAuditionPitches, []);
    // Leave clears held key
    ctrl.onKeyboardPointerDown({ x: 55, y: yC4, keyboardWidth: 64, pointerId: 3 });
    ctrl.onKeyboardPointerLeave();
    assert.deepEqual(ctrl.getSnapshot().activeAuditionPitches, []);
    // Escape clears held key
    ctrl.auditionKeyDown(65);
    assert.equal(ctrl.onKeyDown({ key: 'Escape' }), true);
    assert.deepEqual(ctrl.getSnapshot().activeAuditionPitches, []);

    // Verify ZERO mutation to Music IR, history, or dirty flag
    assert.equal(JSON.stringify(ctrl.getDocument()), initialJson);
    assert.equal(ctrl.getSnapshot().history.isDirty, false);
    assert.equal(ctrl.getSnapshot().history.canUndo, false);

    ctrl.dispose();
    assert.equal(sharedRenderer.getDiagnostics().disposed, false);
  });

  it('4. Selective Dirty-Flag Redraw Isolation: velocity edit skips grid/ruler/keyboard/overlay/CC64; CC64 skips notes/velocity/keyboard; playback skips lanes', async () => {
    const doc = makeDoc([makeNote('n1', 60, 0, 960, 80), makeNote('n2', 64, 480, 480, 90)]);
    const clock = new FakeAudioClock(0);
    const engine = new PianoPlaybackEngine(clock, new RecordingPianoRenderer());
    const ctrl = new PianoRollController({
      initialDocument: doc,
      playbackEngine: engine,
      initialViewport: createDefaultViewport(1000, 500, 480),
    });
    const velPlayhead = makeMockEl();
    const ccPlayhead = makeMockEl();
    const refs: PianoRollCanvasRefs = {
      gridCanvas: makeMockCanvas(),
      notesCanvas: makeMockCanvas(),
      overlayCanvas: makeMockCanvas(),
      keyboardCanvas: makeMockCanvas(),
      rulerCanvas: makeMockCanvas(),
      velocityCanvas: makeMockCanvas(),
      cc64Canvas: makeMockCanvas(),
      velocityPlayheadEl: velPlayhead,
      cc64PlayheadEl: ccPlayhead,
      keyboardWidthPx: 64,
      rulerHeightPx: 32,
    };
    const unmount = ctrl.mountCanvases(refs);
    ctrl.store.selectSingle('n1');
    ctrl.renderFrame();

    const snapCounts = () => ({
      grid: ctrl.renderedGridPasses,
      notes: ctrl.renderedNotePasses,
      overlay: ctrl.renderedOverlayPasses,
      keyboard: ctrl.renderedKeyboardPasses,
      ruler: ctrl.renderedRulerPasses,
      vel: ctrl.renderedVelocityPasses,
      cc: ctrl.renderedCc64Passes,
    });

    // A. Velocity drag move -> ONLY velocityCanvas redraws (0 on all other 6 canvases!)
    const vp = ctrl.store.getSnapshot().viewport;
    ctrl.onVelocityPointerDown({ x: tickToX(0, vp), y: velocityToLaneY(80, 108), laneHeight: 108 });
    ctrl.renderFrame();
    const beforeDrag = snapCounts();
    ctrl.onVelocityPointerMove({ x: tickToX(0, vp), y: velocityToLaneY(115, 108), laneHeight: 108 });
    ctrl.renderFrame();
    const afterDrag = snapCounts();
    assert.equal(afterDrag.vel - beforeDrag.vel, 1);
    assert.equal(afterDrag.notes - beforeDrag.notes, 0);
    assert.equal(afterDrag.grid - beforeDrag.grid, 0);
    assert.equal(afterDrag.overlay - beforeDrag.overlay, 0);
    assert.equal(afterDrag.keyboard - beforeDrag.keyboard, 0);
    assert.equal(afterDrag.ruler - beforeDrag.ruler, 0);
    assert.equal(afterDrag.cc - beforeDrag.cc, 0);

    // B. Velocity commit (SetNoteVelocitiesCommand) -> ONLY velocityCanvas + notesCanvas!
    const beforeCommit = snapCounts();
    ctrl.onVelocityPointerUp();
    ctrl.renderFrame();
    const afterCommit = snapCounts();
    assert.equal(afterCommit.vel - beforeCommit.vel, 1);
    assert.equal(afterCommit.notes - beforeCommit.notes, 1);
    assert.equal(afterCommit.grid - beforeCommit.grid, 0);
    assert.equal(afterCommit.overlay - beforeCommit.overlay, 0);
    assert.equal(afterCommit.keyboard - beforeCommit.keyboard, 0);
    assert.equal(afterCommit.ruler - beforeCommit.ruler, 0);
    assert.equal(afterCommit.cc - beforeCommit.cc, 0);

    // C. CC64 create within duration -> ONLY cc64Canvas!
    const beforeCc = snapCounts();
    ctrl.createCc64Event(240, 127);
    ctrl.renderFrame();
    const afterCc = snapCounts();
    assert.equal(afterCc.cc - beforeCc.cc, 1);
    assert.equal(afterCc.notes - beforeCc.notes, 0);
    assert.equal(afterCc.vel - beforeCc.vel, 0);
    assert.equal(afterCc.grid - beforeCc.grid, 0);
    assert.equal(afterCc.keyboard - beforeCc.keyboard, 0);

    // D. 60 playback frames -> 0 velocityCanvas & 0 cc64Canvas redraws; playhead translate3d moves!
    await ctrl.playback.play();
    ctrl.renderFrame();
    const beforePlay = snapCounts();
    const initialTransform = velPlayhead.style.transform;
    for (let i = 0; i < 60; i += 1) {
      clock.advanceBy(1 / 60);
      ctrl.renderFrame();
    }
    const afterPlay = snapCounts();
    assert.equal(afterPlay.vel - beforePlay.vel, 0);
    assert.equal(afterPlay.cc - beforePlay.cc, 0);
    assert.equal(afterPlay.notes - beforePlay.notes, 0);
    assert.equal(afterPlay.grid - beforePlay.grid, 0);
    assert.notEqual(velPlayhead.style.transform, initialTransform);
    assert.equal(velPlayhead.style.transform, ccPlayhead.style.transform);

    ctrl.playback.stop();
    unmount();
    ctrl.dispose();
    await engine.dispose();
  });

  it('5. Playback Integration, Read-Only Guard & HTTP 409 Conflict Preservation', async () => {
    const clock = new FakeAudioClock(0);
    const renderer = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, renderer);
    const doc = makeDoc([
      makeNote('n_null', 60, 0, 240, null),
      makeNote('n_edit', 64, 480, 240, 50),
    ]);

    let failWith409 = false;
    const persistence: ScoreRevisionPersistencePort = {
      async loadScore() {
        throw new Error('unused');
      },
      async saveRevision(req) {
        if (failWith409) {
          throw new OptimisticConcurrencyConflictError(
            'stale',
            req.expectedParentRevisionId,
            'rev_7',
            7,
          );
        }
        return {
          scoreId: doc.score_id,
          version: 2,
          revision: {
            id: 'rev_2',
            revisionNumber: 2,
            parentRevisionId: doc.revision_id,
            source: 'USER_EDIT',
            irSchemaVersion: '1.0.0',
            noteCount: req.document.tracks[0]!.notes.length,
            durationTicks: req.document.duration_ticks,
            createdAt: new Date().toISOString(),
            changeSummary: null,
          },
          document: req.document,
        };
      },
    };

    const ctrl = new PianoRollController({
      initialDocument: doc,
      revisionId: doc.revision_id,
      version: 1,
      playbackEngine: engine,
      audioClock: clock,
      audioRenderer: renderer,
      persistence,
    });

    // Edit n_edit velocity to 118, leave n_null as null, add CC64 ON@0 & OFF@960
    ctrl.setNoteVelocities([{ noteId: 'n_edit', velocity: 118 }]);
    ctrl.createCc64Event(0, 127, 'p_on');
    ctrl.createCc64Event(960, 0, 'p_off');

    // Play and inspect exact velocity & sustain semantics
    await ctrl.playback.play();
    clock.advanceBy(1.2); // 1.2s at 120 BPM = 1152 ticks
    const onNull = renderer.noteOns.find((n) => n.noteId === 'n_null');
    const onEdit = renderer.noteOns.find((n) => n.noteId === 'n_edit');
    assert.ok(onNull && onEdit);
    assert.equal(onNull.rawVelocity, null);
    assert.equal(onNull.velocitySource, 'renderer_default');
    assert.equal(onEdit.rawVelocity, 118);
    assert.equal(onEdit.resolvedVelocity, 118);
    assert.equal(onEdit.velocitySource, 'music_ir');

    // Both notes must be sustained until pedal OFF at tick 960 (1.0s)
    const relNull = renderer.audibleReleases.find((r) => r.noteId === 'n_null');
    assert.ok(relNull);
    assert.equal(relNull.reason, 'pedal_up');
    assert.ok(Math.abs(relNull.audioTime - 1.0) < 0.02);
    assert.equal(renderer.getDiagnostics().pedalDown, false);

    // Seek into pedal ON (tick 240), pause/stop -> no stuck sustain!
    ctrl.playback.seek(240);
    await ctrl.playback.play();
    clock.advanceBy(0.05);
    assert.equal(renderer.getDiagnostics().pedalDown, true);
    ctrl.playback.stop();
    assert.equal(renderer.getDiagnostics().pedalDown, false);

    // Loop inside pedal ON region (0..480) -> wrap clears sustain cleanly
    engine.setLoop(0, 480);
    await ctrl.playback.play();
    clock.advanceBy(0.9);
    ctrl.playback.stop();
    assert.equal(renderer.getDiagnostics().pedalDown, false);

    // HTTP 409 conflict preserves both velocity & CC64 edits and dirty flag
    failWith409 = true;
    await assert.rejects(() => ctrl.saveRevision(), OptimisticConcurrencyConflictError);
    assert.equal(ctrl.spatialIndex.getById('n_edit')?.velocity, 118);
    assert.equal(ctrl.spatialIndex.getById('n_null')?.velocity, null);
    assert.equal(ctrl.getActiveTrackControls().length, 2);
    assert.equal(ctrl.getSnapshot().history.isDirty, true);

    // Read-only blocks velocity & CC64 mutations while STILL permitting live audition!
    await clock.resume();
    ctrl.setReadOnly(true);
    assert.equal(ctrl.setNoteVelocities([{ noteId: 'n_edit', velocity: 40 }]), false);
    assert.equal(ctrl.createCc64Event(1440, 127), false);
    assert.equal(ctrl.spatialIndex.getById('n_edit')?.velocity, 118);
    assert.equal(ctrl.getActiveTrackControls().length, 2);
    const noteOnsBeforeAud = renderer.noteOns.length;
    ctrl.auditionKeyDown(72);
    assert.equal(renderer.noteOns.length, noteOnsBeforeAud + 1);
    ctrl.auditionKeyUp(72);
    assert.equal(ctrl.getSnapshot().activeAuditionPitches.length, 0);

    ctrl.dispose();
    await engine.dispose();
  });
});
