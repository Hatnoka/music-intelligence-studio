import {
  DEFAULT_MUSIC_IR_PPQ,
  MUSIC_IR_SCHEMA_VERSION,
  synchronizeDerivedSeconds,
  type MusicIrControlEvent,
  type MusicIrNoteEvent,
  type MusicIrScoreDocument,
  type MusicIrTrack,
} from '@mis/music-ir';
import type { PersistedRevisionSummary } from '@mis/piano-roll';

export const DEMO_WORKSPACE_ID = 'demo-ws-public';
export const DEMO_PROJECT_ID = 'demo-proj-sandbox';

export interface DemoRevisionRecord {
  readonly summary: PersistedRevisionSummary;
  readonly document: MusicIrScoreDocument;
}

export interface DemoScoreRecord {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly description: string;
  readonly difficulty: 'Starter' | 'Intermediate' | 'Multi-track' | 'Blank';
  readonly keyLabel: string;
  readonly tempoBpm: number;
  readonly meterLabel: string;
  readonly isBuiltin: boolean;
  readonly version: number;
  readonly currentRevisionId: string;
  readonly updatedAt: string;
  readonly revisions: DemoRevisionRecord[];
}

const PPQ = DEFAULT_MUSIC_IR_PPQ; // 480
const Q = PPQ; // quarter note = 480
const E = PPQ / 2; // eighth note = 240
const H = PPQ * 2; // half note = 960
const DH = PPQ * 3; // dotted half = 1440

interface SimpleNote {
  readonly id: string;
  readonly pitch: number;
  readonly onset: number;
  readonly dur: number;
  readonly vel: number | null;
  readonly hand?: 'left' | 'right';
}

interface SimpleCc64 {
  readonly id: string;
  readonly tick: number;
  readonly value: number;
}

function makeNotes(items: readonly SimpleNote[]): MusicIrNoteEvent[] {
  return items
    .map((n) => ({
      note_id: n.id,
      pitch_midi: n.pitch,
      onset_ticks: n.onset,
      duration_ticks: n.dur,
      onset_seconds: null,
      duration_seconds: null,
      velocity: n.vel,
      release_velocity: null,
      confidence: null,
      source_note_id: null,
      source_segment_id: null,
      hand: n.hand ?? null,
    }))
    .sort((a, b) => a.onset_ticks - b.onset_ticks || a.pitch_midi - b.pitch_midi);
}

function makeCc64(items: readonly SimpleCc64[]): MusicIrControlEvent[] {
  return items
    .map((c) => ({
      event_id: c.id,
      type: 'sustain_pedal' as const,
      tick: c.tick,
      value: c.value,
      controller_number: 64,
      time_seconds: null,
      source: 'user',
    }))
    .sort((a, b) => a.tick - b.tick || a.event_id.localeCompare(b.event_id));
}

function makePianoTrack(
  trackId: string,
  name: string,
  channel: number,
  notes: readonly SimpleNote[],
  cc64: readonly SimpleCc64[] = [],
): MusicIrTrack {
  return {
    track_id: trackId,
    name,
    instrument_type: 'piano',
    instrument_program: 0,
    channel,
    volume: 0.9,
    pan: 0,
    mute: false,
    solo: false,
    notes: makeNotes(notes),
    control_events: makeCc64(cc64),
  };
}

function buildDoc(params: {
  scoreId: string;
  title: string;
  revisionId: string;
  parentRevisionId: string | null;
  bpm: number;
  numerator: number;
  denominator: number;
  fifths: number;
  mode: 'major' | 'minor';
  durationTicks: number;
  tracks: MusicIrTrack[];
  createdAt: string;
  updatedAt: string;
  notes?: string;
}): MusicIrScoreDocument {
  const raw: MusicIrScoreDocument = {
    score_id: params.scoreId,
    workspace_id: DEMO_WORKSPACE_ID,
    project_id: DEMO_PROJECT_ID,
    title: params.title,
    schema_version: MUSIC_IR_SCHEMA_VERSION,
    revision_id: params.revisionId,
    parent_revision_id: params.parentRevisionId,
    ppq: PPQ,
    duration_ticks: params.durationTicks,
    duration_seconds: 0,
    tempo_map: [{ tick: 0, bpm: params.bpm, source: 'user' }],
    time_signature_map: [
      { tick: 0, numerator: params.numerator, denominator: params.denominator },
    ],
    key_signature_map: [{ tick: 0, fifths: params.fifths, mode: params.mode }],
    tracks: params.tracks,
    metadata: {
      composer: 'MIS Demo Library',
      notes: params.notes ?? 'Built-in browser-only demonstration score.',
      tags: ['public-demo', 'piano'],
    },
    source_provenance: {
      source_type: 'MANUAL_COMPOSITION',
      transcription_job_id: null,
      transcription_output_sha256: null,
      provider_id: null,
      model_id: null,
      model_version: null,
      preprocessing_profile_id: null,
      preprocessing_profile_version: null,
      source_audio_sha256: null,
      processed_audio_sha256: null,
      result_schema_version: null,
      is_mock_output: null,
      converted_at: null,
      conversion_warnings: [],
    },
    created_at: params.createdAt,
    updated_at: params.updatedAt,
  };
  return synchronizeDerivedSeconds(raw);
}

export function buildRevisionSummary(params: {
  id: string;
  revisionNumber: number;
  parentRevisionId: string | null;
  parentRevisionNumber: number | null;
  restoredFromRevisionId?: string | null;
  restoredFromRevisionNumber?: number | null;
  authorDisplayName: string;
  source: 'USER_EDIT' | 'RESTORE';
  changeSummary: string;
  createdAt: string;
  isCurrent: boolean;
  document: MusicIrScoreDocument;
}): PersistedRevisionSummary {
  const noteCount = params.document.tracks.reduce((sum, t) => sum + t.notes.length, 0);
  const firstTempo = params.document.tempo_map[0]?.bpm ?? null;
  const firstTs = params.document.time_signature_map[0] ?? null;
  return {
    id: params.id,
    revisionNumber: params.revisionNumber,
    parentRevisionId: params.parentRevisionId,
    parentRevisionNumber: params.parentRevisionNumber,
    restoredFromRevisionId: params.restoredFromRevisionId ?? null,
    restoredFromRevisionNumber: params.restoredFromRevisionNumber ?? null,
    authorUserId: null,
    authorDisplayName: params.authorDisplayName,
    source: params.source,
    documentSourceType: params.document.source_provenance?.source_type ?? null,
    irSchemaVersion: params.document.schema_version,
    trackCount: params.document.tracks.length,
    noteCount,
    ppq: params.document.ppq,
    durationTicks: params.document.duration_ticks,
    initialTempoBpm: firstTempo,
    initialTimeSignature: firstTs
      ? { numerator: firstTs.numerator, denominator: firstTs.denominator }
      : null,
    isCurrent: params.isCurrent,
    storageMode: 'INLINE_BROWSER_DEMO',
    snapshotByteSize: new TextEncoder().encode(JSON.stringify(params.document)).byteLength,
    changeSummary: params.changeSummary,
    createdAt: params.createdAt,
  };
}

// -----------------------------------------------------------------------------
// 1. Nocturne Sketch in C Minor (3/4, 76 BPM, 3 seeded revisions)
// -----------------------------------------------------------------------------
function buildNocturneScore(): DemoScoreRecord {
  const scoreId = 'nocturne-sketch-cm';
  const title = 'Nocturne Sketch in C Minor';
  const bar = DH; // 1440 ticks per 3/4 bar

  const bars1to4Base: SimpleNote[] = [
    // Bar 1: Cm
    { id: 'noc-lh-1', pitch: 48, onset: 0, dur: E, vel: 68, hand: 'left' },
    { id: 'noc-lh-2', pitch: 55, onset: E, dur: E, vel: 58, hand: 'left' },
    { id: 'noc-lh-3', pitch: 60, onset: Q, dur: E, vel: 56, hand: 'left' },
    { id: 'noc-lh-4', pitch: 63, onset: Q + E, dur: E, vel: 54, hand: 'left' },
    { id: 'noc-lh-5', pitch: 60, onset: H, dur: E, vel: 52, hand: 'left' },
    { id: 'noc-lh-6', pitch: 55, onset: H + E, dur: E, vel: 50, hand: 'left' },
    { id: 'noc-rh-1', pitch: 72, onset: 0, dur: H, vel: 82, hand: 'right' },
    { id: 'noc-rh-2', pitch: 74, onset: H, dur: Q, vel: 78, hand: 'right' },

    // Bar 2: Ab
    { id: 'noc-lh-7', pitch: 44, onset: bar, dur: E, vel: 66, hand: 'left' },
    { id: 'noc-lh-8', pitch: 51, onset: bar + E, dur: E, vel: 56, hand: 'left' },
    { id: 'noc-lh-9', pitch: 56, onset: bar + Q, dur: E, vel: 54, hand: 'left' },
    { id: 'noc-lh-10', pitch: 60, onset: bar + Q + E, dur: E, vel: 52, hand: 'left' },
    { id: 'noc-lh-11', pitch: 56, onset: bar + H, dur: E, vel: 50, hand: 'left' },
    { id: 'noc-lh-12', pitch: 51, onset: bar + H + E, dur: E, vel: 48, hand: 'left' },
    { id: 'noc-rh-3', pitch: 75, onset: bar, dur: Q + E, vel: 86, hand: 'right' },
    { id: 'noc-rh-4', pitch: 74, onset: bar + Q + E, dur: E, vel: 74, hand: 'right' },
    { id: 'noc-rh-5', pitch: 72, onset: bar + H, dur: Q, vel: 76, hand: 'right' },

    // Bar 3: Fm
    { id: 'noc-lh-13', pitch: 41, onset: bar * 2, dur: E, vel: 68, hand: 'left' },
    { id: 'noc-lh-14', pitch: 48, onset: bar * 2 + E, dur: E, vel: 56, hand: 'left' },
    { id: 'noc-lh-15', pitch: 53, onset: bar * 2 + Q, dur: E, vel: 54, hand: 'left' },
    { id: 'noc-lh-16', pitch: 56, onset: bar * 2 + Q + E, dur: E, vel: 54, hand: 'left' },
    { id: 'noc-lh-17', pitch: 53, onset: bar * 2 + H, dur: E, vel: 50, hand: 'left' },
    { id: 'noc-lh-18', pitch: 48, onset: bar * 2 + H + E, dur: E, vel: 48, hand: 'left' },
    { id: 'noc-rh-6', pitch: 68, onset: bar * 2, dur: H, vel: 80, hand: 'right' },
    { id: 'noc-rh-7', pitch: 72, onset: bar * 2 + H, dur: Q, vel: 78, hand: 'right' },

    // Bar 4: G7
    { id: 'noc-lh-19', pitch: 43, onset: bar * 3, dur: E, vel: 70, hand: 'left' },
    { id: 'noc-lh-20', pitch: 50, onset: bar * 3 + E, dur: E, vel: 58, hand: 'left' },
    { id: 'noc-lh-21', pitch: 55, onset: bar * 3 + Q, dur: E, vel: 56, hand: 'left' },
    { id: 'noc-lh-22', pitch: 59, onset: bar * 3 + Q + E, dur: E, vel: 58, hand: 'left' },
    { id: 'noc-lh-23', pitch: 55, onset: bar * 3 + H, dur: E, vel: 52, hand: 'left' },
    { id: 'noc-lh-24', pitch: 50, onset: bar * 3 + H + E, dur: E, vel: 50, hand: 'left' },
    { id: 'noc-rh-8', pitch: 71, onset: bar * 3, dur: DH - E, vel: 84, hand: 'right' },
  ];

  const bars5to8: SimpleNote[] = [
    // Bar 5: Cm (higher expressive line)
    { id: 'noc-lh-25', pitch: 48, onset: bar * 4, dur: E, vel: 72, hand: 'left' },
    { id: 'noc-lh-26', pitch: 55, onset: bar * 4 + E, dur: E, vel: 60, hand: 'left' },
    { id: 'noc-lh-27', pitch: 60, onset: bar * 4 + Q, dur: E, vel: 58, hand: 'left' },
    { id: 'noc-lh-28', pitch: 63, onset: bar * 4 + Q + E, dur: E, vel: 56, hand: 'left' },
    { id: 'noc-lh-29', pitch: 60, onset: bar * 4 + H, dur: E, vel: 54, hand: 'left' },
    { id: 'noc-lh-30', pitch: 55, onset: bar * 4 + H + E, dur: E, vel: 52, hand: 'left' },
    { id: 'noc-rh-9', pitch: 79, onset: bar * 4, dur: H, vel: 94, hand: 'right' },
    { id: 'noc-rh-10', pitch: 77, onset: bar * 4 + H, dur: Q, vel: 86, hand: 'right' },

    // Bar 6: Eb
    { id: 'noc-lh-31', pitch: 51, onset: bar * 5, dur: E, vel: 70, hand: 'left' },
    { id: 'noc-lh-32', pitch: 58, onset: bar * 5 + E, dur: E, vel: 58, hand: 'left' },
    { id: 'noc-lh-33', pitch: 63, onset: bar * 5 + Q, dur: E, vel: 56, hand: 'left' },
    { id: 'noc-lh-34', pitch: 67, onset: bar * 5 + Q + E, dur: E, vel: 54, hand: 'left' },
    { id: 'noc-lh-35', pitch: 63, onset: bar * 5 + H, dur: E, vel: 52, hand: 'left' },
    { id: 'noc-lh-36', pitch: 58, onset: bar * 5 + H + E, dur: E, vel: 50, hand: 'left' },
    { id: 'noc-rh-11', pitch: 75, onset: bar * 5, dur: Q, vel: 90, hand: 'right' },
    { id: 'noc-rh-12', pitch: 74, onset: bar * 5 + Q, dur: Q, vel: 82, hand: 'right' },
    { id: 'noc-rh-13', pitch: 72, onset: bar * 5 + H, dur: Q, vel: 78, hand: 'right' },

    // Bar 7: Fm -> G7 cadence
    { id: 'noc-lh-37', pitch: 41, onset: bar * 6, dur: Q, vel: 68, hand: 'left' },
    { id: 'noc-lh-38', pitch: 53, onset: bar * 6 + Q, dur: Q, vel: 58, hand: 'left' },
    { id: 'noc-lh-39', pitch: 43, onset: bar * 6 + H, dur: Q, vel: 72, hand: 'left' },
    { id: 'noc-rh-14', pitch: 74, onset: bar * 6, dur: H, vel: 86, hand: 'right' },
    { id: 'noc-rh-15', pitch: 71, onset: bar * 6 + H, dur: Q, vel: 80, hand: 'right' },

    // Bar 8: Cm resolution
    { id: 'noc-lh-40', pitch: 36, onset: bar * 7, dur: DH, vel: 64, hand: 'left' },
    { id: 'noc-lh-41', pitch: 48, onset: bar * 7, dur: DH, vel: 60, hand: 'left' },
    { id: 'noc-rh-16', pitch: 63, onset: bar * 7, dur: DH, vel: 68, hand: 'right' },
    { id: 'noc-rh-17', pitch: 67, onset: bar * 7, dur: DH, vel: 70, hand: 'right' },
    { id: 'noc-rh-18', pitch: 72, onset: bar * 7, dur: DH, vel: 76, hand: 'right' },
  ];

  // Rev 2 shapes velocities and appends bars 5–8
  const bars1to4Shaped = bars1to4Base.map((n) => {
    if (n.id === 'noc-rh-3') return { ...n, vel: 96 };
    if (n.id === 'noc-rh-8') return { ...n, vel: 74 };
    return n;
  });

  // Rev 3 adds expressive CC64 sustain pedal per bar + tender grace high C on bar 8
  const pedalEvents: SimpleCc64[] = [];
  for (let i = 0; i < 8; i += 1) {
    pedalEvents.push({ id: `noc-cc-on-${i + 1}`, tick: i * bar + 60, value: 127 });
    pedalEvents.push({ id: `noc-cc-off-${i + 1}`, tick: (i + 1) * bar - 60, value: 0 });
  }
  const rev3Notes: SimpleNote[] = [
    ...bars1to4Shaped,
    ...bars5to8.map((n) => (n.id === 'noc-rh-9' ? { ...n, vel: 102 } : n)),
    { id: 'noc-rh-19', pitch: 84, onset: bar * 7 + Q, dur: H, vel: 58, hand: 'right' },
  ];

  const t1 = '2026-12-10T09:00:00.000Z';
  const t2 = '2026-12-11T14:20:00.000Z';
  const t3 = '2026-12-12T18:45:00.000Z';

  const doc1 = buildDoc({
    scoreId,
    title,
    revisionId: 'rev-nocturne-0001',
    parentRevisionId: null,
    bpm: 76,
    numerator: 3,
    denominator: 4,
    fifths: -3,
    mode: 'minor',
    durationTicks: bar * 4,
    tracks: [makePianoTrack('trk-noc-piano', 'Grand Piano', 0, bars1to4Base)],
    createdAt: t1,
    updatedAt: t1,
  });
  const doc2 = buildDoc({
    scoreId,
    title,
    revisionId: 'rev-nocturne-0002',
    parentRevisionId: 'rev-nocturne-0001',
    bpm: 76,
    numerator: 3,
    denominator: 4,
    fifths: -3,
    mode: 'minor',
    durationTicks: bar * 8,
    tracks: [makePianoTrack('trk-noc-piano', 'Grand Piano', 0, [...bars1to4Shaped, ...bars5to8])],
    createdAt: t1,
    updatedAt: t2,
  });
  const doc3 = buildDoc({
    scoreId,
    title,
    revisionId: 'rev-nocturne-0003',
    parentRevisionId: 'rev-nocturne-0002',
    bpm: 76,
    numerator: 3,
    denominator: 4,
    fifths: -3,
    mode: 'minor',
    durationTicks: bar * 8,
    tracks: [makePianoTrack('trk-noc-piano', 'Grand Piano', 0, rev3Notes, pedalEvents)],
    createdAt: t1,
    updatedAt: t3,
  });

  return {
    id: scoreId,
    title,
    subtitle: 'Lyrical 3/4 waltz-nocturne with pedal phrasing',
    description:
      'Eight bars of original C minor piano writing with dynamic velocity shaping, CC64 sustain pedal lifts, and 3 revisions ready to compare or restore.',
    difficulty: 'Starter',
    keyLabel: 'C minor',
    tempoBpm: 76,
    meterLabel: '3/4',
    isBuiltin: true,
    version: 3,
    currentRevisionId: 'rev-nocturne-0003',
    updatedAt: t3,
    revisions: [
      {
        summary: buildRevisionSummary({
          id: 'rev-nocturne-0001',
          revisionNumber: 1,
          parentRevisionId: null,
          parentRevisionNumber: null,
          authorDisplayName: 'MIS Demo Library',
          source: 'USER_EDIT',
          changeSummary: 'Initial 4-bar chord and melody sketch in C minor (3/4)',
          createdAt: t1,
          isCurrent: false,
          document: doc1,
        }),
        document: doc1,
      },
      {
        summary: buildRevisionSummary({
          id: 'rev-nocturne-0002',
          revisionNumber: 2,
          parentRevisionId: 'rev-nocturne-0001',
          parentRevisionNumber: 1,
          authorDisplayName: 'MIS Demo Library',
          source: 'USER_EDIT',
          changeSummary: 'Extended to 8 bars with resolution cadence and shaped melody velocities',
          createdAt: t2,
          isCurrent: false,
          document: doc2,
        }),
        document: doc2,
      },
      {
        summary: buildRevisionSummary({
          id: 'rev-nocturne-0003',
          revisionNumber: 3,
          parentRevisionId: 'rev-nocturne-0002',
          parentRevisionNumber: 2,
          authorDisplayName: 'MIS Demo Library',
          source: 'USER_EDIT',
          changeSummary: 'Added bar-by-bar CC64 sustain pedal lifts and final high C bell note',
          createdAt: t3,
          isCurrent: true,
          document: doc3,
        }),
        document: doc3,
      },
    ],
  };
}

// -----------------------------------------------------------------------------
// 2. Arpeggio Prelude in C Major (4/4, 104 BPM, 2 seeded revisions)
// -----------------------------------------------------------------------------
function buildPreludeScore(): DemoScoreRecord {
  const scoreId = 'prelude-arpeggio-c';
  const title = 'Arpeggio Prelude in C Major';
  const bar = PPQ * 4; // 1920 ticks
  const chords: readonly (readonly [number, number, number, number])[] = [
    [48, 55, 64, 72], // C
    [45, 52, 60, 69], // Am
    [41, 48, 57, 65], // F
    [43, 50, 59, 67], // G
  ];
  const pattern = [0, 1, 2, 3, 2, 1, 3, 2] as const;

  const flatNotes: SimpleNote[] = [];
  const dynamicNotes: SimpleNote[] = [];
  const pedal: SimpleCc64[] = [];
  const velCurve = [86, 62, 68, 92, 66, 60, 96, 74] as const;

  chords.forEach((chord, barIdx) => {
    const start = barIdx * bar;
    pattern.forEach((deg, step) => {
      const pitch = chord[deg]!;
      const onset = start + step * E;
      const id = `pre-n-${barIdx + 1}-${step + 1}`;
      flatNotes.push({ id, pitch, onset, dur: E - 20, vel: 76 });
      dynamicNotes.push({ id, pitch, onset, dur: E + 60, vel: velCurve[step]! });
    });
    dynamicNotes.push({
      id: `pre-bass-${barIdx + 1}`,
      pitch: chord[0] - 12,
      onset: start,
      dur: bar - 60,
      vel: 72,
      hand: 'left',
    });
    pedal.push({ id: `pre-cc-on-${barIdx + 1}`, tick: start + 40, value: 120 });
    pedal.push({ id: `pre-cc-off-${barIdx + 1}`, tick: start + bar - 60, value: 0 });
  });

  const t1 = '2026-12-11T10:00:00.000Z';
  const t2 = '2026-12-13T11:30:00.000Z';

  const doc1 = buildDoc({
    scoreId,
    title,
    revisionId: 'rev-prelude-0001',
    parentRevisionId: null,
    bpm: 104,
    numerator: 4,
    denominator: 4,
    fifths: 0,
    mode: 'major',
    durationTicks: bar * 4,
    tracks: [makePianoTrack('trk-pre-piano', 'Acoustic Piano', 0, flatNotes)],
    createdAt: t1,
    updatedAt: t1,
  });
  const doc2 = buildDoc({
    scoreId,
    title,
    revisionId: 'rev-prelude-0002',
    parentRevisionId: 'rev-prelude-0001',
    bpm: 104,
    numerator: 4,
    denominator: 4,
    fifths: 0,
    mode: 'major',
    durationTicks: bar * 4,
    tracks: [makePianoTrack('trk-pre-piano', 'Acoustic Piano', 0, dynamicNotes, pedal)],
    createdAt: t1,
    updatedAt: t2,
  });

  return {
    id: scoreId,
    title,
    subtitle: 'Crisp C-Am-F-G broken-chord velocity study',
    description:
      'Great for experimenting with the velocity lane, snap divisions, duplicate (Ctrl/Cmd+D), and comparing uniform vs. shaped revisions.',
    difficulty: 'Intermediate',
    keyLabel: 'C major',
    tempoBpm: 104,
    meterLabel: '4/4',
    isBuiltin: true,
    version: 2,
    currentRevisionId: 'rev-prelude-0002',
    updatedAt: t2,
    revisions: [
      {
        summary: buildRevisionSummary({
          id: 'rev-prelude-0001',
          revisionNumber: 1,
          parentRevisionId: null,
          parentRevisionNumber: null,
          authorDisplayName: 'MIS Demo Library',
          source: 'USER_EDIT',
          changeSummary: 'Base 4-bar eighth-note arpeggio pattern (uniform velocity 76)',
          createdAt: t1,
          isCurrent: false,
          document: doc1,
        }),
        document: doc1,
      },
      {
        summary: buildRevisionSummary({
          id: 'rev-prelude-0002',
          revisionNumber: 2,
          parentRevisionId: 'rev-prelude-0001',
          parentRevisionNumber: 1,
          authorDisplayName: 'MIS Demo Library',
          source: 'USER_EDIT',
          changeSummary: 'Added dynamic velocity curve, sustained bass notes, and CC64 pedal',
          createdAt: t2,
          isCurrent: true,
          document: doc2,
        }),
        document: doc2,
      },
    ],
  };
}

// -----------------------------------------------------------------------------
// 3. Two-Hand Etude in A Minor (Multi-track: 2 tracks, 2 seeded revisions)
// -----------------------------------------------------------------------------
function buildDuetScore(): DemoScoreRecord {
  const scoreId = 'two-hand-etude-am';
  const title = 'Two-Hand Etude in A Minor';
  const bar = PPQ * 4;

  const rhNotes: SimpleNote[] = [
    // Bar 1: Am
    { id: 'et-rh-1', pitch: 69, onset: 0, dur: Q, vel: 88, hand: 'right' },
    { id: 'et-rh-2', pitch: 72, onset: Q, dur: Q, vel: 84, hand: 'right' },
    { id: 'et-rh-3', pitch: 76, onset: H, dur: Q + E, vel: 94, hand: 'right' },
    { id: 'et-rh-4', pitch: 74, onset: H + Q + E, dur: E, vel: 78, hand: 'right' },
    // Bar 2: F
    { id: 'et-rh-5', pitch: 72, onset: bar, dur: H, vel: 90, hand: 'right' },
    { id: 'et-rh-6', pitch: 69, onset: bar + H, dur: H, vel: 82, hand: 'right' },
    // Bar 3: Dm -> E7
    { id: 'et-rh-7', pitch: 74, onset: bar * 2, dur: Q, vel: 86, hand: 'right' },
    { id: 'et-rh-8', pitch: 72, onset: bar * 2 + Q, dur: Q, vel: 82, hand: 'right' },
    { id: 'et-rh-9', pitch: 71, onset: bar * 2 + H, dur: H, vel: 88, hand: 'right' },
    // Bar 4: Am
    { id: 'et-rh-10', pitch: 69, onset: bar * 3, dur: bar - 60, vel: 80, hand: 'right' },
  ];

  const lhNotes: SimpleNote[] = [
    { id: 'et-lh-1', pitch: 45, onset: 0, dur: H, vel: 68, hand: 'left' },
    { id: 'et-lh-2', pitch: 52, onset: Q, dur: Q, vel: 56, hand: 'left' },
    { id: 'et-lh-3', pitch: 57, onset: H, dur: H, vel: 62, hand: 'left' },
    { id: 'et-lh-4', pitch: 41, onset: bar, dur: H, vel: 68, hand: 'left' },
    { id: 'et-lh-5', pitch: 48, onset: bar + Q, dur: Q, vel: 56, hand: 'left' },
    { id: 'et-lh-6', pitch: 53, onset: bar + H, dur: H, vel: 62, hand: 'left' },
    { id: 'et-lh-7', pitch: 50, onset: bar * 2, dur: H, vel: 66, hand: 'left' },
    { id: 'et-lh-8', pitch: 40, onset: bar * 2 + H, dur: H, vel: 72, hand: 'left' },
    { id: 'et-lh-9', pitch: 45, onset: bar * 3, dur: bar - 60, vel: 66, hand: 'left' },
  ];

  const lhPedal: SimpleCc64[] = [
    { id: 'et-cc-1', tick: 40, value: 127 },
    { id: 'et-cc-2', tick: bar - 40, value: 0 },
    { id: 'et-cc-3', tick: bar + 40, value: 127 },
    { id: 'et-cc-4', tick: bar * 2 - 40, value: 0 },
    { id: 'et-cc-5', tick: bar * 2 + 40, value: 127 },
    { id: 'et-cc-6', tick: bar * 2 + H - 40, value: 0 },
    { id: 'et-cc-7', tick: bar * 2 + H + 40, value: 127 },
    { id: 'et-cc-8', tick: bar * 3 - 40, value: 0 },
    { id: 'et-cc-9', tick: bar * 3 + 40, value: 127 },
    { id: 'et-cc-10', tick: bar * 4 - 40, value: 0 },
  ];

  const t1 = '2026-12-12T08:15:00.000Z';
  const t2 = '2026-12-14T16:00:00.000Z';

  const doc1 = buildDoc({
    scoreId,
    title,
    revisionId: 'rev-etude-0001',
    parentRevisionId: null,
    bpm: 96,
    numerator: 4,
    denominator: 4,
    fifths: 0,
    mode: 'minor',
    durationTicks: bar * 4,
    tracks: [makePianoTrack('trk-et-rh', 'Right Hand (Melody)', 0, rhNotes)],
    createdAt: t1,
    updatedAt: t1,
  });
  const doc2 = buildDoc({
    scoreId,
    title,
    revisionId: 'rev-etude-0002',
    parentRevisionId: 'rev-etude-0001',
    bpm: 96,
    numerator: 4,
    denominator: 4,
    fifths: 0,
    mode: 'minor',
    durationTicks: bar * 4,
    tracks: [
      makePianoTrack('trk-et-rh', 'Right Hand (Melody)', 0, rhNotes),
      makePianoTrack('trk-et-lh', 'Left Hand (Accompaniment)', 1, lhNotes, lhPedal),
    ],
    createdAt: t1,
    updatedAt: t2,
  });

  return {
    id: scoreId,
    title,
    subtitle: 'Separate right-hand and left-hand tracks',
    description:
      'Demonstrates the multi-track selector, cross-track visual diff, and SMF Format 1 multi-track MIDI export with preserved channels.',
    difficulty: 'Multi-track',
    keyLabel: 'A minor',
    tempoBpm: 96,
    meterLabel: '4/4',
    isBuiltin: true,
    version: 2,
    currentRevisionId: 'rev-etude-0002',
    updatedAt: t2,
    revisions: [
      {
        summary: buildRevisionSummary({
          id: 'rev-etude-0001',
          revisionNumber: 1,
          parentRevisionId: null,
          parentRevisionNumber: null,
          authorDisplayName: 'MIS Demo Library',
          source: 'USER_EDIT',
          changeSummary: 'Right-hand melody draft in A minor',
          createdAt: t1,
          isCurrent: false,
          document: doc1,
        }),
        document: doc1,
      },
      {
        summary: buildRevisionSummary({
          id: 'rev-etude-0002',
          revisionNumber: 2,
          parentRevisionId: 'rev-etude-0001',
          parentRevisionNumber: 1,
          authorDisplayName: 'MIS Demo Library',
          source: 'USER_EDIT',
          changeSummary: 'Added Left Hand accompaniment track (channel 2) and sustain pedal',
          createdAt: t2,
          isCurrent: true,
          document: doc2,
        }),
        document: doc2,
      },
    ],
  };
}

// -----------------------------------------------------------------------------
// 4. Blank Piano Canvas (4/4, 120 BPM, 0 notes)
// -----------------------------------------------------------------------------
export function createBlankDemoScoreRecord(scoreId: string, title: string, isBuiltin = false): DemoScoreRecord {
  const now = isBuiltin ? '2026-12-15T00:00:00.000Z' : new Date().toISOString();
  const revId = `rev-${scoreId.slice(0, 24)}-0001`;
  const doc = buildDoc({
    scoreId,
    title,
    revisionId: revId,
    parentRevisionId: null,
    bpm: 120,
    numerator: 4,
    denominator: 4,
    fifths: 0,
    mode: 'major',
    durationTicks: PPQ * 16,
    tracks: [makePianoTrack(`trk-${scoreId.slice(0, 24)}-1`, 'Grand Piano', 0, [])],
    createdAt: now,
    updatedAt: now,
    notes: 'Blank sandbox piano canvas.',
  });

  return {
    id: scoreId,
    title,
    subtitle: isBuiltin ? 'Empty 4-bar template (480 PPQ)' : 'Custom browser-only score',
    description: isBuiltin
      ? 'Start composing from scratch with the Draw tool (B) or open Import MIDI to load your own .mid/.midi file locally.'
      : 'Created locally in this browser session. Stored only in your browser and never uploaded.',
    difficulty: 'Blank',
    keyLabel: 'C major',
    tempoBpm: 120,
    meterLabel: '4/4',
    isBuiltin,
    version: 1,
    currentRevisionId: revId,
    updatedAt: now,
    revisions: [
      {
        summary: buildRevisionSummary({
          id: revId,
          revisionNumber: 1,
          parentRevisionId: null,
          parentRevisionNumber: null,
          authorDisplayName: isBuiltin ? 'MIS Demo Library' : 'Demo Visitor (Local)',
          source: 'USER_EDIT',
          changeSummary: isBuiltin
            ? 'Empty 4-bar piano template (480 PPQ)'
            : 'Created blank local demo score',
          createdAt: now,
          isCurrent: true,
          document: doc,
        }),
        document: doc,
      },
    ],
  };
}

export function createBuiltinDemoScores(): DemoScoreRecord[] {
  return [
    buildNocturneScore(),
    buildPreludeScore(),
    buildDuetScore(),
    createBlankDemoScoreRecord('blank-canvas', 'Blank Piano Canvas', true),
  ];
}
