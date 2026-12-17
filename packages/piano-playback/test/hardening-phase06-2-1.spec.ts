/**
 * Phase 06.2.1 — Playback Safety, Voice Ownership, CC64 Reset, Velocity Fallback &
 * Sample Renderer Hardening Test Suite.
 *
 * Covers Tasks A, B, C, and D across `WebAudioPianoSynthesizer`, `PianoVoiceManager`,
 * `SamplePianoRenderer`, `PianoSampleLoader`, `LookAheadScheduler`, `PianoPlaybackEngine`,
 * `PianoSampleSchedulerAdapter`, and `codec-selector`.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  createEmptyPianoScore,
  synchronizeDerivedSeconds,
  type MusicIrControlEvent,
  type MusicIrNoteEvent,
  type MusicIrScoreDocument,
} from '@mis/music-ir';
import {
  DEFAULT_VELOCITY_POLICY,
  PianoPlaybackEngine,
  PianoSampleCache,
  PianoSampleSchedulerAdapter,
  SampleLoadError,
  SampleManifestValidationError,
  SamplePianoRenderer,
  SustainPedalController,
  WebAudioPianoSynthesizer,
  assertSafeSampleUrl,
  detectBrowserAudioCodecCapabilities,
  redactSensitiveUrlText,
  resolveRendererVelocity,
  selectCompatibleSampleManifest,
  type PianoAudioRenderer,
  type RendererDiagnostics,
  type RendererHealthChangeEvent,
  type SampleFetchPort,
  type SampleUrlSecurityPolicy,
  type ScheduledNoteOffCommand,
  type ScheduledNoteOnCommand,
} from '../src/index.js';
import {
  FakeAudioClock,
  FakeSampleAudioGraph,
  RecordingPianoRenderer,
  decodePcmWavHeaderForTest,
  generateTestPianoSamplePack,
  type FakeDecodedAudioBuffer,
} from '../src/testing/index.js';

function makeNote(
  id: string,
  pitch: number,
  onset: number,
  dur: number,
  velocity: number | null = 80,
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
    confidence: velocity === null ? 0.92 : null,
    source_note_id: velocity === null ? `bp_${id}` : null,
    source_segment_id: velocity === null ? 'seg_0' : null,
  };
}

function makeCc64(id: string, tick: number, value: number): MusicIrControlEvent {
  return {
    event_id: id,
    type: 'sustain_pedal',
    controller_number: 64,
    tick,
    time_seconds: tick * (0.5 / 480),
    value,
  };
}

function makeScore(
  notes: MusicIrNoteEvent[],
  controls: MusicIrControlEvent[] = [],
  durationTicks?: number,
): MusicIrScoreDocument {
  const doc = createEmptyPianoScore({
    scoreId: '11111111-1111-4111-8111-111111111111',
    workspaceId: '22222222-2222-4222-8222-222222222222',
    projectId: '33333333-3333-4333-8333-333333333333',
    title: 'Phase 06.2.1 Hardening Score',
    revisionId: '44444444-4444-4444-8444-444444444444',
    ppq: 480,
    tempoBpm: 120,
    timeSignature: { numerator: 4, denominator: 4 },
  });
  doc.source_provenance = {
    source_type: 'AI_TRANSCRIPTION',
    transcription_job_id: '55555555-5555-4555-8555-555555555555',
    transcription_output_sha256: null,
    provider_id: 'basic-pitch',
    model_id: 'basic-pitch-piano-v1',
    model_version: '1.0.0',
    preprocessing_profile_id: null,
    preprocessing_profile_version: null,
    source_audio_sha256: null,
    processed_audio_sha256: null,
    result_schema_version: '1.0.0',
    converted_at: new Date().toISOString(),
    conversion_warnings: [],
  };
  doc.tracks[0]!.notes = notes;
  doc.tracks[0]!.control_events = controls;
  const maxTick = Math.max(
    480 * 4,
    durationTicks ?? 0,
    ...notes.map((n) => n.onset_ticks + n.duration_ticks),
    ...controls.map((c) => c.tick),
  );
  doc.duration_ticks = maxTick;
  return synchronizeDerivedSeconds(doc);
}

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const val of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(val);
    }
  }
  return obj;
}

/** Minimal synchronous fake BaseAudioContext to exercise the real `WebAudioPianoSynthesizer` in Node. */
function makeFakeWebAudioContext() {
  let now = 0;
  const gainValues = new Map<object, number>();
  const makeParam = () => {
    const p = {
      value: 1,
      events: [] as Array<{ op: string; v: number; t: number }>,
      setValueAtTime(v: number, t: number) {
        p.value = v;
        p.events.push({ op: 'set', v, t });
        return p;
      },
      linearRampToValueAtTime(v: number, t: number) {
        p.value = v;
        p.events.push({ op: 'lin', v, t });
        return p;
      },
      exponentialRampToValueAtTime(v: number, t: number) {
        p.value = v;
        p.events.push({ op: 'exp', v, t });
        return p;
      },
      setTargetAtTime(v: number, t: number) {
        p.value = v;
        p.events.push({ op: 'tgt', v, t });
        return p;
      },
      cancelScheduledValues(_t: number) {
        return p;
      },
    };
    return p;
  };
  const createdGains: Array<{ gain: ReturnType<typeof makeParam> }> = [];
  const ctx = {
    sampleRate: 48_000,
    get currentTime() {
      return now;
    },
    setCurrentTime(t: number) {
      now = t;
    },
    state: 'running' as AudioContextState,
    destination: {},
    createGain() {
      const g = {
        gain: makeParam(),
        connect() {
          return this;
        },
        disconnect() {
          gainValues.delete(g);
        },
      };
      createdGains.push(g);
      return g;
    },
    createBiquadFilter() {
      return {
        type: 'lowpass',
        frequency: makeParam(),
        Q: makeParam(),
        connect() {
          return this;
        },
        disconnect() {
          /* noop */
        },
      };
    },
    createOscillator() {
      const osc = {
        type: 'sine',
        frequency: makeParam(),
        onended: null as (() => void) | null,
        startedAt: null as number | null,
        stoppedAt: null as number | null,
        connect() {
          return this;
        },
        disconnect() {
          /* noop */
        },
        start(t = 0) {
          osc.startedAt = t;
        },
        stop(t = 0) {
          osc.stoppedAt = t;
        },
      };
      return osc;
    },
    createdGains,
  };
  return ctx;
}

function makeFakeDecoder(): (bytes: ArrayBuffer) => Promise<FakeDecodedAudioBuffer> {
  return decodePcmWavHeaderForTest;
}

function makeNoteOn(
  noteId: string,
  midiPitch: number,
  audioTime: number,
  owner: 'playback' | 'audition' = 'playback',
  velocity: number | null = 90,
): ScheduledNoteOnCommand {
  const { resolvedVelocity, velocitySource } = resolveRendererVelocity(velocity);
  return {
    audioTime,
    tick: 0,
    trackId: owner === 'audition' ? '__audition__' : 't1',
    noteId,
    midiPitch,
    rawVelocity: velocity,
    resolvedVelocity,
    velocitySource,
    channel: 0,
    owner,
  };
}

function makeNoteOff(
  noteId: string,
  midiPitch: number,
  audioTime: number,
  owner: 'playback' | 'audition' = 'playback',
): ScheduledNoteOffCommand {
  return {
    audioTime,
    tick: 0,
    trackId: owner === 'audition' ? '__audition__' : 't1',
    noteId,
    midiPitch,
    releaseVelocity: null,
    channel: 0,
    owner,
  };
}

describe('Phase 06.2.1 — Playback Safety, Voice Ownership, CC64 Reset & Sample Hardening', () => {
  it('Task A1: WebAudioPianoSynthesizer & PianoVoiceManager isolate playback and audition polyphony pools and namespaces', async () => {
    // 1. WebAudioPianoSynthesizer: playback cap = 6, audition cap = 3
    const fakeCtx = makeFakeWebAudioContext();
    const synth = new WebAudioPianoSynthesizer(fakeCtx as unknown as BaseAudioContext, {
      maxPolyphony: 6,
      maxAuditionPolyphony: 3,
    });
    await synth.initialize();
    assert.equal(synth.getDiagnostics().rendererKind, 'synthetic_fallback');

    // Fill playback pool completely with 6 dense voices, including literal colliding ID "audition_60_1"
    synth.noteOn(makeNoteOn('audition_60_1', 60, 0.0, 'playback'));
    for (let i = 1; i < 6; i += 1) {
      synth.noteOn(makeNoteOn(`pb_${i}`, 60 + i, i * 0.01, 'playback'));
    }
    assert.equal(synth.getDiagnostics().playbackVoiceCount, 6);
    assert.equal(synth.getDiagnostics().auditionVoiceCount, 0);

    // Audition 10 rapid notes (including identical literal noteId "audition_60_1") -> must NEVER steal or replace playback!
    synth.noteOn(makeNoteOn('audition_60_1', 72, 0.1, 'audition'));
    for (let i = 1; i < 10; i += 1) {
      synth.noteOn(makeNoteOn(`aud_${i}`, 72 + (i % 12), 0.1 + i * 0.01, 'audition'));
    }
    const diagMid = synth.getDiagnostics();
    assert.equal(diagMid.playbackVoiceCount, 6, 'audition MUST NOT steal any playback voice');
    assert.equal(diagMid.auditionVoiceCount, 3, 'audition pool capped strictly at maxAuditionPolyphony');
    assert.equal(diagMid.activeVoiceCount, 9);
    assert.equal(diagMid.totalVoicesStolen, 7, 'all 7 steals occurred strictly inside audition pool');

    // CC64 sustain ON affects playback ONLY — releasing an audition key MUST NOT trap it under score pedal!
    synth.controlChange({
      audioTime: 0.25,
      tick: 0,
      trackId: 't1',
      controlType: 'sustain_pedal',
      controllerNumber: 64,
      value: 127,
      channel: 0,
    });
    synth.noteOff(makeNoteOff('aud_9', 72, 0.26, 'audition'));
    assert.equal(synth.getDiagnostics().auditionVoiceCount, 2);
    assert.equal(synth.getDiagnostics().sustainedVoiceCount, 0);

    // Scoped allNotesOff({ owner: 'audition' }) releases remaining audition voices without touching playback or CC64!
    synth.allNotesOff(0.3, { owner: 'audition' });
    assert.equal(synth.getDiagnostics().auditionVoiceCount, 0);
    assert.equal(synth.getDiagnostics().playbackVoiceCount, 6);
    assert.equal(synth.getDiagnostics().pedalDown, true);

    // Scoped allNotesOff({ owner: 'playback' }) preserves a newly held audition voice!
    synth.noteOn(makeNoteOn('aud_live', 84, 0.31, 'audition'));
    synth.allNotesOff(0.32, { owner: 'playback' });
    assert.equal(synth.getDiagnostics().playbackVoiceCount, 0);
    assert.equal(synth.getDiagnostics().auditionVoiceCount, 1);
    assert.equal(synth.getDiagnostics().pedalDown, false);

    // Stolen playback sustained voices must NOT leave ghost IDs in SustainPedalController
    synth.controlChange({
      audioTime: 0.4,
      tick: 0,
      trackId: 't1',
      controlType: 'sustain_pedal',
      controllerNumber: 64,
      value: 127,
      channel: 0,
    });
    for (let i = 0; i < 6; i += 1) {
      synth.noteOn(makeNoteOn(`s_${i}`, 48 + i, 0.4 + i * 0.01, 'playback'));
      synth.noteOff(makeNoteOff(`s_${i}`, 48 + i, 0.45 + i * 0.01, 'playback'));
    }
    assert.equal(synth.getDiagnostics().sustainedVoiceCount, 6);
    synth.noteOn(makeNoteOn('s_6', 60, 0.6, 'playback')); // steals oldest sustained s_0
    assert.equal(synth.getDiagnostics().sustainedVoiceCount, 5);
    assert.equal(synth.getDiagnostics().playbackVoiceCount, 6);

    await synth.dispose();
    const afterDispose = synth.getDiagnostics();
    assert.equal(afterDispose.activeVoiceCount, 0);
    assert.equal(afterDispose.totalNodesCreated, afterDispose.totalNodesDisposed);

    // 2. SamplePianoRenderer / PianoVoiceManager: same strict isolation
    const origin = 'https://samples.mis.local';
    const policy: SampleUrlSecurityPolicy = { allowedOrigins: [origin], allowRelativeSameOrigin: false };
    const pack = await generateTestPianoSamplePack({ baseUrl: origin, roots: [60, 63, 66, 69, 72], velocityLayers: 'single' });
    const graph = new FakeSampleAudioGraph();
    const fetchImpl: SampleFetchPort = async (url) => {
      const buf = pack.filesByUrl.get(url);
      return buf
        ? { ok: true, status: 200, arrayBuffer: async () => buf.slice(0) }
        : { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const sampleRenderer = new SamplePianoRenderer({
      manifest: pack.manifest,
      urlPolicy: policy,
      graph,
      voiceOptions: { maxPolyphony: 5, maxAuditionPolyphony: 2 },
      loaderOptions: { fetchImpl, decodeImpl: makeFakeDecoder() },
    });
    await sampleRenderer.initialize();
    await sampleRenderer.preloadMidiRange(60, 72);

    for (let i = 0; i < 5; i += 1) {
      sampleRenderer.noteOn(makeNoteOn(i === 0 ? 'audition_60_1' : `sp_${i}`, 60, i * 0.01, 'playback'));
    }
    for (let i = 0; i < 6; i += 1) {
      sampleRenderer.noteOn(makeNoteOn(i === 0 ? 'audition_60_1' : `sa_${i}`, 72, 0.1 + i * 0.01, 'audition'));
    }
    assert.equal(sampleRenderer.getDiagnostics().playbackVoiceCount, 5);
    assert.equal(sampleRenderer.getDiagnostics().auditionVoiceCount, 2);

    // Playback allNotesOff leaves audition sample voices playing
    sampleRenderer.allNotesOff(0.5, { owner: 'playback' });
    assert.equal(sampleRenderer.getDiagnostics().playbackVoiceCount, 0);
    assert.equal(sampleRenderer.getDiagnostics().auditionVoiceCount, 2);

    await sampleRenderer.dispose();
    const sd = sampleRenderer.getDiagnostics();
    assert.equal(sd.activeVoiceCount, 0);
    assert.equal(sd.totalNodesCreated, sd.totalNodesDisposed);
  });

  it('Task B: Safe CC64 reset across stop, end, seek, load, pause/resume, loop, re-pedaling, idempotent resetControllers & custom renderer', async () => {
    // 1. Custom renderer where allNotesOff intentionally does NOT clear pedalDown!
    const customEvents: string[] = [];
    const customPedal = new SustainPedalController();
    const customRendererNoReset: PianoAudioRenderer = {
      name: 'strict-midi-cc123-renderer',
      async initialize() {
        /* noop */
      },
      noteOn(cmd) {
        customPedal.noteOn(cmd.noteId);
      },
      noteOff(cmd) {
        customPedal.noteOff(cmd.noteId);
      },
      controlChange(cmd) {
        if (cmd.controlType === 'sustain_pedal') {
          customEvents.push(`cc64:${cmd.value}`);
          customPedal.setPedalValue(cmd.value);
        }
      },
      allNotesOff() {
        customEvents.push('allNotesOff');
        // Deliberately leaves customPedal.pedalDown UNCHANGED!
      },
      getDiagnostics(): RendererDiagnostics {
        return {
          rendererName: 'strict-midi-cc123-renderer',
          rendererKind: 'test_recording',
          activeVoiceCount: customPedal.heldCount + customPedal.sustainedCount,
          playbackVoiceCount: customPedal.heldCount + customPedal.sustainedCount,
          auditionVoiceCount: 0,
          sustainedVoiceCount: customPedal.sustainedCount,
          pedalDown: customPedal.isPedalDown,
          totalNotesTriggered: 0,
          totalVoicesStolen: 0,
          totalNodesCreated: 0,
          totalNodesDisposed: 0,
          disposed: false,
        };
      },
      async dispose() {
        /* noop */
      },
    };

    const clock1 = new FakeAudioClock(0);
    const eng1 = new PianoPlaybackEngine(clock1, customRendererNoReset);
    const pedalScore = makeScore([makeNote('p1', 60, 0, 240)], [makeCc64('c_on', 0, 127)], 960);
    await eng1.load(pedalScore);
    await eng1.play();
    clock1.advanceBy(0.3);
    assert.equal(customRendererNoReset.getDiagnostics().pedalDown, true);
    eng1.stop();
    // Even though allNotesOff did NOT clear pedalDown, scheduler sent explicit CC64=0!
    assert.equal(customRendererNoReset.getDiagnostics().pedalDown, false);
    assert.ok(customEvents.includes('cc64:0'));
    await eng1.dispose();

    // 2. Full lifecycle with WebAudioPianoSynthesizer (verifying CC7/CC11 reset + idempotency + held vs sustained)
    const fakeCtx = makeFakeWebAudioContext();
    const synth = new WebAudioPianoSynthesizer(fakeCtx as unknown as BaseAudioContext);
    await synth.initialize();
    const chVol = fakeCtx.createdGains[0]!;
    const expr = fakeCtx.createdGains[1]!;

    synth.controlChange({ audioTime: 0, tick: 0, trackId: 't1', controlType: 'volume', controllerNumber: 7, value: 12, channel: 0 });
    synth.controlChange({ audioTime: 0, tick: 0, trackId: 't1', controlType: 'expression', controllerNumber: 11, value: 20, channel: 0 });
    synth.controlChange({ audioTime: 0, tick: 0, trackId: 't1', controlType: 'sustain_pedal', controllerNumber: 64, value: 127, channel: 0 });
    synth.noteOn(makeNoteOn('held_k', 60, 0.0, 'playback'));
    synth.noteOn(makeNoteOn('sust_k', 64, 0.0, 'playback'));
    synth.noteOn(makeNoteOn('aud_k', 72, 0.0, 'audition'));
    synth.noteOff(makeNoteOff('sust_k', 64, 0.05, 'playback'));
    assert.equal(synth.getDiagnostics().sustainedVoiceCount, 1);

    // resetControllers releases ONLY sustained playback key, keeps held playback & audition key, resets CC7/CC11 to 1.0
    synth.resetControllers(0.1);
    synth.resetControllers(0.1); // idempotent!
    assert.equal(synth.getDiagnostics().pedalDown, false);
    assert.equal(synth.getDiagnostics().sustainedVoiceCount, 0);
    assert.equal(synth.getDiagnostics().playbackVoiceCount, 1);
    assert.equal(synth.getDiagnostics().auditionVoiceCount, 1);
    assert.equal(chVol.gain.value, 1.0);
    assert.equal(expr.gain.value, 1.0);
    await synth.dispose();
    synth.resetControllers(0.2); // idempotent no-op after dispose

    // 3. Full scheduler matrix: stop, natural end, seek, pause/resume, load new doc, loop, re-pedaling
    const clock = new FakeAudioClock(0);
    const rec = new RecordingPianoRenderer();
    const engine = new PianoPlaybackEngine(clock, rec);

    // Re-pedaling at tick 480 with intentionally unsorted event IDs
    const s = makeScore(
      [makeNote('n1', 60, 0, 240), makeNote('n2', 64, 480, 240)],
      [makeCc64('z_on_0', 0, 127), makeCc64('a_on_480', 480, 127), makeCc64('z_off_480', 480, 0)],
      1440,
    );
    await engine.load(s);
    await engine.play();
    // Audition a live key DURING playback — pause/seek/loop/stop MUST NOT kill it!
    rec.noteOn(makeNoteOn('live_aud', 84, clock.currentTime, 'audition'));

    clock.advanceBy(0.35); // tick ~336: n1 sustained, pedal ON
    assert.equal(rec.getDiagnostics().pedalDown, true);
    assert.equal(rec.getDiagnostics().sustainedVoiceCount, 1);
    assert.equal(rec.getDiagnostics().auditionVoiceCount, 1);

    // Pause -> releases playback & resets CC64, keeps audition key
    engine.pause();
    assert.equal(rec.getDiagnostics().playbackVoiceCount, 0);
    assert.equal(rec.getDiagnostics().sustainedVoiceCount, 0);
    assert.equal(rec.getDiagnostics().pedalDown, false);
    assert.equal(rec.getDiagnostics().auditionVoiceCount, 1);

    // Resume inside pedal ON region -> restores pedalDown true, crosses re-pedal at 480 (OFF before ON)
    await engine.resume();
    assert.equal(rec.getDiagnostics().pedalDown, true);
    clock.advanceBy(0.35); // tick ~672
    const at480 = rec.controlChanges.filter((c) => c.tick === 480 && c.controlType === 'sustain_pedal');
    assert.deepEqual(
      at480.map((c) => c.value),
      [0, 127],
      're-pedaling at same tick must dispatch OFF before ON regardless of event_id',
    );

    // Natural end of score with pedal still ON -> pedal reset OFF, playback 0, audition still 1
    clock.advanceBy(1.5);
    assert.equal(engine.getPlaybackState(), 'STOPPED');
    assert.equal(rec.getDiagnostics().playbackVoiceCount, 0);
    assert.equal(rec.getDiagnostics().sustainedVoiceCount, 0);
    assert.equal(rec.getDiagnostics().pedalDown, false);
    assert.equal(rec.getDiagnostics().auditionVoiceCount, 1);

    // Loop [0, 480) with pedal ON -> wrap resets cleanly without stuck sustain
    engine.setLoop(0, 480);
    await engine.play();
    clock.advanceBy(1.1);
    assert.equal(rec.getDiagnostics().auditionVoiceCount, 1);
    engine.stop();
    assert.equal(rec.getDiagnostics().playbackVoiceCount, 0);
    assert.equal(rec.getDiagnostics().sustainedVoiceCount, 0);
    assert.equal(rec.getDiagnostics().pedalDown, false);

    // Load new doc without CC64 while previous doc is playing with pedal ON -> clean slate!
    engine.clearLoop();
    await engine.play();
    clock.advanceBy(0.3);
    assert.equal(rec.getDiagnostics().pedalDown, true);
    const cleanDoc = makeScore([makeNote('c1', 67, 0, 240)], [], 960);
    await engine.load(cleanDoc);
    assert.equal(rec.getDiagnostics().playbackVoiceCount, 0);
    assert.equal(rec.getDiagnostics().sustainedVoiceCount, 0);
    assert.equal(rec.getDiagnostics().pedalDown, false);
    assert.equal(rec.getDiagnostics().auditionVoiceCount, 1);

    await engine.dispose();
    assert.equal(rec.getDiagnostics().activeVoiceCount, 0);
    assert.equal(rec.getDiagnostics().totalNodesCreated, rec.getDiagnostics().totalNodesDisposed);
  });

  it('Task C: Velocity fallback for null is configurable, guarded against NaN, aligns preloadForScore, and never mutates Music IR or provenance', async () => {
    // Non-finite policy values safely fall back to DEFAULT_VELOCITY_POLICY (80)
    assert.deepEqual(resolveRendererVelocity(null), {
      resolvedVelocity: DEFAULT_VELOCITY_POLICY.defaultMidiVelocity,
      velocitySource: 'renderer_default',
    });
    assert.deepEqual(resolveRendererVelocity(null, { defaultMidiVelocity: Number.NaN }), {
      resolvedVelocity: 80,
      velocitySource: 'renderer_default',
    });
    assert.deepEqual(resolveRendererVelocity(null, { defaultMidiVelocity: Number.POSITIVE_INFINITY }), {
      resolvedVelocity: 80,
      velocitySource: 'renderer_default',
    });
    assert.deepEqual(resolveRendererVelocity(null, { defaultMidiVelocity: 42 }), {
      resolvedVelocity: 42,
      velocitySource: 'renderer_default',
    });
    assert.deepEqual(resolveRendererVelocity(107, { defaultMidiVelocity: 42 }), {
      resolvedVelocity: 107,
      velocitySource: 'music_ir',
    });

    // Deep-frozen Music IR document ensures zero mutation during load/play/stop
    const doc = deepFreeze(
      makeScore([makeNote('n_null', 60, 0, 240, null), makeNote('n_real', 64, 240, 240, 107)], [], 960),
    );
    const hashBefore = createHash('sha256').update(JSON.stringify(doc)).digest('hex');

    // 3-layer sample pack: verify PianoSampleSchedulerAdapter forwards engine velocityPolicy (40 -> pp layer!)
    const origin = 'https://samples.mis.local';
    const policy: SampleUrlSecurityPolicy = { allowedOrigins: [origin], allowRelativeSameOrigin: false };
    const pack = await generateTestPianoSamplePack({ baseUrl: origin, roots: [60, 64], velocityLayers: 'three' });
    const fetchedUrls: string[] = [];
    const fetchImpl: SampleFetchPort = async (url) => {
      fetchedUrls.push(url);
      const buf = pack.filesByUrl.get(url);
      return buf
        ? { ok: true, status: 200, arrayBuffer: async () => buf.slice(0) }
        : { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const graph = new FakeSampleAudioGraph();
    const fallback = new RecordingPianoRenderer();
    const renderer = new SamplePianoRenderer({
      manifest: pack.manifest,
      urlPolicy: policy,
      graph,
      fallbackRenderer: fallback,
      loaderOptions: { fetchImpl, decodeImpl: makeFakeDecoder() },
    });
    const clock = new FakeAudioClock(0);
    const engine = new PianoPlaybackEngine(clock, renderer, {
      velocityPolicy: { defaultMidiVelocity: 40 }, // pp layer!
    });
    assert.equal(engine.getVelocityPolicy().defaultMidiVelocity, 40);

    const adapter = new PianoSampleSchedulerAdapter(engine, renderer);
    const preload = await adapter.loadScore(doc);
    assert.equal(preload.failedZoneIds.length, 0);
    // Must have preloaded pp (for null->40) and ff (for 107), NOT mf (80)!
    assert.ok(fetchedUrls.some((u) => u.includes('pp')), `expected pp preload, got ${fetchedUrls.join(',')}`);
    assert.ok(!fetchedUrls.some((u) => u.includes('mf')), `should not preload mf layer: ${fetchedUrls.join(',')}`);

    await engine.play();
    clock.advanceBy(0.7);
    engine.stop();
    // Both notes played as acoustic samples (0 fallback notes!)
    const succDiag = renderer.getDiagnostics();
    assert.equal(succDiag.rendererKind, 'acoustic_sample');
    assert.equal(succDiag.sampleDiagnostics.activeRendererKind, 'acoustic_sample');
    assert.equal(succDiag.sampleDiagnostics.failureCategory, 'none');
    assert.equal(succDiag.sampleDiagnostics.sampleNotesPlayed, 2);
    assert.equal(succDiag.sampleDiagnostics.fallbackNotesPlayed, 0);

    // Music IR & provenance remain byte-identical
    const hashAfter = createHash('sha256').update(JSON.stringify(doc)).digest('hex');
    assert.equal(hashAfter, hashBefore);
    assert.equal(doc.tracks[0]!.notes[0]!.velocity, null);
    assert.equal(doc.tracks[0]!.notes[0]!.source_note_id, 'bp_n_null');
    assert.equal(doc.tracks[0]!.notes[1]!.velocity, 107);

    await adapter.dispose();
  });

  it('Task D: Codec unsupported, checksum mismatch, cache overflow, zero double-notes/stuck voices on switch, URL redaction & cleanup', async () => {
    const origin = 'https://samples.mis.local';
    const policy: SampleUrlSecurityPolicy = { allowedOrigins: [origin], allowRelativeSameOrigin: false };
    const pack = await generateTestPianoSamplePack({ baseUrl: origin, roots: [60, 64, 67], velocityLayers: 'single' });
    const score = makeScore([makeNote('n1', 60, 0, 240), makeNote('n2', 64, 240, 240)], [], 960);

    // 1. Codec unsupported detection
    const noneProbe = { canPlayType: () => '' as const };
    const caps = detectBrowserAudioCodecCapabilities(noneProbe);
    assert.equal(caps.supported, false);
    assert.equal(caps.unsupportedReasonCode, 'CODEC_UNSUPPORTED');
    const sel = selectCompatibleSampleManifest({
      opusManifest: pack.manifest,
      aacManifest: pack.manifest,
      probe: noneProbe,
    });
    assert.equal(sel.supported, false);
    assert.equal(sel.unsupportedReasonCode, 'CODEC_UNSUPPORTED');

    let fetchCountCodec = 0;
    const fbCodec = new RecordingPianoRenderer();
    const rCodec = new SamplePianoRenderer({
      manifest: pack.manifest,
      urlPolicy: policy,
      graph: new FakeSampleAudioGraph(),
      fallbackRenderer: fbCodec,
      codecSupported: false,
      loaderOptions: {
        fetchImpl: async () => {
          fetchCountCodec += 1;
          throw new Error('should not fetch');
        },
        decodeImpl: makeFakeDecoder(),
      },
    });
    await rCodec.initialize();
    await rCodec.preloadForScore(score);
    assert.equal(fetchCountCodec, 0, 'must not issue doomed fetches when codecSupported=false');
    const cd = rCodec.getDiagnostics();
    assert.equal(cd.rendererKind, 'synthetic_fallback');
    assert.equal(cd.sampleDiagnostics.healthStatus, 'fallback_active');
    assert.equal(cd.sampleDiagnostics.activeRendererKind, 'synthetic_fallback');
    assert.equal(cd.sampleDiagnostics.failureCategory, 'codec_unsupported');
    assert.equal(cd.sampleDiagnostics.degradedReasonCode, 'CODEC_UNSUPPORTED');
    rCodec.resetFallbackState();
    assert.equal(rCodec.getDiagnostics().sampleDiagnostics.fallbackActive, true, 'resetFallbackState cannot clear unsupported codec');
    await rCodec.dispose();

    // 2. Checksum mismatch during preload preserves INVALID_CHECKSUM & failureCategory: 'checksum_mismatch'
    let decodeCalled = 0;
    const fbChk = new RecordingPianoRenderer();
    const rChk = new SamplePianoRenderer({
      manifest: pack.manifest,
      urlPolicy: policy,
      graph: new FakeSampleAudioGraph(),
      fallbackRenderer: fbChk,
      loaderOptions: {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
        }),
        decodeImpl: async (b) => {
          decodeCalled += 1;
          return makeFakeDecoder()(b);
        },
      },
    });
    await rChk.preloadForScore(score);
    assert.equal(decodeCalled, 0, 'must reject tampered bytes BEFORE decodeAudioData');
    const chkd = rChk.getDiagnostics();
    assert.equal(chkd.sampleDiagnostics.degradedReasonCode, 'INVALID_CHECKSUM');
    assert.equal(chkd.sampleDiagnostics.failureCategory, 'checksum_mismatch');
    assert.ok(chkd.sampleDiagnostics.loader.totalChecksumFailures >= 1);
    await rChk.dispose();

    // 3. Decode failure reports codec_unsupported + totalDecodeFailures
    const fbDec = new RecordingPianoRenderer();
    const rDec = new SamplePianoRenderer({
      manifest: pack.manifest,
      urlPolicy: policy,
      graph: new FakeSampleAudioGraph(),
      fallbackRenderer: fbDec,
      loaderOptions: {
        fetchImpl: async (url) => ({
          ok: true,
          status: 200,
          arrayBuffer: async () => pack.filesByUrl.get(url)!.slice(0),
        }),
        decodeImpl: async () => {
          throw new Error('EncodingError on https://s3.mis.local/a.ogg?X-Amz-Signature=SECRET_SIG');
        },
      },
    });
    await rDec.preloadForScore(score);
    const dd = rDec.getDiagnostics();
    assert.equal(dd.sampleDiagnostics.failureCategory, 'codec_unsupported');
    assert.ok(dd.sampleDiagnostics.loader.totalDecodeFailures >= 1);
    await rDec.dispose();

    // 4. Sensitive URL redaction in manifest errors, loader errors, and healthChange messages
    assert.equal(
      redactSensitiveUrlText('err https://alice:pass123@s3.example/x.ogg?X-Amz-Signature=TOPSECRET#frag!'),
      'err https://[REDACTED]@s3.example/x.ogg?[REDACTED]#[REDACTED]',
    );
    assert.throws(
      () => assertSafeSampleUrl('/samples/../../x.ogg?token=SUPERSECRET', policy, 'private_signed'),
      (err: unknown) =>
        err instanceof SampleManifestValidationError && !err.message.includes('SUPERSECRET'),
    );
    const healthMsgs: string[] = [];
    const rNet = new SamplePianoRenderer({
      manifest: pack.manifest,
      urlPolicy: policy,
      graph: new FakeSampleAudioGraph(),
      fallbackRenderer: new RecordingPianoRenderer(),
      fallbackFailureThreshold: 1,
      onHealthChange: (e: RendererHealthChangeEvent) => healthMsgs.push(e.message),
      loaderOptions: {
        maxRetries: 0,
        fetchImpl: async () => {
          throw new Error('Failed to fetch https://user:pw@s3.mis.local/c4.ogg?token=LEAK_ME_NOT');
        },
        decodeImpl: makeFakeDecoder(),
      },
    });
    await rNet.initialize();
    rNet.noteOn(makeNoteOn('net1', 60, 0));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(rNet.getDiagnostics().sampleDiagnostics.failureCategory, 'sample_load_failure');
    assert.ok(healthMsgs.every((m) => !m.includes('LEAK_ME_NOT') && !m.includes('user:pw')));
    assert.ok(!rNet.getDiagnostics().sampleDiagnostics.degradedMessage?.includes('LEAK_ME_NOT'));
    await rNet.dispose();
    assert.equal(rNet.getDiagnostics().sampleDiagnostics.loader.inFlightCount, 0);
    assert.equal(rNet.getDiagnostics().totalNodesCreated, rNet.getDiagnostics().totalNodesDisposed);

    // 5. Cache smaller than a single decoded sample throws non-retryable SAMPLE_SIZE_LIMIT_EXCEEDED
    const tinyCache = new PianoSampleCache<FakeDecodedAudioBuffer>({ maxCacheBytes: 1024 });
    const rTiny = new SamplePianoRenderer({
      manifest: pack.manifest,
      urlPolicy: policy,
      graph: new FakeSampleAudioGraph(),
      cache: tinyCache,
      fallbackRenderer: new RecordingPianoRenderer(),
      loaderOptions: {
        fetchImpl: async (url) => ({
          ok: true,
          status: 200,
          arrayBuffer: async () => pack.filesByUrl.get(url)!.slice(0),
        }),
        decodeImpl: makeFakeDecoder(),
      },
    });
    await assert.rejects(
      () => rTiny.loader.loadZone(pack.manifest.zones[0]!),
      (err: unknown) =>
        err instanceof SampleLoadError && err.code === 'SAMPLE_SIZE_LIMIT_EXCEEDED' && !err.retryable,
    );
    await rTiny.dispose();

    // 6. ZERO double notes & ZERO stuck voices when switching fallback <-> sample on same noteId,
    //    PLUS mid-pedal CC64 sync into lazily initialized fallback renderer!
    const fbSwitch = new RecordingPianoRenderer();
    const graphSwitch = new FakeSampleAudioGraph();
    let allowFetch = false;
    const rSwitch = new SamplePianoRenderer({
      manifest: pack.manifest,
      urlPolicy: policy,
      graph: graphSwitch,
      fallbackRenderer: fbSwitch,
      fallbackFailureThreshold: 10,
      loaderOptions: {
        maxRetries: 0,
        fetchImpl: async (url) => {
          if (!allowFetch) return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) };
          return { ok: true, status: 200, arrayBuffer: async () => pack.filesByUrl.get(url)!.slice(0) };
        },
        decodeImpl: makeFakeDecoder(),
      },
    });
    await rSwitch.initialize();

    // Cold cache miss -> routes `dup_id` to fallback
    rSwitch.noteOn(makeNoteOn('dup_id', 60, 0.0, 'playback'));
    assert.equal(fbSwitch.getDiagnostics().activeVoiceCount, 1);
    assert.equal(rSwitch.getDiagnostics().activeVoiceCount, 1);

    // Warm cache, retrigger SAME `dup_id` before noteOff -> must release fallback, switch cleanly to sample!
    allowFetch = true;
    await rSwitch.preloadMidiRange(60, 60);
    rSwitch.noteOn(makeNoteOn('dup_id', 60, 0.1, 'playback'));
    assert.equal(fbSwitch.getDiagnostics().activeVoiceCount, 0, 'old fallback voice must be released (no double note!)');
    assert.equal(rSwitch.getDiagnostics().activeVoiceCount, 1, 'only 1 active voice across both backends');

    // Evict cache and retrigger SAME `dup_id` -> must release sample, switch cleanly to fallback!
    rSwitch.cache.clear();
    allowFetch = false;
    rSwitch.noteOn(makeNoteOn('dup_id', 60, 0.2, 'playback'));
    assert.equal(fbSwitch.getDiagnostics().activeVoiceCount, 1);
    assert.equal(rSwitch.getDiagnostics().activeVoiceCount, 1, 'old sample voice must be released (no double note!)');
    rSwitch.noteOff(makeNoteOff('dup_id', 60, 0.3, 'playback'));
    assert.equal(rSwitch.getDiagnostics().activeVoiceCount, 0);
    assert.equal(fbSwitch.getDiagnostics().activeVoiceCount, 0);
    await rSwitch.dispose();

    // 7. Mid-pedal lazy fallback initialization mirrors CC64=127 & resetControllers clears both!
    const fbPedal = new RecordingPianoRenderer();
    const rPedal = new SamplePianoRenderer({
      manifest: pack.manifest,
      urlPolicy: policy,
      graph: new FakeSampleAudioGraph(),
      fallbackRenderer: fbPedal,
      loaderOptions: {
        maxRetries: 0,
        fetchImpl: async () => ({ ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) }),
        decodeImpl: makeFakeDecoder(),
      },
    });
    await rPedal.initialize();
    rPedal.controlChange({
      audioTime: 0,
      tick: 0,
      trackId: 't1',
      controlType: 'sustain_pedal',
      controllerNumber: 64,
      value: 127,
      channel: 0,
    });
    // Fallback initializes lazily NOW -> must inherit pedalDown=true
    rPedal.noteOn(makeNoteOn('mp1', 60, 0.05, 'playback'));
    assert.equal(fbPedal.getDiagnostics().pedalDown, true);
    rPedal.noteOff(makeNoteOff('mp1', 60, 0.1, 'playback'));
    assert.equal(fbPedal.getDiagnostics().sustainedVoiceCount, 1);
    rPedal.resetControllers(0.2);
    assert.equal(rPedal.getDiagnostics().pedalDown, false);
    assert.equal(rPedal.getDiagnostics().sustainedVoiceCount, 0);
    assert.equal(fbPedal.getDiagnostics().pedalDown, false);
    assert.equal(fbPedal.getDiagnostics().sustainedVoiceCount, 0);
    await rPedal.dispose();
  });
});
