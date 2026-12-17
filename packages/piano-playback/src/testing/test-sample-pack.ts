/**
 * MIS-Authored Deterministic PCM WAV Test Sample Pack Generator & Reference Pieces (Phase 05.6).
 *
 * Commercial Licensing Hygiene:
 * - 100% MIS-authored procedural RIFF/PCM 16-bit WAV audio generated at test runtime.
 * - Zero third-party unlicensed audio files, zero binary sample blobs committed to Git.
 * - Models realistic 88-key minor-third key mapping (`A0, C1, D#1, F#1 ... C8`, identical zone
 *   topology to Salamander Grand Piano V3) with optional 1-layer or 3-velocity-layer packs
 *   (`pp`, `mf`, `ff`) and genuine Web Crypto SHA-256 checksums.
 * - Valid RIFF/WAVE files decode natively in real Chromium/Safari `AudioContext.decodeAudioData()`.
 */

import {
  createEmptyPianoScore,
  synchronizeDerivedSeconds,
  type MusicIrNoteEvent,
  type MusicIrScoreDocument,
} from '@mis/music-ir';
import { computeSha256Hex } from '../samples/sample-loader.js';
import {
  PIANO_SAMPLE_MANIFEST_SCHEMA_VERSION,
  type PianoSampleManifest,
  type PianoSampleVelocityLayer,
  type PianoSampleZone,
} from '../samples/sample-manifest.js';

/**
 * Full 88-key piano minor-third root notes (30 roots: A0=21 through C8=108).
 * Guarantees max pitch-shift <= 2 semitones across all 88 keys (A0..C8)!
 */
export const PIANO_88_MINOR_THIRD_ROOTS: readonly number[] = [
  21, 24, 27, 30, 33, 36, 39, 42, 45, 48,
  51, 54, 57, 60, 63, 66, 69, 72, 75, 78,
  81, 84, 87, 90, 93, 96, 99, 102, 105, 108,
];

function midiToHz(midi: number): number {
  return 440.0 * Math.pow(2.0, (midi - 69) / 12.0);
}

/**
 * Encodes a real 16-bit mono PCM RIFF/WAVE buffer with harmonic piano-like partials,
 * hammer brightness scaled by velocity layer, and natural pitch-dependent decay.
 */
export function encodePianoTestWav(params: {
  midiPitch: number;
  velocityNorm: number;
  durationSeconds?: number;
  sampleRate?: number;
}): ArrayBuffer {
  const sampleRate = params.sampleRate ?? 22050;
  const durationSeconds = params.durationSeconds ?? 0.35;
  const numSamples = Math.max(256, Math.floor(sampleRate * durationSeconds));
  const dataSize = numSamples * 2; // 16-bit mono
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };

  // Standard RIFF/WAVE PCM header
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format = 1
  view.setUint16(22, 1, true); // Mono = 1 channel
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  const f0 = midiToHz(params.midiPitch);
  const v = Math.max(0.1, Math.min(1.0, params.velocityNorm));
  const decayRate = 3.2 + ((params.midiPitch - 21) / 87) * 5.0;
  const inharm = 0.00018 * Math.pow(f0 / 261.63, 1.2);
  const nyquist = sampleRate * 0.45;

  for (let i = 0; i < numSamples; i += 1) {
    const t = i / sampleRate;
    const attack = t < 0.004 ? t / 0.004 : 1.0;
    const env = attack * Math.exp(-decayRate * t);

    let sample = 0;
    // Fundamental + upper harmonics scaled by velocity layer brightness
    const partials: Array<[number, number]> = [
      [1, 0.65],
      [2, 0.25 * (0.4 + 0.6 * v)],
      [3, 0.12 * v],
      [4, 0.06 * v * v],
    ];
    for (const [k, amp] of partials) {
      const fk = k * f0 * Math.sqrt(1 + inharm * k * k);
      if (fk < nyquist) {
        sample += amp * Math.sin(2 * Math.PI * fk * t);
      }
    }
    const scaled = Math.max(-0.98, Math.min(0.98, sample * env * (0.45 + 0.45 * v)));
    view.setInt16(44 + i * 2, Math.round(scaled * 32767), true);
  }

  return buffer;
}

export interface GeneratedTestSamplePack {
  readonly manifest: PianoSampleManifest;
  readonly filesByAssetKey: ReadonlyMap<string, ArrayBuffer>;
  readonly filesByUrl: ReadonlyMap<string, ArrayBuffer>;
}

/**
 * Builds a complete, SHA-256 verified test `PianoSampleManifest` and its in-memory WAV payloads.
 */
export async function generateTestPianoSamplePack(options?: {
  baseUrl?: string;
  manifestId?: string;
  sampleVersion?: string;
  velocityLayers?: 'single' | 'three';
  roots?: readonly number[];
  durationSeconds?: number;
  sampleRate?: number;
}): Promise<GeneratedTestSamplePack> {
  const baseUrl = (options?.baseUrl ?? 'https://samples.mis.local').replace(/\/$/, '');
  const manifestId = options?.manifestId ?? 'mis-test-grand-v1';
  const sampleVersion = options?.sampleVersion ?? '1.0.0';
  const sampleRate = options?.sampleRate ?? 22050;
  const durationSeconds = options?.durationSeconds ?? 0.35;
  const roots = [...(options?.roots ?? PIANO_88_MINOR_THIRD_ROOTS)].sort((a, b) => a - b);

  const velocityLayers: PianoSampleVelocityLayer[] =
    options?.velocityLayers === 'single'
      ? [{ layerId: 'v1', name: 'single-layer', minVelocity: 1, maxVelocity: 127 }]
      : [
          { layerId: 'pp', name: 'pianissimo', minVelocity: 1, maxVelocity: 48 },
          { layerId: 'mf', name: 'mezzo-forte', minVelocity: 49, maxVelocity: 96 },
          { layerId: 'ff', name: 'fortissimo', minVelocity: 97, maxVelocity: 127 },
        ];

  const filesByAssetKey = new Map<string, ArrayBuffer>();
  const filesByUrl = new Map<string, ArrayBuffer>();
  const zones: PianoSampleZone[] = [];

  for (const layer of velocityLayers) {
    const velNorm = ((layer.minVelocity + layer.maxVelocity) / 2) / 127.0;

    for (let idx = 0; idx < roots.length; idx += 1) {
      const root = roots[idx]!;
      const prevRoot = idx > 0 ? roots[idx - 1]! : 21;
      const nextRoot = idx < roots.length - 1 ? roots[idx + 1]! : 108;

      const minNote = idx === 0 ? Math.max(21, root - 2) : Math.floor((prevRoot + root) / 2) + 1;
      const maxNote = idx === roots.length - 1 ? Math.min(108, root + 2) : Math.floor((root + nextRoot) / 2);

      const assetKey = `piano/${manifestId}/${sampleVersion}/${layer.layerId}_m${root}.wav`;
      const url = `${baseUrl}/${assetKey}`;
      const wav = encodePianoTestWav({
        midiPitch: root,
        velocityNorm: velNorm,
        durationSeconds,
        sampleRate,
      });
      const sha256 = await computeSha256Hex(wav);

      filesByAssetKey.set(assetKey, wav);
      filesByUrl.set(url, wav);

      zones.push({
        zoneId: `${layer.layerId}_m${root}`,
        rootNote: root,
        minNote: Math.max(21, Math.min(root, minNote)),
        maxNote: Math.min(108, Math.max(root, maxNote)),
        velocityLayerId: layer.layerId,
        assetKey,
        url,
        format: 'audio/wav',
        sampleRate,
        byteLength: wav.byteLength,
        sha256,
        loopPoints: null,
        attackSeconds: 0.003,
        releaseSeconds: 0.12,
      });
    }
  }

  const manifest: PianoSampleManifest = {
    schemaVersion: PIANO_SAMPLE_MANIFEST_SCHEMA_VERSION,
    manifestId,
    instrumentName: 'MIS Deterministic Acoustic Test Piano Pack (Synthetic WAV Fixture)',
    sampleVersion,
    accessScope: 'public_cdn',
    license: {
      spdxId: 'MIT',
      name: 'MIS Internal Procedural Test Fixture',
      author: 'Music Intelligence Studio Engineering',
      sourceUrl: 'https://musicintelligencestudio.internal/licenses/test-fixture',
      commercialUseAllowed: true,
      redistributionAllowed: true,
      attributionRequired: false,
      attributionText: null,
      formatConversionAllowed: true,
      verifiedAt: '2026-12-16T00:00:00Z',
    },
    defaults: {
      sampleRate,
      format: 'audio/wav',
      maxPitchShiftSemitones: 3,
      attackSeconds: 0.003,
      releaseSeconds: 0.12,
    },
    velocityLayers,
    zones,
  };

  return { manifest, filesByAssetKey, filesByUrl };
}

export interface PianoReferencePiece {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly score: MusicIrScoreDocument;
}

function makeRefNote(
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
    onset_seconds: null,
    duration_seconds: null,
    velocity,
    release_velocity: null,
    confidence: 0.95,
    source_note_id: id,
    source_segment_id: 'ref_seg_0',
  };
}

/**
 * Five standardized Canonical Music IR v1.0.0 piano reference pieces for repeatable comparative
 * evaluation (WebAudioPianoSynthesizer vs SamplePianoRenderer).
 */
export function createPianoReferencePieces(): readonly PianoReferencePiece[] {
  // 1. Velocity Staircase (pp -> mf -> ff + null velocity)
  const velDoc = createEmptyPianoScore({
    scoreId: 'ref-velocity-staircase',
    workspaceId: 'ws-bench',
    projectId: 'proj-bench',
    title: 'Reference 1 — Dynamic Velocity Staircase',
    ppq: 480,
  });
  const vels: Array<number | null> = [20, 40, 60, 80, 100, 124, null];
  velDoc.tracks[0]!.notes = vels.map((v, i) => makeRefNote(`v_${i}`, 60 + i * 2, i * 480, 420, v));
  velDoc.duration_ticks = vels.length * 480;

  // 2. Full 88-Key Chromatic Span (A0=21 to C8=108)
  const spanDoc = createEmptyPianoScore({
    scoreId: 'ref-88-key-span',
    workspaceId: 'ws-bench',
    projectId: 'proj-bench',
    title: 'Reference 2 — 88-Key Chromatic Span (A0..C8)',
    ppq: 480,
  });
  spanDoc.tracks[0]!.notes = Array.from({ length: 88 }, (_, i) =>
    makeRefNote(`k_${21 + i}`, 21 + i, i * 120, 100, 84),
  );
  spanDoc.duration_ticks = 88 * 120;

  // 3. Dense Romantic Chords + CC64 Sustain Pedal (heavy polyphony stress)
  const chordDoc = createEmptyPianoScore({
    scoreId: 'ref-dense-chords-pedal',
    workspaceId: 'ws-bench',
    projectId: 'proj-bench',
    title: 'Reference 3 — Dense Polyphonic Chords & CC64 Sustain',
    ppq: 480,
  });
  const chordNotes: MusicIrNoteEvent[] = [];
  const chordPitches = [36, 43, 48, 52, 55, 60, 64, 67, 72, 76, 79, 84];
  for (let bar = 0; bar < 8; bar += 1) {
    const baseTick = bar * 480;
    for (let j = 0; j < chordPitches.length; j += 1) {
      chordNotes.push(
        makeRefNote(`ch_${bar}_${j}`, chordPitches[j]!, baseTick + j * 10, 360, 70 + (bar % 4) * 14),
      );
    }
  }
  chordDoc.tracks[0]!.notes = chordNotes;
  chordDoc.tracks[0]!.control_events = [
    { event_id: 'ped_1_on', type: 'sustain_pedal', tick: 0, value: 127, controller_number: 64 },
    { event_id: 'ped_1_off', type: 'sustain_pedal', tick: 1920, value: 0, controller_number: 64 },
    { event_id: 'ped_2_on', type: 'sustain_pedal', tick: 1980, value: 127, controller_number: 64 },
    { event_id: 'ped_2_off', type: 'sustain_pedal', tick: 3840, value: 0, controller_number: 64 },
  ];
  chordDoc.duration_ticks = 8 * 480 + 240;

  // 4. Rapid Repeated Same-Pitch Notes (overlap & release check)
  const repDoc = createEmptyPianoScore({
    scoreId: 'ref-repeated-overlap',
    workspaceId: 'ws-bench',
    projectId: 'proj-bench',
    title: 'Reference 4 — Rapid Repeated Same-Pitch Articulation',
    ppq: 480,
  });
  repDoc.tracks[0]!.notes = Array.from({ length: 16 }, (_, i) =>
    makeRefNote(`rep_${i}`, 69, i * 120, 180, 64 + (i % 4) * 16),
  );
  repDoc.duration_ticks = 16 * 120 + 240;

  // 5. Long Multi-Tempo Piece (5 minutes, 1,200 notes across 3 tempos)
  const longDoc = createEmptyPianoScore({
    scoreId: 'ref-long-multi-tempo',
    workspaceId: 'ws-bench',
    projectId: 'proj-bench',
    title: 'Reference 5 — Long 5-Minute Multi-Tempo Passage',
    ppq: 480,
  });
  longDoc.tempo_map = [
    { tick: 0, bpm: 120 },
    { tick: 400 * 240, bpm: 96 },
    { tick: 800 * 240, bpm: 132 },
  ];
  longDoc.tracks[0]!.notes = Array.from({ length: 1200 }, (_, i) =>
    makeRefNote(`lg_${i}`, 36 + (i % 48), i * 240, 200, 40 + (i % 3) * 32),
  );
  longDoc.duration_ticks = 1200 * 240;

  return [
    {
      id: 'velocity_staircase',
      name: 'Dynamic Velocity Staircase',
      description: 'Tests pp/mf/ff velocity layer transitions and null-velocity fallback.',
      score: synchronizeDerivedSeconds(velDoc),
    },
    {
      id: 'full_88_keys',
      name: '88-Key Chromatic Span (A0..C8)',
      description: 'Validates all 88 MIDI pitches (21..108) and minor-third pitch shifting bounds.',
      score: synchronizeDerivedSeconds(spanDoc),
    },
    {
      id: 'dense_chords_pedal',
      name: 'Dense Polyphonic Chords + CC64 Sustain',
      description: 'Exercises 12-note sustained chords, voice stealing under 16/32/64 caps, and damper lift.',
      score: synchronizeDerivedSeconds(chordDoc),
    },
    {
      id: 'repeated_overlap',
      name: 'Rapid Repeated Same-Pitch Overlap',
      description: 'Tests note_id-keyed overlapping same-pitch re-articulation and clean release.',
      score: synchronizeDerivedSeconds(repDoc),
    },
    {
      id: 'long_multi_tempo',
      name: 'Long 5-Minute Multi-Tempo Piece',
      description: 'Validates memory stability, LRU cache hit rate, and zero drift over extended playback.',
      score: synchronizeDerivedSeconds(longDoc),
    },
  ];
}
