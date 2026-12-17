/**
 * Phase 05.7 — Standardized 12-Piece Acoustic Piano Listening & Signal Evaluation Suite.
 *
 * Canonical Music IR v1.0.0 reference pieces covering every mandatory dimension of Section 7:
 *  1. Single notes across all 88 keys (A0..C8)
 *  2. Slow and fast scales
 *  3. Three-note triads
 *  4. Dense multi-note chords
 *  5. Flowing arpeggios
 *  6. Repeated notes (same-pitch overlap & re-articulation)
 *  7. Soft dynamics (pp / v4 layer)
 *  8. Strong dynamics (ff / v15 layer)
 *  9. Sustain pedal (MIDI CC64 phrases)
 * 10. Long natural decay
 * 11. High-register passage (C6..C8)
 * 12. Low-register passage (A0..C3)
 */

import {
  createEmptyPianoScore,
  synchronizeDerivedSeconds,
  type MusicIrControlEvent,
  type MusicIrNoteEvent,
  type MusicIrScoreDocument,
} from '@mis/music-ir';

export interface AcousticListeningPiece {
  readonly index: number;
  readonly id: string;
  readonly title: string;
  readonly focusAreas: readonly string[];
  readonly score: MusicIrScoreDocument;
}

function note(
  id: string,
  pitch: number,
  onset: number,
  dur: number,
  velocity: number,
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
    confidence: 1.0,
    source_note_id: id,
    source_segment_id: 'listening_ref',
  };
}

function buildPiece(
  id: string,
  title: string,
  notes: MusicIrNoteEvent[],
  durationTicks: number,
  controlEvents: MusicIrControlEvent[] = [],
  bpm = 120,
): MusicIrScoreDocument {
  const doc = createEmptyPianoScore({
    scoreId: `listening-${id}`,
    workspaceId: 'ws-eval',
    projectId: 'proj-eval',
    title,
    ppq: 480,
  });
  doc.tempo_map = [{ tick: 0, bpm }];
  doc.tracks[0]!.notes = notes;
  doc.tracks[0]!.control_events = controlEvents;
  doc.duration_ticks = durationTicks;
  return synchronizeDerivedSeconds(doc);
}

export function createAcousticListeningReferencePieces(): readonly AcousticListeningPiece[] {
  // 1. Single notes across all 88 keys (A0=21 .. C8=108)
  const p1Notes = Array.from({ length: 88 }, (_, i) =>
    note(`all88_${21 + i}`, 21 + i, i * 160, 140, 80),
  );

  // 2. Slow and fast C major scales (2 octaves slow quarter notes, then fast 16th-note run)
  const cMaj2Oct = [48, 50, 52, 53, 55, 57, 59, 60, 62, 64, 65, 67, 69, 71, 72];
  const p2Notes: MusicIrNoteEvent[] = [];
  cMaj2Oct.forEach((p, i) => p2Notes.push(note(`sc_slow_${i}`, p, i * 480, 420, 74)));
  const fastStart = cMaj2Oct.length * 480 + 240;
  [...cMaj2Oct, ...[...cMaj2Oct].reverse().slice(1)].forEach((p, i) =>
    p2Notes.push(note(`sc_fast_${i}`, p, fastStart + i * 120, 110, 82)),
  );

  // 3. Three-note triads (C, F, G, Am, Dm, G7-no5, C)
  const triads: Array<[number, number, number]> = [
    [48, 52, 55],
    [53, 57, 60],
    [55, 59, 62],
    [57, 60, 64],
    [60, 64, 67],
    [65, 69, 72],
    [67, 71, 74],
    [60, 64, 67],
  ];
  const p3Notes: MusicIrNoteEvent[] = [];
  triads.forEach((ch, idx) =>
    ch.forEach((p, j) => p3Notes.push(note(`tri_${idx}_${j}`, p, idx * 480, 420, 78))),
  );

  // 4. Dense multi-note chords (8-10 simultaneous voices)
  const richChords: number[][] = [
    [36, 43, 48, 52, 55, 60, 64, 67, 72, 76],
    [38, 45, 50, 53, 57, 62, 65, 69, 74, 77],
    [31, 43, 47, 50, 55, 59, 62, 65, 71, 74],
    [36, 48, 52, 55, 60, 64, 67, 72, 76, 84],
  ];
  const p4Notes: MusicIrNoteEvent[] = [];
  richChords.forEach((ch, idx) =>
    ch.forEach((p, j) => p4Notes.push(note(`dense_${idx}_${j}`, p, idx * 960 + j * 8, 840, 86))),
  );

  // 5. Flowing arpeggios across 3 octaves
  const arpSeq = [48, 52, 55, 60, 64, 67, 72, 76, 79, 76, 72, 67, 64, 60, 55, 52];
  const p5Notes: MusicIrNoteEvent[] = [];
  for (let rep = 0; rep < 2; rep += 1) {
    arpSeq.forEach((p, i) =>
      p5Notes.push(note(`arp_${rep}_${i}`, p, (rep * arpSeq.length + i) * 160, 320, 76)),
    );
  }

  // 6. Repeated notes (fast same-pitch re-articulation across v4/v10/v15)
  const p6Notes = Array.from({ length: 16 }, (_, i) =>
    note(`rep_${i}`, 69, i * 160, 150, 38 + Math.round((i / 15) * 84)),
  );

  // 7. Soft dynamics (pp — exclusively within v4 layer: velocities 18..48)
  const p7Pitches = [57, 60, 64, 67, 69, 72, 67, 64, 60, 57];
  const p7Notes = p7Pitches.map((p, i) =>
    note(`soft_${i}`, p, i * 480, 440, 20 + (i % 4) * 8),
  );

  // 8. Strong dynamics (ff — exclusively within v15 layer: velocities 100..127)
  const p8Notes: MusicIrNoteEvent[] = [];
  [
    [36, 48, 60, 64, 67, 72],
    [41, 53, 65, 69, 72, 77],
    [43, 55, 67, 71, 74, 79],
    [36, 48, 60, 64, 67, 72],
  ].forEach((ch, idx) =>
    ch.forEach((p, j) => p8Notes.push(note(`loud_${idx}_${j}`, p, idx * 480, 400, 108 + (idx % 3) * 8))),
  );

  // 9. Sustain pedal (MIDI CC64 down/up phrase transitions)
  const p9Notes: MusicIrNoteEvent[] = [
    note('ped_0', 48, 0, 240, 74),
    note('ped_1', 55, 240, 240, 72),
    note('ped_2', 60, 480, 240, 76),
    note('ped_3', 64, 720, 240, 78),
    note('ped_4', 53, 1440, 240, 74),
    note('ped_5', 60, 1680, 240, 76),
    note('ped_6', 65, 1920, 240, 78),
    note('ped_7', 69, 2160, 240, 80),
  ];
  const p9Ctrls: MusicIrControlEvent[] = [
    { event_id: 'cc_p1_on', type: 'sustain_pedal', tick: 0, value: 127, controller_number: 64 },
    { event_id: 'cc_p1_off', type: 'sustain_pedal', tick: 1380, value: 0, controller_number: 64 },
    { event_id: 'cc_p2_on', type: 'sustain_pedal', tick: 1440, value: 127, controller_number: 64 },
    { event_id: 'cc_p2_off', type: 'sustain_pedal', tick: 2880, value: 0, controller_number: 64 },
  ];

  // 10. Long natural decay (sustained C major voicing held for 4.5s)
  const p10Notes = [36, 48, 55, 64, 67].map((p, i) =>
    note(`decay_${i}`, p, i * 20, 4320, 92),
  );

  // 11. High-register passage (C6=84 .. C8=108)
  const hiPitches = [84, 86, 88, 91, 93, 96, 98, 100, 103, 105, 108, 103, 96, 88, 84];
  const p11Notes = hiPitches.map((p, i) => note(`hi_${i}`, p, i * 240, 220, 82));

  // 12. Low-register passage (A0=21 .. C3=48)
  const loPitches = [21, 24, 28, 31, 33, 36, 40, 43, 45, 48, 36, 24, 21];
  const p12Notes = loPitches.map((p, i) => note(`lo_${i}`, p, i * 360, 340, 86));

  return [
    {
      index: 1,
      id: '01_single_notes_88_keys',
      title: '1. Single Notes — Full 88-Key Span (A0..C8)',
      focusAreas: ['timbre continuity', 'pitch-shift neutrality (±1/±2 semitones)', 'register balance'],
      score: buildPiece('01_single_notes_88_keys', 'Single Notes 88 Keys', p1Notes, 88 * 160 + 480),
    },
    {
      index: 2,
      id: '02_scales_slow_and_fast',
      title: '2. Slow & Fast C-Major Scales',
      focusAreas: ['hammer attack clarity', 'note release timing', 'legato/fast articulation'],
      score: buildPiece('02_scales_slow_and_fast', 'Slow and Fast Scales', p2Notes, fastStart + 30 * 120 + 480),
    },
    {
      index: 3,
      id: '03_three_note_triads',
      title: '3. Three-Note Triads',
      focusAreas: ['harmonic blend', 'tuning consistency', 'clean triad release'],
      score: buildPiece('03_three_note_triads', 'Three-Note Triads', p3Notes, triads.length * 480 + 480),
    },
    {
      index: 4,
      id: '04_dense_multi_note_chords',
      title: '4. Dense Multi-Note Chords (10 Voices)',
      focusAreas: ['headroom / zero clipping', 'chord blending', 'polyphonic clarity'],
      score: buildPiece('04_dense_multi_note_chords', 'Dense Multi-Note Chords', p4Notes, richChords.length * 960 + 480),
    },
    {
      index: 5,
      id: '05_arpeggios',
      title: '5. Three-Octave Arpeggios',
      focusAreas: ['zone cross-register continuity', 'decay overlap', 'transcoding artifacts'],
      score: buildPiece('05_arpeggios', 'Arpeggios', p5Notes, 2 * arpSeq.length * 160 + 640),
    },
    {
      index: 6,
      id: '06_repeated_notes',
      title: '6. Repeated Same-Pitch Notes (Crescendo)',
      focusAreas: ['same-pitch re-articulation', 'velocity layer transition (v4->v10->v15)', 'no voice truncation click'],
      score: buildPiece('06_repeated_notes', 'Repeated Notes', p6Notes, 16 * 160 + 480),
    },
    {
      index: 7,
      id: '07_soft_dynamics_pp',
      title: '7. Soft Dynamics (pp / v4 Layer)',
      focusAreas: ['warm soft timbre', 'low noise floor after Opus/AAC encoding', 'delicate attack'],
      score: buildPiece('07_soft_dynamics_pp', 'Soft Dynamics (pp)', p7Notes, p7Pitches.length * 480 + 480),
    },
    {
      index: 8,
      id: '08_strong_dynamics_ff',
      title: '8. Strong Dynamics (ff / v15 Layer)',
      focusAreas: ['bright hammer strike', 'zero clipping/distortion', 'authentic ff brilliance'],
      score: buildPiece('08_strong_dynamics_ff', 'Strong Dynamics (ff)', p8Notes, 4 * 480 + 640),
    },
    {
      index: 9,
      id: '09_sustain_pedal_cc64',
      title: '9. Sustain Pedal (MIDI CC64 Phrases)',
      focusAreas: ['damper hold across noteOff', 'clean pedal-up cutoff', 'harmonic sustain clarity'],
      score: buildPiece('09_sustain_pedal_cc64', 'Sustain Pedal CC64', p9Notes, 3360, p9Ctrls),
    },
    {
      index: 10,
      id: '10_long_decay',
      title: '10. Long Natural Decay (4.5s Sustained Voicing)',
      focusAreas: ['smooth exponential string decay', 'no premature cutoff or loop click', 'tail noise floor'],
      score: buildPiece('10_long_decay', 'Long Natural Decay', p10Notes, 4800),
    },
    {
      index: 11,
      id: '11_high_register_passage',
      title: '11. High-Register Passage (C6..C8)',
      focusAreas: ['treble shimmer', 'high-frequency codec preservation', 'undamped top octave behavior'],
      score: buildPiece('11_high_register_passage', 'High-Register Passage', p11Notes, hiPitches.length * 240 + 480),
    },
    {
      index: 12,
      id: '12_low_register_passage',
      title: '12. Low-Register Passage (A0..C3)',
      focusAreas: ['deep bass fundamental', 'low-end clarity without muddiness', 'decay tail stability'],
      score: buildPiece('12_low_register_passage', 'Low-Register Passage', p12Notes, loPitches.length * 360 + 720),
    },
  ];
}
