import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import {
  createEmptyPianoScore,
  synchronizeDerivedSeconds,
  type MusicIrControlEvent,
  type MusicIrNoteEvent,
  type MusicIrScoreDocument,
  type MusicIrTempoEvent,
} from '@mis/music-ir';
import {
  PianoPlaybackEngine,
  PlaybackStateError,
  PlaybackTimeline,
  PlaybackValidationError,
  assertSafeAudioAssetUrl,
  createPlaybackUiAdapter,
} from '../src/index.js';
import { FakeAudioClock, RecordingPianoRenderer } from '../src/testing/index.js';

function makeNote(
  id: string,
  pitch: number,
  onsetTicks: number,
  durationTicks: number,
  velocity: number | null = 84,
): MusicIrNoteEvent {
  return {
    note_id: id,
    pitch_midi: pitch,
    onset_ticks: onsetTicks,
    duration_ticks: durationTicks,
    onset_seconds: null,
    duration_seconds: null,
    velocity,
    release_velocity: null,
    confidence: 0.92,
    source_note_id: `src_${id}`,
    source_segment_id: 'seg_0000',
  };
}

function makeScore(params: {
  notes: MusicIrNoteEvent[];
  tempoMap?: MusicIrTempoEvent[];
  controls?: MusicIrControlEvent[];
  durationTicks?: number;
}): MusicIrScoreDocument {
  const doc = createEmptyPianoScore({
    scoreId: 'score-playback-test',
    workspaceId: 'ws-playback-test',
    projectId: 'proj-playback-test',
    title: 'Playback Foundation Test Score',
    revisionId: 'rev-playback-1',
    ppq: 480,
    nowIso: '2026-12-16T12:00:00.000Z',
  });
  if (params.tempoMap) {
    doc.tempo_map = params.tempoMap;
  }
  doc.tracks[0]!.notes = [...params.notes].sort((a, b) =>
    a.onset_ticks !== b.onset_ticks
      ? a.onset_ticks - b.onset_ticks
      : a.pitch_midi !== b.pitch_midi
        ? a.pitch_midi - b.pitch_midi
        : a.note_id.localeCompare(b.note_id),
  );
  if (params.controls) {
    doc.tracks[0]!.control_events = [...params.controls].sort((a, b) => a.tick - b.tick);
  }
  if (params.durationTicks !== undefined) {
    doc.duration_ticks = params.durationTicks;
  }
  return synchronizeDerivedSeconds(doc);
}

describe('Phase 05.5 — @mis/piano-playback Unit, Concurrency, Security & Benchmark Suite', () => {
  it('1. Single tempo: exact tick-to-time conversion and sample-accurate scheduling', async () => {
    const timeline = new PlaybackTimeline({
      ppq: 480,
      durationTicks: 1920,
      tempoMap: [{ tick: 0, bpm: 120 }],
      timeSignatureMap: [{ tick: 0, numerator: 4, denominator: 4 }],
    });
    assert.equal(timeline.tickToSeconds(0), 0);
    assert.equal(timeline.tickToSeconds(480), 0.5);
    assert.equal(timeline.tickToSeconds(960), 1.0);
    assert.equal(timeline.tickToSeconds(1920), 2.0);
    assert.equal(timeline.secondsToTick(1.5), 1440);

    const clock = new FakeAudioClock(10.0); // Non-zero AudioContext start time!
    const renderer = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, renderer);
    const score = makeScore({
      notes: [makeNote('n1', 60, 0, 480, 90), makeNote('n2', 64, 960, 480, 88)],
      durationTicks: 1920,
    });

    await engine.load(score);
    await engine.play();
    clock.advanceBy(2.2);

    assert.equal(engine.getPlaybackState(), 'STOPPED');
    assert.equal(renderer.noteOns.length, 2);
    assert.equal(renderer.noteOffs.length, 2);
    assert.ok(Math.abs(renderer.noteOns[0]!.audioTime - 10.0) < 1e-6);
    assert.ok(Math.abs(renderer.noteOffs[0]!.audioTime - 10.5) < 1e-6);
    assert.ok(Math.abs(renderer.noteOns[1]!.audioTime - 11.0) < 1e-6);
    assert.ok(Math.abs(renderer.noteOffs[1]!.audioTime - 11.5) < 1e-6);

    await engine.dispose();
  });

  it('2. Multi-tempo map: exact piecewise tick-to-time scheduling across 120 -> 60 -> 240 BPM', async () => {
    const tempoMap: MusicIrTempoEvent[] = [
      { tick: 0, bpm: 120 }, // 0..960 -> 0.0..1.0s
      { tick: 960, bpm: 60 }, // 960..1920 -> 1.0..3.0s
      { tick: 1920, bpm: 240 }, // 1920..2880 -> 3.0..3.5s
    ];
    const score = makeScore({
      tempoMap,
      notes: [
        makeNote('t1', 60, 0, 480), // 0.0s .. 0.5s
        makeNote('t2', 62, 960, 480), // 1.0s .. 2.0s (at 60 BPM)
        makeNote('t3', 64, 1920, 960), // 3.0s .. 3.5s (at 240 BPM)
      ],
      durationTicks: 2880,
    });

    const clock = new FakeAudioClock(5.0);
    const renderer = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, renderer);
    const tempoEvents: number[] = [];
    engine.on('tempoChange', (e) => tempoEvents.push(e.bpm));

    await engine.load(score);
    await engine.play();
    clock.advanceBy(3.8);

    assert.deepEqual(tempoEvents, [120, 60, 240]);
    assert.equal(renderer.noteOns.length, 3);
    assert.ok(Math.abs(renderer.noteOns[0]!.audioTime - 5.0) < 1e-6);
    assert.ok(Math.abs(renderer.noteOffs[0]!.audioTime - 5.5) < 1e-6);
    assert.ok(Math.abs(renderer.noteOns[1]!.audioTime - 6.0) < 1e-6);
    assert.ok(Math.abs(renderer.noteOffs[1]!.audioTime - 7.0) < 1e-6);
    assert.ok(Math.abs(renderer.noteOns[2]!.audioTime - 8.0) < 1e-6);
    assert.ok(Math.abs(renderer.noteOffs[2]!.audioTime - 8.5) < 1e-6);

    await engine.dispose();
  });

  it('3-4. Simultaneous chord note-on/note-off and overlapping same-pitch notes (keyed by noteId)', async () => {
    const score = makeScore({
      notes: [
        // 3-note simultaneous chord at tick 0
        makeNote('ch_c', 60, 0, 960, 88),
        makeNote('ch_e', 64, 0, 480, 84),
        makeNote('ch_g', 67, 0, 480, 82),
        // Overlapping SAME pitch MIDI 60 starting at tick 480 while ch_c is still ringing until tick 960!
        makeNote('ov_c', 60, 480, 960, 96),
      ],
      durationTicks: 1440,
    });

    const clock = new FakeAudioClock(0);
    const renderer = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, renderer);

    await engine.load(score);
    await engine.play();
    clock.advanceBy(1.7);

    assert.equal(renderer.noteOns.length, 4);
    assert.equal(renderer.noteOffs.length, 4);

    // At tick 960 (1.0s), ch_c releases while ov_c MUST remain active until tick 1440 (1.5s)!
    const releaseChC = renderer.audibleReleases.find((r) => r.noteId === 'ch_c');
    const releaseOvC = renderer.audibleReleases.find((r) => r.noteId === 'ov_c');
    assert.ok(releaseChC && Math.abs(releaseChC.audioTime - 1.0) < 1e-6);
    assert.ok(releaseOvC && Math.abs(releaseOvC.audioTime - 1.5) < 1e-6);
    assert.equal(renderer.getDiagnostics().activeVoiceCount, 0);

    await engine.dispose();
  });

  it('5-7. Seek (READY/PLAYING/PAUSED), Pause/Resume without position drift, and Stop reset', async () => {
    const score = makeScore({
      notes: [
        makeNote('s1', 60, 0, 480), // 0.0..0.5s
        makeNote('s2', 62, 480, 480), // 0.5..1.0s
        makeNote('s3', 64, 960, 480), // 1.0..1.5s
        makeNote('s4', 65, 1440, 480), // 1.5..2.0s
      ],
      durationTicks: 1920,
    });

    const clock = new FakeAudioClock(0);
    const renderer = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, renderer);
    await engine.load(score);

    // Seek to tick 960 (1.0s) before play -> s1 and s2 skipped, s3 plays immediately at play!
    engine.seek(960);
    assert.equal(engine.getCurrentPosition().tick, 960);
    await engine.play();
    clock.advanceBy(0.25); // Score reaches 1.25s (tick 1200)
    assert.equal(renderer.noteOns.map((n) => n.noteId).includes('s1'), false);
    assert.equal(renderer.noteOns.map((n) => n.noteId).includes('s3'), true);

    // Pause at tick 1200, wait 5.0 seconds of idle clock time, then resume -> zero drift!
    engine.pause();
    assert.equal(engine.getPlaybackState(), 'PAUSED');
    const pausedTick = engine.getCurrentPosition().tick;
    assert.equal(pausedTick, 1200);
    assert.equal(clock.activeTimerCount, 0);

    clock.advanceBy(5.0); // Idle time while paused MUST NOT advance score position!
    assert.equal(engine.getCurrentPosition().tick, 1200);

    await engine.resume();
    assert.equal(engine.getPlaybackState(), 'PLAYING');
    const resumeAudioTime = clock.currentTime; // 5.25s
    clock.advanceBy(1.0); // Remaining 0.75s (1.25s -> 2.0s) completes cleanly

    const s4On = renderer.noteOns.find((n) => n.noteId === 's4');
    assert.ok(s4On);
    // s4 is at tick 1440 (0.25s after paused tick 1200) -> expected audioTime = 5.25 + 0.25 = 5.50s!
    assert.ok(Math.abs(s4On.audioTime - (resumeAudioTime + 0.25)) < 1e-6);

    // Stop resets tick to 0 and clears active voices/timers
    engine.seek(480);
    await engine.play();
    engine.stop();
    assert.equal(engine.getPlaybackState(), 'STOPPED');
    assert.equal(engine.getCurrentPosition().tick, 0);
    assert.equal(clock.activeTimerCount, 0);
    assert.equal(renderer.getDiagnostics().activeVoiceCount, 0);

    // Invalid seek rejected
    assert.throws(() => engine.seek(-1), PlaybackValidationError);
    assert.throws(() => engine.seek(999_999), PlaybackValidationError);

    await engine.dispose();
  });

  it('8. Loop range [startTick, endTick): seamless multi-iteration wrap, boundary voice release & clearLoop', async () => {
    const score = makeScore({
      notes: [
        makeNote('pre', 55, 0, 240), // Before loop
        makeNote('lp_1', 60, 480, 240), // Inside loop [480..1440): 0.5..0.75s
        makeNote('lp_2', 64, 960, 720), // Overhangs loop end 1440 -> must release at boundary!
        makeNote('post', 72, 1440, 480), // After loop
      ],
      durationTicks: 1920,
    });

    const clock = new FakeAudioClock(0);
    const renderer = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, renderer);
    const wraps: number[] = [];
    engine.on('loopWrap', (w) => wraps.push(w.audioTime));

    await engine.load(score);
    engine.setLoop(480, 1440); // Exactly 1.0s loop duration at 120 BPM
    await engine.play();

    // Advance 3.3s -> should execute 3 complete wraps (at 1.0s, 2.0s, 3.0s) with ZERO drift!
    clock.advanceBy(3.3);
    assert.equal(wraps.length, 3);
    assert.ok(Math.abs(wraps[0]! - 1.0) < 1e-6);
    assert.ok(Math.abs(wraps[1]! - 2.0) < 1e-6);
    assert.ok(Math.abs(wraps[2]! - 3.0) < 1e-6);

    const lp1Ons = renderer.noteOns.filter((n) => n.noteId === 'lp_1');
    assert.equal(lp1Ons.length, 4); // Iteration 0 (0s), 1 (1s), 2 (2s), 3 (3s)
    assert.ok(Math.abs(lp1Ons[3]!.audioTime - 3.0) < 1e-6);
    // `post` was NEVER triggered while loop was active!
    assert.equal(renderer.noteOns.some((n) => n.noteId === 'post'), false);

    // Clear loop -> playback naturally continues past tick 1440 and triggers `post`, then ends!
    engine.clearLoop();
    clock.advanceBy(1.5);
    assert.equal(renderer.noteOns.some((n) => n.noteId === 'post'), true);
    assert.equal(engine.getPlaybackState(), 'STOPPED');

    await engine.dispose();
  });

  it('9. Dynamic tempo change while playback is actively running (without mutating Music IR)', async () => {
    const score = makeScore({
      notes: [
        makeNote('dyn_1', 60, 0, 480),
        makeNote('dyn_2', 64, 960, 480), // Initially at 1.0s (120 BPM)
      ],
      durationTicks: 1920,
    });
    const originalScoreJson = JSON.stringify(score);

    const clock = new FakeAudioClock(0);
    const renderer = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, renderer);

    await engine.load(score);
    await engine.play();

    // Advance 0.5s (to tick 480 at 120 BPM), then cut tempo in half to 60 BPM live!
    clock.advanceBy(0.5);
    assert.equal(engine.getCurrentPosition().tick, 480);

    engine.updateTempoMap([{ tick: 0, bpm: 60 }]);
    // Now tick 480 -> tick 960 (480 ticks) at 60 BPM takes 1.0s (so dyn_2 must schedule at audioTime 1.5s!)
    clock.advanceBy(2.5);

    const dyn2 = renderer.noteOns.find((n) => n.noteId === 'dyn_2');
    assert.ok(dyn2);
    assert.ok(Math.abs(dyn2.audioTime - 1.5) < 1e-5, `Expected 1.5s, got ${dyn2.audioTime}`);
    // Source Music IR document is strictly untouched!
    assert.equal(JSON.stringify(score), originalScoreJson);

    await engine.dispose();
  });

  it('10. Sustain Pedal CC64: holds voices across note-off until pedal lifts (< 64)', async () => {
    const score = makeScore({
      notes: [
        makeNote('ped_n1', 60, 0, 480, 88), // Key released at tick 480 (0.5s), while pedal is DOWN!
        makeNote('ped_n2', 64, 480, 480, 86), // Key released at tick 960 (1.0s), while pedal is DOWN!
      ],
      controls: [
        { event_id: 'cc64_down', type: 'sustain_pedal', tick: 0, value: 127, controller_number: 64 },
        { event_id: 'cc64_up', type: 'sustain_pedal', tick: 1440, value: 0, controller_number: 64 },
      ],
      durationTicks: 1920,
    });

    const clock = new FakeAudioClock(0);
    const renderer = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, renderer);

    await engine.load(score);
    await engine.play();

    // At 1.1s (tick 1056), BOTH noteOffs have occurred, yet pedal is still DOWN -> 0 audible releases!
    clock.advanceBy(1.1);
    assert.equal(renderer.noteOffs.length, 2);
    assert.equal(renderer.audibleReleases.length, 0);
    assert.equal(renderer.getDiagnostics().pedalDown, true);
    assert.equal(renderer.getDiagnostics().sustainedVoiceCount, 2);

    // Advance past tick 1440 (1.5s) where CC64 drops to 0 -> BOTH sustained voices release at exact 1.5s!
    clock.advanceBy(0.9);
    assert.equal(renderer.audibleReleases.length, 2);
    for (const rel of renderer.audibleReleases) {
      assert.equal(rel.reason, 'pedal_up');
      assert.ok(Math.abs(rel.audioTime - 1.5) < 1e-6);
    }
    assert.equal(renderer.getDiagnostics().activeVoiceCount, 0);

    await engine.dispose();
  });

  it('11. Velocity null policy: distinguishes renderer default from Music IR velocity and never mutates Music IR', async () => {
    const score = makeScore({
      notes: [
        makeNote('null_vel', 60, 0, 480, null),
        makeNote('real_vel', 64, 480, 480, 108),
      ],
      durationTicks: 960,
    });
    const beforeJson = JSON.stringify(score);

    const clock = new FakeAudioClock(0);
    const renderer = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, renderer, {
      velocityPolicy: { defaultMidiVelocity: 76 },
    });

    await engine.load(score);
    await engine.play();
    clock.advanceBy(1.2);

    const nNull = renderer.noteOns.find((n) => n.noteId === 'null_vel')!;
    const nReal = renderer.noteOns.find((n) => n.noteId === 'real_vel')!;

    assert.equal(nNull.rawVelocity, null);
    assert.equal(nNull.resolvedVelocity, 76);
    assert.equal(nNull.velocitySource, 'renderer_default');

    assert.equal(nReal.rawVelocity, 108);
    assert.equal(nReal.resolvedVelocity, 108);
    assert.equal(nReal.velocitySource, 'music_ir');

    // Original Music IR note velocity MUST remain strictly null!
    assert.equal(score.tracks[0]!.notes[0]!.velocity, null);
    assert.equal(JSON.stringify(score), beforeJson);

    await engine.dispose();
  });

  it('12. Long score (33.3 minutes, 3,600 notes / 7,200 note events, multi-tempo): zero cumulative drift and bounded look-ahead scheduling', async () => {
    // Build a 30-minute score: 7,200 quarter notes across 3 tempo sections
    // 0..2400 notes @ 120 BPM (1200s = 20m), 2400..4800 @ 120 BPM? Use varied tempos:
    // 0..2400 beats @ 120 BPM = 1200.0s; 2400..3600 beats @ 90 BPM = 800.0s -> total 2000.0s (~33.3 min!)
    const totalNotes = 3600;
    const notes: MusicIrNoteEvent[] = [];
    for (let i = 0; i < totalNotes; i += 1) {
      notes.push(makeNote(`long_${i}`, 48 + (i % 36), i * 480, 360, 82));
    }
    const tempoMap: MusicIrTempoEvent[] = [
      { tick: 0, bpm: 120 },
      { tick: 2400 * 480, bpm: 90 },
    ];
    const score = makeScore({ notes, tempoMap, durationTicks: totalNotes * 480 });

    const clock = new FakeAudioClock(0);
    const renderer = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, renderer, {
      scheduler: { lookaheadSeconds: 0.12, scheduleIntervalMs: 50, positionEmitIntervalMs: 500 },
    });

    await engine.load(score);
    await engine.play();

    // Verify bounded look-ahead: at t=0, only events within 0.12s were scheduled — NOT all 7,200!
    assert.ok(renderer.noteOns.length <= 2, `Expected bounded lookahead, got ${renderer.noteOns.length}`);

    // Step entire 2000s piece cleanly
    clock.advanceBy(2001.0);
    assert.equal(engine.getPlaybackState(), 'STOPPED');
    assert.equal(renderer.noteOns.length, totalNotes);
    assert.equal(renderer.noteOffs.length, totalNotes);

    // Check final note's scheduled audioTime against exact mathematical ground truth!
    // Last note index 3599: tick 2400*480 -> 1200.0s, plus 1199 beats @ 90 BPM = 1199 * (60/90) = 799.333333s -> 1999.333333s
    const expectedLastSec = 1200.0 + 1199 * (60.0 / 90.0);
    const actualLastSec = renderer.noteOns[totalNotes - 1]!.audioTime;
    const driftMs = Math.abs(actualLastSec - expectedLastSec) * 1000.0;
    assert.ok(driftMs < 0.005, `Cumulative drift over 33.3 min must be <0.005ms, got ${driftMs}ms`);

    await engine.dispose();
  });

  it('13. Notes sitting immediately before, exactly on, and immediately after a tempo boundary', async () => {
    const boundaryTick = 960; // 1.000000s at 120 BPM -> switches sharply to 60 BPM!
    const score = makeScore({
      tempoMap: [
        { tick: 0, bpm: 120 },
        { tick: boundaryTick, bpm: 60 },
      ],
      notes: [
        makeNote('before_1', 60, boundaryTick - 1, 2), // starts 1 tick before (120 BPM), ends 1 tick after (60 BPM)
        makeNote('at_0', 64, boundaryTick, 480), // starts exactly at 960 (1.0s), lasts 1.0s @ 60 BPM -> ends 2.0s
        makeNote('after_1', 67, boundaryTick + 1, 479), // starts 1 tick after boundary
      ],
      durationTicks: 1920,
    });

    const clock = new FakeAudioClock(0);
    const renderer = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, renderer);
    await engine.load(score);
    await engine.play();
    clock.advanceBy(2.5);

    const onBefore = renderer.noteOns.find((n) => n.noteId === 'before_1')!;
    const offBefore = renderer.noteOffs.find((n) => n.noteId === 'before_1')!;
    const onAt = renderer.noteOns.find((n) => n.noteId === 'at_0')!;
    const offAt = renderer.noteOffs.find((n) => n.noteId === 'at_0')!;
    const onAfter = renderer.noteOns.find((n) => n.noteId === 'after_1')!;

    // Exact expected times:
    // 1 tick @ 120 BPM = 0.001041667s; 1 tick @ 60 BPM = 0.002083333s
    assert.ok(Math.abs(onBefore.audioTime - (1.0 - 60 / (120 * 480))) < 1e-5);
    assert.ok(Math.abs(offBefore.audioTime - (1.0 + 60 / (60 * 480))) < 1e-5);
    assert.ok(Math.abs(onAt.audioTime - 1.0) < 1e-6);
    assert.ok(Math.abs(offAt.audioTime - 2.0) < 1e-6);
    assert.ok(Math.abs(onAfter.audioTime - (1.0 + 60 / (60 * 480))) < 1e-5);

    await engine.dispose();
  });

  it('14-15. Dispose cleanup, strict state machine enforcement, 25 repeated play/stop cycles & zero leaks', async () => {
    const score = makeScore({
      notes: [makeNote('rep_1', 60, 0, 480), makeNote('rep_2', 64, 480, 480)],
      durationTicks: 960,
    });

    const clock = new FakeAudioClock(0);
    const renderer = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, renderer);
    const ui = createPlaybackUiAdapter(engine);
    let uiUpdates = 0;
    const unsubUi = ui.subscribe(() => {
      uiUpdates += 1;
    });

    // Invalid state transitions while IDLE
    await assert.rejects(() => engine.play(), PlaybackStateError);
    assert.throws(() => engine.pause(), PlaybackStateError);
    assert.throws(() => engine.stop(), PlaybackStateError);
    assert.throws(() => engine.seek(0), PlaybackStateError);

    await engine.load(score);
    assert.equal(engine.getPlaybackState(), 'READY');

    // 25 consecutive play -> pause -> resume -> stop cycles -> ZERO timer or voice leaks!
    for (let cycle = 0; cycle < 25; cycle += 1) {
      await engine.play();
      clock.advanceBy(0.2);
      engine.pause();
      assert.equal(clock.activeTimerCount, 0);
      await engine.resume();
      clock.advanceBy(0.2);
      engine.stop();
      assert.equal(clock.activeTimerCount, 0);
      assert.equal(renderer.getDiagnostics().activeVoiceCount, 0);
      assert.equal(engine.getCurrentPosition().tick, 0);
    }

    assert.ok(uiUpdates > 50);
    unsubUi();
    ui.destroy();

    // Dispose cleans up everything and is idempotent
    await engine.dispose();
    await engine.dispose();
    assert.equal(engine.getPlaybackState(), 'DISPOSED');
    assert.equal(clock.state, 'closed');
    assert.equal(clock.activeTimerCount, 0);
    const diag = engine.getDiagnostics();
    assert.equal(diag.activeListenerCount, 0);
    assert.equal(diag.scheduler.timerActive, false);
    assert.equal(diag.renderer.disposed, true);
    assert.equal(diag.renderer.totalNodesCreated, diag.renderer.totalNodesDisposed);

    // Every action after dispose throws PlaybackStateError
    await assert.rejects(() => engine.load(score), PlaybackStateError);
    await assert.rejects(() => engine.play(), PlaybackStateError);
    assert.throws(() => engine.stop(), PlaybackStateError);
  });

  it('Security & Resource Limits: rejects invalid Music IR, oversized scores, per-window bursts & untrusted asset URLs', async () => {
    const clock = new FakeAudioClock(0);
    const renderer = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, renderer, {
      limits: { maxNotes: 5, maxEventsPerLookaheadWindow: 2 },
    });

    // 1. Invalid pitch rejected BEFORE entering scheduler
    const invalidScore = makeScore({ notes: [makeNote('bad', 60, 0, 480)] });
    invalidScore.tracks[0]!.notes[0]!.pitch_midi = 200;
    await assert.rejects(() => engine.load(invalidScore), PlaybackValidationError);
    assert.equal(engine.getPlaybackState(), 'IDLE');

    // 2. Oversized note count rejected with RESOURCE_LIMIT_EXCEEDED
    const tooManyNotes = makeScore({
      notes: Array.from({ length: 10 }, (_, i) => makeNote(`m_${i}`, 60 + (i % 12), i * 120, 100)),
    });
    await assert.rejects(
      () => engine.load(tooManyNotes),
      (err: unknown) =>
        err instanceof PlaybackValidationError && err.code === 'RESOURCE_LIMIT_EXCEEDED',
    );

    // 3. Per-window event cap emits warning and defers cleanly without crashing
    const burst = makeScore({
      notes: [
        makeNote('b1', 60, 0, 480),
        makeNote('b2', 64, 0, 480),
        makeNote('b3', 67, 0, 480),
      ],
    });
    const warnings: string[] = [];
    engine.on('warning', (w) => warnings.push(w.code));
    await engine.load(burst);
    await engine.play();
    clock.advanceBy(0.8);
    assert.ok(warnings.includes('LOOKAHEAD_WINDOW_EVENT_CAP_REACHED'));
    assert.equal(renderer.noteOns.length, 3); // All deferred notes eventually dispatched!

    // 4. Safe Audio Asset URL Policy blocks unauthorized hosts and dangerous schemes
    const policy = { allowedOrigins: ['https://cdn.mis.studio'], allowRelativeSameOrigin: true };
    assert.equal(assertSafeAudioAssetUrl('/samples/piano/C4.ogg', policy), '/samples/piano/C4.ogg');
    assert.equal(
      assertSafeAudioAssetUrl('https://cdn.mis.studio/piano/C4.ogg', policy),
      'https://cdn.mis.studio/piano/C4.ogg',
    );
    assert.throws(() => assertSafeAudioAssetUrl('http://cdn.mis.studio/C4.ogg', policy), PlaybackValidationError);
    assert.throws(() => assertSafeAudioAssetUrl('https://evil.example/C4.ogg', policy), PlaybackValidationError);
    assert.throws(() => assertSafeAudioAssetUrl('file:///etc/passwd', policy), PlaybackValidationError);
    assert.throws(() => assertSafeAudioAssetUrl('//evil.example/C4.ogg', policy), PlaybackValidationError);
    assert.throws(() => assertSafeAudioAssetUrl('/samples/../../secret.key', policy), PlaybackValidationError);

    await engine.dispose();
  });

  it('Performance Benchmark: compiles & schedules 1-min, 5-min, and 30-min scores with bounded latency', async () => {
    const scenarios = [
      { label: '1-min (240 notes)', noteCount: 240, durationSec: 60 },
      { label: '5-min (1,200 notes)', noteCount: 1200, durationSec: 300 },
      { label: '30-min (7,200 notes)', noteCount: 7200, durationSec: 1800 },
    ];

    for (const s of scenarios) {
      const notes = Array.from({ length: s.noteCount }, (_, i) =>
        makeNote(`bm_${i}`, 48 + (i % 36), i * 240, 200, i % 2 === 0 ? null : 84),
      );
      const score = makeScore({ notes, durationTicks: s.noteCount * 240 });
      const clock = new FakeAudioClock(0);
      const renderer = new RecordingPianoRenderer();
      const engine = new PianoPlaybackEngine(clock, renderer, {
        scheduler: { lookaheadSeconds: 0.12, scheduleIntervalMs: 25, positionEmitIntervalMs: 250 },
      });

      const tLoad0 = performance.now();
      await engine.load(score);
      const loadMs = performance.now() - tLoad0;

      const tPlay0 = performance.now();
      await engine.play();
      clock.advanceBy(s.durationSec + 0.5);
      const simMs = performance.now() - tPlay0;
      const diag = engine.getDiagnostics();
      const avgPassUs = (simMs * 1000) / Math.max(1, diag.scheduler.lookaheadPasses);

      // Assert well under real-time budget (< 250us avg scheduler pass, < 500ms load)
      assert.ok(loadMs < 500, `${s.label} load took ${loadMs.toFixed(2)}ms`);
      assert.ok(avgPassUs < 250, `${s.label} avg pass took ${avgPassUs.toFixed(2)}us`);
      assert.equal(renderer.noteOns.length, s.noteCount);
      assert.equal(engine.getPlaybackState(), 'STOPPED');

      console.log(
        `[BENCHMARK] ${s.label}: load=${loadMs.toFixed(2)}ms | totalSim=${simMs.toFixed(2)}ms | passes=${diag.scheduler.lookaheadPasses} | avgPass=${avgPassUs.toFixed(2)}us | events=${diag.scheduler.totalEventsDispatched}`,
      );
      await engine.dispose();
    }
  });

  it('16. Phase 06.2 — CC64 edge cases: seek into pedal ON, loop boundary reset, natural end with pedal ON, reload reset, same-tick re-pedaling & midi_cc #64', async () => {
    // A. Seek into middle of pedal ON restores damper state so notes entered after seek are sustained
    const seekScore = makeScore({
      notes: [makeNote('after_seek', 64, 480, 240, 80)],
      controls: [
        { event_id: 'p_on', type: 'sustain_pedal', tick: 0, value: 127, controller_number: 64 },
        { event_id: 'p_off', type: 'sustain_pedal', tick: 1440, value: 0, controller_number: 64 },
      ],
      durationTicks: 1920,
    });
    const clock = new FakeAudioClock(0);
    const renderer = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, renderer);
    await engine.load(seekScore);
    engine.seek(240); // Inside [0, 1440) pedal ON region
    await engine.play();
    clock.advanceBy(0.6); // Past note-off (tick 720 = 0.75s, delta from 0.25s = 0.5s), before pedal-off (1.5s)
    assert.equal(renderer.getDiagnostics().pedalDown, true);
    assert.equal(renderer.getDiagnostics().sustainedVoiceCount, 1);
    assert.equal(renderer.audibleReleases.length, 0);
    clock.advanceBy(0.75); // Past pedal-off at 1.5s
    assert.equal(renderer.getDiagnostics().pedalDown, false);
    assert.equal(renderer.audibleReleases.length, 1);
    assert.equal(renderer.audibleReleases[0]!.reason, 'pedal_up');

    // B. Same-tick re-pedaling: OFF (< 64) fires before ON (>= 64) regardless of event_id lexicographic order
    const rePedalScore = makeScore({
      notes: [makeNote('rp1', 60, 0, 240, 90), makeNote('rp2', 67, 480, 240, 90)],
      controls: [
        { event_id: 'a_initial_on', type: 'sustain_pedal', tick: 0, value: 127, controller_number: 64 },
        // Deliberately give ON a smaller lexicographic ID than OFF at tick 480!
        { event_id: 'a_re_on', type: 'sustain_pedal', tick: 480, value: 127, controller_number: 64 },
        { event_id: 'z_re_off', type: 'sustain_pedal', tick: 480, value: 0, controller_number: 64 },
      ],
      durationTicks: 1440,
    });
    await engine.load(rePedalScore);
    const baseReleases = renderer.audibleReleases.length;
    await engine.play();
    clock.advanceBy(0.9); // At 0.9s (tick 864): rp1 must have released at 0.5s re-pedal, rp2 must be sustained!
    const newReleases = renderer.audibleReleases.slice(baseReleases);
    assert.ok(newReleases.some((r) => r.noteId === 'rp1' && r.reason === 'pedal_up'));
    assert.equal(renderer.getDiagnostics().pedalDown, true);
    assert.equal(renderer.getDiagnostics().sustainedVoiceCount, 1);

    // C. Natural end-of-score with pedal still DOWN releases sustained voices & resets pedal for next run
    clock.advanceBy(1.0); // Past 1.5s durationTicks
    assert.equal(engine.getPlaybackState(), 'STOPPED');
    assert.equal(renderer.getDiagnostics().pedalDown, false);
    assert.equal(renderer.getDiagnostics().activeVoiceCount, 0);

    // D. Loop wrap starting at tick 0 with pedal ON inside loop does NOT stick pedal across iterations
    const loopScore = makeScore({
      notes: [makeNote('lp1', 60, 0, 240, 85)],
      controls: [{ event_id: 'lp_on', type: 'midi_cc', tick: 240, value: 64, controller_number: 64 }], // alias + exact threshold 64!
      durationTicks: 960,
    });
    await engine.load(loopScore);
    engine.setLoop(0, 480);
    await engine.play();
    clock.advanceBy(1.1); // > 2 full 0.5s loop iterations
    engine.stop();
    assert.equal(renderer.getDiagnostics().pedalDown, false);
    assert.equal(renderer.getDiagnostics().activeVoiceCount, 0);

    // E. Reloading a clean score clears prior pedal state if paused/loaded
    await engine.load(makeScore({ notes: [makeNote('clean', 60, 0, 240, 80)], durationTicks: 480 }));
    await engine.play();
    clock.advanceBy(0.3); // Past note-off (0.25s)
    assert.equal(renderer.getDiagnostics().pedalDown, false);
    assert.equal(renderer.getDiagnostics().sustainedVoiceCount, 0);

    await engine.dispose();
  });
});
