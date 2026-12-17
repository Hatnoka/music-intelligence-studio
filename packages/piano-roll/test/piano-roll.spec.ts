/**
 * Phase 06.1 — @mis/piano-roll Pure Unit Tests (Zero DOM / Zero React).
 *
 * Covers:
 * - 88-key MIDI pitch mapping & SPN octave convention (C4 = 60, A0 = 21, C8 = 108, 52 white / 36 black)
 * - Viewport cursor-anchored zoom, scroll clamping, fitToNotes, coordinate transforms
 * - Snap-to-grid across all 11 straight & triplet subdivisions + mid-piece meter changes + 960 PPQ
 * - Multi-meter & multi-tempo visible timeline grid generator & density thinning
 * - Create / Move / Resize (left & right) / Delete / Duplicate / Paste / Composite commands
 *   (strict immutability, null velocity preserved, AI provenance preserved, validateMusicIr pass)
 * - CommandHistory undo/redo, bounded depth, grouping, dirty tracking across save/undo/branch
 * - NoteSpatialIndex O(log N + K) viewport culling including ultra-long sustained notes
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createEmptyPianoScore,
  synchronizeDerivedSeconds,
  validateMusicIr,
  type MusicIrNoteEvent,
  type MusicIrScoreDocument,
} from '@mis/music-ir';
import {
  ALL_SNAP_DIVISIONS,
  CommandHistory,
  CreateNotesCommand,
  DeleteNotesCommand,
  DuplicateNotesCommand,
  MIDDLE_C_MIDI,
  MoveNotesCommand,
  NoteSpatialIndex,
  PIANO_88_KEYS,
  PIANO_BLACK_KEY_COUNT,
  PIANO_KEY_COUNT,
  PIANO_WHITE_KEY_COUNT,
  PIANO_WHITE_KEY_SPANS,
  PasteNotesCommand,
  PianoRollCommandError,
  ResizeNotesCommand,
  computeVisibleGrid,
  createDefaultViewport,
  fitViewportToNotes,
  getSnapStepTicks,
  isBlackKey,
  midiToPitchLabel,
  midiToY,
  snapTickToGrid,
  tickToX,
  xToIntegerTick,
  yToMidi,
  zoomHorizontalAt,
  zoomVerticalAt,
} from '../src/index.js';

function makeBaseScore(notes: MusicIrNoteEvent[] = []): MusicIrScoreDocument {
  const doc = createEmptyPianoScore({
    scoreId: '11111111-1111-4111-8111-111111111111',
    workspaceId: '22222222-2222-4222-8222-222222222222',
    projectId: '33333333-3333-4333-8333-333333333333',
    title: 'Unit Test Piano Score',
    revisionId: '44444444-4444-4444-8444-444444444444',
    ppq: 480,
  });
  doc.tracks[0]!.notes = notes;
  doc.duration_ticks = 480 * 16;
  return synchronizeDerivedSeconds(doc);
}

describe('Phase 06.1 — @mis/piano-roll Pure Unit Tests', () => {
  it('1. 88-key piano pitch model & SPN convention (A0..C8, 52 white / 36 black, proportional spans)', () => {
    assert.equal(PIANO_KEY_COUNT, 88);
    assert.equal(PIANO_88_KEYS.length, 88);
    assert.equal(PIANO_WHITE_KEY_COUNT, 52);
    assert.equal(PIANO_BLACK_KEY_COUNT, 36);
    assert.equal(PIANO_WHITE_KEY_SPANS.length, 52);

    assert.equal(midiToPitchLabel(21), 'A0');
    assert.equal(midiToPitchLabel(MIDDLE_C_MIDI), 'C4');
    assert.equal(midiToPitchLabel(69), 'A4');
    assert.equal(midiToPitchLabel(108), 'C8');
    assert.equal(isBlackKey(60), false);
    assert.equal(isBlackKey(61), true);
    assert.equal(isBlackKey(64), false);
    assert.equal(isBlackKey(65), false);

    // Top row is C8 (108), bottom row is A0 (21)
    assert.equal(PIANO_88_KEYS[0]!.midi, 108);
    assert.equal(PIANO_88_KEYS[87]!.midi, 21);

    // Every white key span is strictly ordered and covers [0..88] contiguously with zero gaps/overlaps
    for (let i = 0; i < PIANO_WHITE_KEY_SPANS.length; i += 1) {
      const span = PIANO_WHITE_KEY_SPANS[i]!;
      assert.ok(span.bottomRowUnit > span.topRowUnit);
      if (i > 0) {
        const prev = PIANO_WHITE_KEY_SPANS[i - 1]!;
        assert.equal(span.topRowUnit, prev.bottomRowUnit, `Gap/overlap between ${prev.label} and ${span.label}`);
      }
    }
    assert.equal(PIANO_WHITE_KEY_SPANS[0]!.topRowUnit, 0);
    assert.equal(PIANO_WHITE_KEY_SPANS[51]!.bottomRowUnit, 88);
  });

  it('2. Coordinate transformations & cursor-anchored horizontal/vertical zoom', () => {
    const vp = createDefaultViewport(1000, 500, 480);
    const totalTicks = 480 * 64;

    // Round-trip tick <-> x and midi <-> y
    for (const tick of [0, 120, 480, 1920, 4320]) {
      assert.equal(xToIntegerTick(tickToX(tick, vp), vp), tick);
    }
    for (const midi of [21, 36, 60, 61, 84, 108]) {
      const midY = midiToY(midi, vp) + vp.rowHeightPx * 0.5;
      assert.equal(yToMidi(midY, vp), midi);
    }

    // Cursor-anchored horizontal zoom keeps exact tick under anchorX pinned!
    const anchorX = 340;
    const tickBefore = (vp.scrollX + anchorX) / vp.pixelsPerTick;
    const zoomed = zoomHorizontalAt(vp, 1.8, anchorX, totalTicks);
    const tickAfter = (zoomed.scrollX + anchorX) / zoomed.pixelsPerTick;
    assert.ok(Math.abs(tickAfter - tickBefore) < 0.01, `Anchor drifted: ${tickBefore} -> ${tickAfter}`);

    // Cursor-anchored vertical zoom keeps exact pitch row under anchorY pinned!
    const anchorY = 210;
    const rowBefore = (vp.scrollY + anchorY) / vp.rowHeightPx;
    const zoomedV = zoomVerticalAt(vp, 1.5, anchorY, totalTicks);
    const rowAfter = (zoomedV.scrollY + anchorY) / zoomedV.rowHeightPx;
    assert.ok(Math.abs(rowAfter - rowBefore) < 0.01);

    // Fit to notes frames pitch & time span cleanly
    const fitted = fitViewportToNotes(
      vp,
      [
        {
          note_id: 'f1',
          pitch_midi: 48,
          onset_ticks: 960,
          duration_ticks: 480,
          onset_seconds: null,
          duration_seconds: null,
          velocity: null,
          release_velocity: null,
          confidence: null,
          source_note_id: null,
          source_segment_id: null,
        },
        {
          note_id: 'f2',
          pitch_midi: 72,
          onset_ticks: 3840,
          duration_ticks: 960,
          onset_seconds: null,
          duration_seconds: null,
          velocity: 90,
          release_velocity: null,
          confidence: null,
          source_note_id: null,
          source_segment_id: null,
        },
      ],
      480 * 16,
      480,
    );
    assert.ok(tickToX(960, fitted) >= 0);
    assert.ok(tickToX(4800, fitted) <= fitted.width);
  });

  it('3. Snap-to-grid: all 11 straight & triplet subdivisions, 960 PPQ & mid-piece time signature change (4/4 -> 3/4 -> 6/8)', () => {
    assert.equal(ALL_SNAP_DIVISIONS.length, 11);
    assert.equal(getSnapStepTicks('off', 480), null);
    assert.equal(getSnapStepTicks('whole', 480), 1920);
    assert.equal(getSnapStepTicks('half', 480), 960);
    assert.equal(getSnapStepTicks('quarter', 480), 480);
    assert.equal(getSnapStepTicks('eighth', 480), 240);
    assert.equal(getSnapStepTicks('sixteenth', 480), 120);
    assert.equal(getSnapStepTicks('thirty_second', 480), 60);
    assert.equal(getSnapStepTicks('half_triplet', 480), 640);
    assert.equal(getSnapStepTicks('quarter_triplet', 480), 320);
    assert.equal(getSnapStepTicks('eighth_triplet', 480), 160);
    assert.equal(getSnapStepTicks('sixteenth_triplet', 480), 80);

    // Non-default 960 PPQ
    assert.equal(getSnapStepTicks('sixteenth', 960), 240);

    // Mid-piece meter change: Bar 1 is 4/4 (0..1920), Bar 2 switches to 3/4 (1920..3360), Bar 3 is 6/8 (3360..4800)
    const tsMap = [
      { tick: 0, numerator: 4, denominator: 4 },
      { tick: 1920, numerator: 3, denominator: 4 },
      { tick: 3360, numerator: 6, denominator: 8 },
    ];
    assert.equal(snapTickToGrid(3350, 'quarter', 480, tsMap), 3360);
    assert.equal(snapTickToGrid(3610, 'eighth', 480, tsMap), 3600);
    assert.equal(snapTickToGrid(137, 'off', 480, tsMap), 137);
    assert.equal(snapTickToGrid(155, 'eighth_triplet', 480, tsMap), 160);

    // Visible grid generator handles mixed meters & density thinning at extreme zoom-out
    const grid = computeVisibleGrid({
      startTick: 0,
      endTick: 4800,
      ppq: 480,
      timeSignatureMap: tsMap,
      tempoMap: [{ tick: 0, bpm: 120 }, { tick: 1920, bpm: 92 }],
      snapDivision: 'eighth',
      pixelsPerTick: 0.25,
    });
    const barTicks = grid.lines.filter((l) => l.kind === 'bar').map((l) => [l.barNumber, l.tick]);
    assert.deepEqual(barTicks, [[1, 0], [2, 1920], [3, 3360], [4, 4800]]);
    assert.equal(grid.tempoChanges.length, 2);
    assert.equal(grid.timeSignatureChanges.length, 3);
  });

  it('4. Immutable Commands: create, move, resize (L/R), delete, duplicate, paste — preserves provenance & null velocity', () => {
    const aiNote: MusicIrNoteEvent = {
      note_id: 'ai_001',
      pitch_midi: 60,
      onset_ticks: 480,
      duration_ticks: 480,
      onset_seconds: 0.5,
      duration_seconds: 0.5,
      velocity: null, // AI note without velocity — MUST STAY NULL!
      release_velocity: null,
      confidence: 0.94,
      source_note_id: 'bp_raw_42',
      source_segment_id: 'seg_0001',
      metadata: { origin: 'basic-pitch' },
    };
    const origDoc = makeBaseScore([aiNote]);
    const origJson = JSON.stringify(origDoc);
    const tid = origDoc.tracks[0]!.track_id;

    // Invalid create note throws PianoRollCommandError
    assert.throws(
      () => new CreateNotesCommand(tid, [{ pitchMidi: 10, onsetTicks: 0, durationTicks: 480 }]),
      PianoRollCommandError,
    );
    assert.throws(
      () => new CreateNotesCommand(tid, [{ pitchMidi: 60, onsetTicks: 0, durationTicks: 0 }]),
      PianoRollCommandError,
    );

    // Create manual note without velocity -> strictly null (never fabricated!)
    const createCmd = new CreateNotesCommand(tid, [
      { noteId: 'man_001', pitchMidi: 64, onsetTicks: 0, durationTicks: 240 },
    ]);
    const r1 = createCmd.execute(origDoc);
    assert.equal(JSON.stringify(origDoc), origJson, 'Original immutable document must never be mutated');
    const created = r1.document.tracks[0]!.notes.find((n) => n.note_id === 'man_001')!;
    assert.equal(created.velocity, null);
    assert.equal(created.source_note_id, null);
    assert.equal(validateMusicIr(r1.document).valid, true);

    // Move BOTH notes by (-1000 ticks, +100 pitch) -> clamped uniformly to preserve relative interval!
    const moveCmd = new MoveNotesCommand(tid, ['man_001', 'ai_001'], -1000, +100);
    const r2 = moveCmd.execute(r1.document);
    const movedMan = r2.document.tracks[0]!.notes.find((n) => n.note_id === 'man_001')!;
    const movedAi = r2.document.tracks[0]!.notes.find((n) => n.note_id === 'ai_001')!;
    assert.equal(movedMan.onset_ticks, 0);
    assert.equal(movedAi.onset_ticks, 480); // Relative 480-tick spacing preserved!
    assert.equal(movedMan.pitch_midi, 108); // Clamped at C8
    assert.equal(movedAi.pitch_midi, 104); // Relative 4-semitone spacing preserved!
    // AI provenance & null velocity strictly preserved!
    assert.equal(movedAi.source_note_id, 'bp_raw_42');
    assert.equal(movedAi.source_segment_id, 'seg_0001');
    assert.equal(movedAi.confidence, 0.94);
    assert.equal(movedAi.velocity, null);
    assert.equal(movedAi.duration_ticks, 480);

    // Resize left edge past end -> clamped to minDurationTicks = 60
    const resizeLeft = new ResizeNotesCommand(tid, ['ai_001'], 'left', 999, 60);
    const r3 = resizeLeft.execute(r2.document);
    const resizedL = r3.document.tracks[0]!.notes.find((n) => n.note_id === 'ai_001')!;
    assert.equal(resizedL.duration_ticks, 60);
    assert.equal(resizedL.onset_ticks + resizedL.duration_ticks, 960);

    // Resize right edge
    const resizeRight = new ResizeNotesCommand(tid, ['ai_001'], 'right', 240, 60);
    const r4 = resizeRight.execute(r3.document);
    assert.equal(r4.document.tracks[0]!.notes.find((n) => n.note_id === 'ai_001')!.duration_ticks, 300);

    // Duplicate note -> unique new ID, null velocity kept, source_note_id cleared on copy
    const dupCmd = new DuplicateNotesCommand(tid, ['ai_001']);
    const r5 = dupCmd.execute(r4.document);
    assert.equal(r5.createdNoteIds.length, 1);
    assert.notEqual(r5.createdNoteIds[0], 'ai_001');
    const dup = r5.document.tracks[0]!.notes.find((n) => n.note_id === r5.createdNoteIds[0])!;
    assert.equal(dup.source_note_id, null);
    assert.equal(dup.velocity, null);
    assert.equal(validateMusicIr(r5.document).valid, true);

    // Paste & Delete + Undo restores byte-for-byte provenance
    const pasteCmd = new PasteNotesCommand(
      tid,
      [{ relativeOnsetTicks: 0, durationTicks: 120, pitchMidi: 72, velocity: 88, releaseVelocity: null }],
      1920,
    );
    const r6 = pasteCmd.execute(r5.document);
    assert.equal(r6.document.tracks[0]!.notes.length, 4);

    const delCmd = new DeleteNotesCommand(tid, ['ai_001']);
    const r7 = delCmd.execute(r6.document);
    assert.equal(r7.document.tracks[0]!.notes.some((n) => n.note_id === 'ai_001'), false);
    const r7Undo = delCmd.undo(r7.document);
    const restoredAi = r7Undo.document.tracks[0]!.notes.find((n) => n.note_id === 'ai_001')!;
    assert.equal(restoredAi.source_note_id, 'bp_raw_42');
    assert.equal(restoredAi.confidence, 0.94);
    assert.equal(validateMusicIr(r7Undo.document).valid, true);
  });

  it('5. CommandHistory: undo/redo, grouping, bounded maxEntries & dirty tracking across save/undo/branch', () => {
    let doc = makeBaseScore();
    const tid = doc.tracks[0]!.track_id;
    const history = new CommandHistory({ maxEntries: 3 });

    assert.equal(history.isDirty(), false);
    doc = history.execute(new CreateNotesCommand(tid, [{ noteId: 'h1', pitchMidi: 60, onsetTicks: 0, durationTicks: 480 }]), doc).document;
    assert.equal(history.isDirty(), true);

    // Undo back to clean baseline -> isDirty becomes false!
    doc = history.undo(doc)!.document;
    assert.equal(history.isDirty(), false);
    doc = history.redo(doc)!.document;
    assert.equal(history.isDirty(), true);

    // Mark saved -> dirty clears
    history.markSaved();
    assert.equal(history.isDirty(), false);

    // Grouped batch of 2 commands = ONE logical undo entry
    history.beginGroup('Batch add chord');
    doc = history.execute(new CreateNotesCommand(tid, [{ noteId: 'h2', pitchMidi: 64, onsetTicks: 0, durationTicks: 480 }]), doc).document;
    doc = history.execute(new CreateNotesCommand(tid, [{ noteId: 'h3', pitchMidi: 67, onsetTicks: 0, durationTicks: 480 }]), doc).document;
    history.commitGroup();
    assert.equal(history.getSnapshot().undoDepth, 2);

    // Single undo removes BOTH h2 and h3, returning cleanly to saved marker!
    doc = history.undo(doc)!.document;
    assert.equal(doc.tracks[0]!.notes.length, 1);
    assert.equal(history.isDirty(), false);

    // Push 4 more commands -> bounded maxEntries=3 evicts oldest and marks dirty
    for (let i = 0; i < 4; i += 1) {
      doc = history.execute(new CreateNotesCommand(tid, [{ noteId: `cap_${i}`, pitchMidi: 60 + i, onsetTicks: (i + 1) * 480, durationTicks: 240 }]), doc).document;
    }
    assert.equal(history.getSnapshot().undoDepth, 3);
    assert.equal(history.isDirty(), true);
  });

  it('6. NoteSpatialIndex: O(log N + K) viewport culling never misses ultra-long sustained notes', () => {
    const notes: MusicIrNoteEvent[] = [
      {
        note_id: 'pedal_drone',
        pitch_midi: 36,
        onset_ticks: 0,
        duration_ticks: 500_000, // Starts at tick 0, crosses deep into bar 260!
        onset_seconds: null,
        duration_seconds: null,
        velocity: 70,
        release_velocity: null,
        confidence: null,
        source_note_id: null,
        source_segment_id: null,
      },
    ];
    for (let i = 1; i < 10_000; i += 1) {
      notes.push({
        note_id: `sn_${i}`,
        pitch_midi: 48 + (i % 36),
        onset_ticks: i * 120,
        duration_ticks: 100,
        onset_seconds: null,
        duration_seconds: null,
        velocity: 80,
        release_velocity: null,
        confidence: null,
        source_note_id: null,
        source_segment_id: null,
      });
    }

    const index = new NoteSpatialIndex();
    index.rebuild(notes, true);

    const out: MusicIrNoteEvent[] = [];
    index.queryVisibleInto(240_000, 240_480, 21, 108, out);
    assert.ok(out.some((n) => n.note_id === 'pedal_drone'), 'Ultra-long sustained note crossing viewport must NOT be culled');
    assert.ok(out.length < 15, `Expected tightly culled visible slice, got ${out.length}`);

    const active: MusicIrNoteEvent[] = [];
    index.queryActiveAtTickInto(240_050, active);
    assert.ok(active.some((n) => n.note_id === 'pedal_drone'));
    assert.ok(active.some((n) => n.note_id === 'sn_2000'));
  });
});
