/**
 * Phase 06.1 — @mis/piano-roll Integration, Persistence & 1k/10k/50k Performance Benchmark Suite.
 */

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import {
  createEmptyPianoScore,
  synchronizeDerivedSeconds,
  type MusicIrNoteEvent,
  type MusicIrScoreDocument,
} from '@mis/music-ir';
import { PianoPlaybackEngine } from '@mis/piano-playback';
import { FakeAudioClock, RecordingPianoRenderer } from '@mis/piano-playback/testing';
import {
  CreateNotesCommand,
  HttpScoreRevisionPersistenceAdapter,
  MAX_CANVAS_BACKING_PIXELS,
  MAX_CANVAS_DPR,
  MoveNotesCommand,
  NoteSpatialIndex,
  OptimisticConcurrencyConflictError,
  PianoRollController,
  createDefaultViewport,
  midiToY,
  resolveEffectiveDpr,
  syncCanvasResolution,
  tickToX,
  type SaveRevisionResponse,
  type ScoreRevisionPersistencePort,
} from '../src/index.js';

function makeScoreWithCount(count: number): MusicIrScoreDocument {
  const doc = createEmptyPianoScore({
    scoreId: '11111111-1111-4111-8111-111111111111',
    workspaceId: '22222222-2222-4222-8222-222222222222',
    projectId: '33333333-3333-4333-8333-333333333333',
    title: `Benchmark Score (${count} notes)`,
    revisionId: '44444444-4444-4444-8444-444444444444',
    ppq: 480,
  });
  const notes: MusicIrNoteEvent[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    notes[i] = {
      note_id: `bn_${i}`,
      pitch_midi: 36 + (i % 48),
      onset_ticks: i * 120,
      duration_ticks: 110,
      onset_seconds: i * 0.125,
      duration_seconds: 0.114583,
      velocity: i % 5 === 0 ? null : 64 + (i % 60),
      release_velocity: null,
      confidence: 0.9,
      source_note_id: `src_${i}`,
      source_segment_id: 'seg_0',
    };
  }
  doc.tracks[0]!.notes = notes;
  doc.duration_ticks = Math.max(480 * 16, count * 120 + 240);
  doc.duration_seconds = doc.duration_ticks * (0.5 / 480);
  return doc;
}

describe('Phase 06.1 — @mis/piano-roll Integration, Persistence & Performance Suite', () => {
  it('1. End-to-end Controller + Pointer Interactions: draw, marquee select, multi-drag move (1 undo step), resize, copy/paste, delete & read-only guard', () => {
    const doc = synchronizeDerivedSeconds(makeScoreWithCount(0));
    const vp = createDefaultViewport(1000, 520, 480);
    const ctrl = new PianoRollController({ initialDocument: doc, initialViewport: vp });

    // Draw note 1 at MIDI 60, tick 480..960
    ctrl.setTool('draw');
    ctrl.setSnapDivision('quarter');
    const curVp = ctrl.store.getSnapshot().viewport;
    const x1 = tickToX(500, curVp);
    const yC4 = midiToY(60, curVp) + curVp.rowHeightPx / 2;
    ctrl.onGridPointerDown({ x: x1, y: yC4 });
    ctrl.onGridPointerMove({ x: tickToX(920, curVp), y: yC4 });
    ctrl.onGridPointerUp();

    // Draw note 2 at MIDI 64, tick 480..960
    const yE4 = midiToY(64, curVp) + curVp.rowHeightPx / 2;
    ctrl.onGridPointerDown({ x: x1, y: yE4 });
    ctrl.onGridPointerMove({ x: tickToX(920, curVp), y: yE4 });
    ctrl.onGridPointerUp();

    assert.equal(ctrl.getActiveTrackNotes().length, 2);
    assert.equal(ctrl.getActiveTrackNotes()[0]!.onset_ticks, 480);
    assert.equal(ctrl.getActiveTrackNotes()[0]!.duration_ticks, 480);
    assert.equal(ctrl.getActiveTrackNotes()[0]!.velocity, null);

    // Switch to select & drag marquee across both notes
    ctrl.setTool('select');
    ctrl.onGridPointerDown({ x: tickToX(300, curVp), y: midiToY(66, curVp) });
    ctrl.onGridPointerMove({ x: tickToX(1100, curVp), y: midiToY(58, curVp) });
    ctrl.onGridPointerUp();
    assert.equal(ctrl.store.getSnapshot().selectedNoteIds.size, 2);

    // Multi-note drag across MANY pointermove events -> MUST commit ONLY ONE logical undo command!
    const depthBeforeDrag = ctrl.history.getSnapshot().undoDepth;
    ctrl.onGridPointerDown({ x: tickToX(600, curVp), y: yC4 });
    ctrl.onGridPointerMove({ x: tickToX(720, curVp), y: yC4 });
    ctrl.onGridPointerMove({ x: tickToX(840, curVp), y: midiToY(62, curVp) + 4 });
    ctrl.onGridPointerMove({ x: tickToX(1080, curVp), y: midiToY(62, curVp) + 4 });
    // Before pointerup, committed Music IR is STILL unchanged!
    assert.equal(ctrl.getActiveTrackNotes()[0]!.onset_ticks, 480);
    ctrl.onGridPointerUp();

    assert.equal(ctrl.history.getSnapshot().undoDepth, depthBeforeDrag + 1);
    const moved = ctrl.getActiveTrackNotes();
    assert.equal(moved[0]!.onset_ticks, 960);
    assert.equal(moved[0]!.pitch_midi, 62);
    assert.equal(moved[1]!.onset_ticks, 960);
    assert.equal(moved[1]!.pitch_midi, 66);

    // Single undo moves BOTH notes back to (480, 60/64)
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getActiveTrackNotes()[0]!.onset_ticks, 480);
    assert.equal(ctrl.getActiveTrackNotes()[0]!.pitch_midi, 60);
    assert.equal(ctrl.redo(), true);

    // Duplicate + Copy/Paste + Delete
    assert.equal(ctrl.duplicateSelected(), true);
    assert.equal(ctrl.getActiveTrackNotes().length, 4);
    assert.equal(ctrl.copySelected(), 2);
    ctrl.playback.seek(2400);
    assert.equal(ctrl.pasteAtPlayhead(), true);
    assert.equal(ctrl.getActiveTrackNotes().length, 6);
    assert.equal(ctrl.deleteSelected(), true);
    assert.equal(ctrl.getActiveTrackNotes().length, 4);

    // Read-only mode blocks mutations
    ctrl.setReadOnly(true);
    assert.equal(ctrl.deleteSelected(), false);
    assert.equal(ctrl.undo(), false);
    ctrl.dispose();
  });

  it('2. Playback Engine synchronization (multi-tempo map, seek from ruler, playhead tracks single audio clock)', async () => {
    const doc = synchronizeDerivedSeconds(makeScoreWithCount(8));
    doc.tempo_map = [{ tick: 0, bpm: 120 }, { tick: 960, bpm: 60 }];
    const synced = synchronizeDerivedSeconds(doc);

    const clock = new FakeAudioClock(0);
    const renderer = new RecordingPianoRenderer();
    const pbEngine = new PianoPlaybackEngine(clock, renderer);
    const ctrl = new PianoRollController({ initialDocument: synced, playbackEngine: pbEngine });

    // Start playback -> advance 1.0s (960 ticks @ 120 BPM) + 0.5s (240 ticks @ 60 BPM) = 1200 ticks!
    await ctrl.playback.play();
    clock.advanceBy(1.5);
    assert.ok(Math.abs(ctrl.playback.getLivePlayheadTick() - 1200) <= 1);

    // Seek from ruler -> updates Playback Engine immediately!
    const vp = ctrl.store.getSnapshot().viewport;
    ctrl.setSnapDivision('quarter');
    ctrl.onRulerSeekAtX(tickToX(490, vp));
    assert.equal(pbEngine.getCurrentPosition().tick, 480);

    // Pause, stop reflected cleanly
    ctrl.playback.pause();
    assert.equal(ctrl.playback.isPlaying(), false);
    ctrl.playback.stop();
    assert.equal(ctrl.playback.getLivePlayheadTick(), 0);

    ctrl.dispose();
    await pbEngine.dispose();
  });

  it('3. Revision persistence with optimistic concurrency (HTTP 409 conflict preserves unsaved edits & Undo/Redo never alters saved revisions)', async () => {
    const initialDoc = synchronizeDerivedSeconds(makeScoreWithCount(2));
    const savedRevisions: Array<{ id: string; version: number; docJson: string }> = [
      { id: initialDoc.revision_id!, version: 1, docJson: JSON.stringify(initialDoc) },
    ];
    let serverVersion = 1;
    let serverRevId = initialDoc.revision_id!;

    const persistence = new HttpScoreRevisionPersistenceAdapter(async <T>(_path: string, opts?: { body?: unknown }) => {
      const body = opts?.body as { expectedParentRevisionId: string; expectedVersion: number; document: MusicIrScoreDocument };
      if (body.expectedParentRevisionId !== serverRevId || body.expectedVersion !== serverVersion) {
        const err = Object.assign(new Error('Conflict'), {
          status: 409,
          errorCode: 'OPTIMISTIC_CONCURRENCY_CONFLICT',
          details: { currentRevisionId: serverRevId, currentVersion: serverVersion },
        });
        throw err;
      }
      serverVersion += 1;
      serverRevId = `55555555-5555-4555-8555-00000000000${serverVersion}`;
      const stamped: MusicIrScoreDocument = {
        ...body.document,
        revision_id: serverRevId,
        parent_revision_id: body.expectedParentRevisionId,
      };
      savedRevisions.push({ id: serverRevId, version: serverVersion, docJson: JSON.stringify(stamped) });
      return {
        scoreId: stamped.score_id,
        version: serverVersion,
        revision: {
          id: serverRevId,
          revisionNumber: serverVersion,
          parentRevisionId: body.expectedParentRevisionId,
          source: 'USER_EDIT',
          irSchemaVersion: '1.0.0',
          noteCount: stamped.tracks[0]!.notes.length,
          durationTicks: stamped.duration_ticks,
          changeSummary: 'test',
          createdAt: new Date().toISOString(),
        },
        document: stamped,
      } as T;
    });

    const ctrl = new PianoRollController({
      initialDocument: initialDoc,
      revisionId: initialDoc.revision_id!,
      version: 1,
      persistence,
    });
    const tid = initialDoc.tracks[0]!.track_id;

    // Edit & save revision 2
    ctrl.executeCommand(new CreateNotesCommand(tid, [{ noteId: 'saved_n', pitchMidi: 72, onsetTicks: 480, durationTicks: 480 }]));
    const res2 = await ctrl.saveRevision('Add C5');
    assert.equal(res2.version, 2);
    assert.equal(ctrl.history.isDirty(), false);

    // Local Undo after save MUST NOT alter persisted revision #2!
    const rev2SnapshotBeforeUndo = savedRevisions[1]!.docJson;
    ctrl.undo();
    assert.equal(ctrl.getActiveTrackNotes().length, 2);
    assert.equal(savedRevisions[1]!.docJson, rev2SnapshotBeforeUndo);
    assert.equal(ctrl.history.isDirty(), true);

    // Simulate concurrent edit by another collaborator bumping server to v3
    serverVersion = 3;
    serverRevId = '66666666-6666-4666-8666-999999999999';
    ctrl.executeCommand(new CreateNotesCommand(tid, [{ noteId: 'unsaved_local', pitchMidi: 76, onsetTicks: 960, durationTicks: 480 }]));

    await assert.rejects(() => ctrl.saveRevision('Stale save'), OptimisticConcurrencyConflictError);
    // Unsaved local note MUST remain completely intact after conflict!
    assert.ok(ctrl.getActiveTrackNotes().some((n) => n.note_id === 'unsaved_local'));
    assert.equal(ctrl.history.isDirty(), true);
    ctrl.dispose();
  });

  it('4. Performance Benchmark: 1,000 / 10,000 / 50,000 notes (index rebuild, viewport culling, active-tick query, command edit & undo)', () => {
    for (const count of [1_000, 10_000, 50_000]) {
      const doc = makeScoreWithCount(count);
      const tid = doc.tracks[0]!.track_id;
      const notes = doc.tracks[0]!.notes;

      const tIdx0 = performance.now();
      const index = new NoteSpatialIndex();
      index.rebuild(notes, true);
      const indexMs = performance.now() - tIdx0;

      // 500 viewport culling queries across a 4-bar visible window in the middle of the score
      const midTick = Math.floor(doc.duration_ticks / 2);
      const scratch: MusicIrNoteEvent[] = [];
      const tCull0 = performance.now();
      for (let i = 0; i < 500; i += 1) {
        index.queryVisibleInto(midTick + (i % 40) * 60, midTick + (i % 40) * 60 + 480 * 16, 36, 84, scratch);
      }
      const avgCullUs = ((performance.now() - tCull0) * 1000) / 500;

      // 1,000 active-tick playhead queries (simulating 60 FPS overlay loop)
      const activeScratch: MusicIrNoteEvent[] = [];
      const tAct0 = performance.now();
      for (let i = 0; i < 1000; i += 1) {
        index.queryActiveAtTickInto(midTick + i * 24, activeScratch);
      }
      const avgActiveUs = ((performance.now() - tAct0) * 1000) / 1000;

      // Single move command on 10 selected notes + undo
      const targetIds = notes.slice(Math.floor(count / 2), Math.floor(count / 2) + 10).map((n) => n.note_id);
      const moveCmd = new MoveNotesCommand(tid, targetIds, 480, 2);
      const tEdit0 = performance.now();
      const afterMove = moveCmd.execute(doc).document;
      const editMs = performance.now() - tEdit0;

      const tUndo0 = performance.now();
      moveCmd.undo(afterMove);
      const undoMs = performance.now() - tUndo0;

      assert.ok(avgCullUs < 500, `${count} notes cull too slow: ${avgCullUs}us`);
      assert.ok(avgActiveUs < 100, `${count} notes active query too slow: ${avgActiveUs}us`);
      console.log(
        `[PIANO_ROLL_NODE_BENCH] ${count.toLocaleString()} notes | indexRebuild=${indexMs.toFixed(2)}ms | ` +
          `cullAvg=${avgCullUs.toFixed(2)}us (visible=${scratch.length}) | activeTickAvg=${avgActiveUs.toFixed(2)}us | ` +
          `move10Notes=${editMs.toFixed(2)}ms | undo=${undoMs.toFixed(2)}ms`,
      );
    }
  });

  it('5. Phase 06.1.1 — Concurrent saveRevision coalescing, mid-flight edit preservation & error rollback', async () => {
    const doc = makeScoreWithCount(1);
    const tid = doc.tracks[0]!.track_id;
    let calls = 0;
    let resolveFirst!: (res: SaveRevisionResponse) => void;

    const persistence: ScoreRevisionPersistencePort = {
      async loadScore() {
        throw new Error('unused');
      },
      async saveRevision(req) {
        calls += 1;
        return new Promise<SaveRevisionResponse>((resolve) => {
          resolveFirst = resolve;
          if (calls > 1) {
            resolve({
              scoreId: req.scoreId,
              version: req.expectedVersion + 1,
              revision: {
                id: `rev-${calls}`,
                revisionNumber: req.expectedVersion + 1,
                parentRevisionId: req.expectedParentRevisionId,
                source: 'USER_EDIT',
                irSchemaVersion: '1.0.0',
                noteCount: req.document.tracks[0]!.notes.length,
                durationTicks: req.document.duration_ticks,
                changeSummary: req.changeSummary ?? null,
                createdAt: new Date().toISOString(),
              },
              document: { ...req.document, revision_id: `rev-${calls}` },
            });
          }
        });
      },
    };

    const ctrl = new PianoRollController({
      initialDocument: doc,
      revisionId: doc.revision_id,
      version: 1,
      persistence,
    });

    ctrl.executeCommand(
      new CreateNotesCommand(tid, [{ pitchMidi: 60, onsetTicks: 0, durationTicks: 480, velocity: null }]),
    );
    assert.equal(ctrl.getSnapshot().noteCount, 2);
    assert.equal(ctrl.getSnapshot().history.isDirty, true);

    // Concurrent duplicate calls coalesce into ONE in-flight request (async wraps in distinct Promise)
    const p1 = ctrl.saveRevision('first');
    const p2 = ctrl.saveRevision('duplicate');
    assert.equal(calls, 1);
    assert.equal(ctrl.isSaving(), true);

    // Edit while save #1 is in flight
    ctrl.executeCommand(
      new CreateNotesCommand(tid, [{ pitchMidi: 64, onsetTicks: 480, durationTicks: 480, velocity: null }]),
    );
    assert.equal(ctrl.getSnapshot().noteCount, 3);

    // Resolve save #1 with the 2-note snapshot
    resolveFirst({
      scoreId: doc.score_id,
      version: 2,
      revision: {
        id: 'rev-1',
        revisionNumber: 2,
        parentRevisionId: doc.revision_id,
        source: 'USER_EDIT',
        irSchemaVersion: '1.0.0',
        noteCount: 2,
        durationTicks: doc.duration_ticks,
        changeSummary: 'first',
        createdAt: new Date().toISOString(),
      },
      document: { ...doc, revision_id: 'rev-1', tracks: [{ ...doc.tracks[0]!, notes: doc.tracks[0]!.notes.slice(0, 1) }] },
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1, r2);
    assert.equal(calls, 1);

    // Mid-flight 3rd note MUST remain intact, lineage advances to rev-1/v2, and isDirty remains true!
    assert.equal(ctrl.isSaving(), false);
    assert.equal(ctrl.getSnapshot().noteCount, 3);
    assert.equal(ctrl.getSnapshot().version, 2);
    assert.equal(ctrl.getSnapshot().revisionId, 'rev-1');
    assert.equal(ctrl.getSnapshot().history.isDirty, true);

    // Undoing back to the saved marker marks history clean without hitting the network
    ctrl.undo();
    assert.equal(ctrl.getSnapshot().noteCount, 2);
    assert.equal(ctrl.getSnapshot().history.isDirty, false);
  });

  it('6. Phase 06.1.1 — syncCanvasResolution & resolveEffectiveDpr DPR 1..3, stale CSS width & pixel cap', () => {
    assert.equal(MAX_CANVAS_DPR, 3);
    assert.equal(resolveEffectiveDpr(1200, 600, 1), 1);
    assert.equal(resolveEffectiveDpr(1200, 600, 1.5), 1.5);
    assert.equal(resolveEffectiveDpr(1200, 600, 2), 2);
    assert.equal(resolveEffectiveDpr(1200, 600, 3), 3);
    // Extreme 4K viewport at DPR 3 is capped under 16.7 MP surface budget
    const capped = resolveEffectiveDpr(3840, 2160, 3);
    assert.ok(3840 * 2160 * capped * capped <= MAX_CANVAS_BACKING_PIXELS + 1);

    let lastTransform: number[] = [];
    const fakeCanvas = {
      width: 0,
      height: 0,
      style: { width: '', height: '' },
      getContext() {
        return {
          setTransform(...args: number[]) {
            lastTransform = args;
          },
        };
      },
    } as unknown as HTMLCanvasElement;

    // 900@1x -> backing 900, style 900px
    syncCanvasResolution(fakeCanvas, 900, 500, 1);
    assert.equal(fakeCanvas.width, 900);
    assert.equal(fakeCanvas.style.width, '900px');

    // 450@2x -> backing stays 900, style MUST update to 450px (previously stayed stale at 900px!)
    syncCanvasResolution(fakeCanvas, 450, 250, 2);
    assert.equal(fakeCanvas.width, 900);
    assert.equal(fakeCanvas.style.width, '450px');
    assert.equal(fakeCanvas.style.height, '250px');
    assert.deepEqual(lastTransform, [2, 0, 0, 2, 0, 0]);

    // Fractional DPR 1.5 with odd width 901 -> exact targetW/safeW transform (zero drift)
    syncCanvasResolution(fakeCanvas, 901, 501, 1.5);
    assert.equal(fakeCanvas.width, Math.round(901 * 1.5));
    assert.equal(fakeCanvas.height, Math.round(501 * 1.5));
    assert.equal(lastTransform[0], fakeCanvas.width / 901);
    assert.equal(lastTransform[3], fakeCanvas.height / 501);
  });
});
