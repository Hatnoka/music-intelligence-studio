/**
 * 100% MIS-authored synthetic Standard MIDI File (SMF 0/1) test generator & 10 golden fixtures.
 * Zero third-party or externally licensed MIDI assets are included.
 */

import { writeVlqToArray } from '../src/vlq.js';
import type { MidiImportContext } from '../src/types.js';

export const TEST_CONTEXT: MidiImportContext = {
  scoreId: '11111111-1111-4111-8111-111111111111',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  projectId: '33333333-3333-4333-8333-333333333333',
  parentRevisionId: '44444444-4444-4444-8444-444444444444',
  nowIso: '2026-12-16T00:00:00.000Z',
};

export function u16be(v: number): number[] {
  return [(v >>> 8) & 0xff, v & 0xff];
}

export function u32be(v: number): number[] {
  return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}

export function ascii(s: string): number[] {
  return [...s].map((c) => c.charCodeAt(0) & 0xff);
}

export function vlq(v: number): number[] {
  const out: number[] = [];
  writeVlqToArray(v, out);
  return out;
}

export function buildChunk(id: string, body: readonly number[]): number[] {
  return [...ascii(id), ...u32be(body.length), ...body];
}

export function buildHeader(format: number, trackCount: number, division: number): number[] {
  return buildChunk('MThd', [...u16be(format), ...u16be(trackCount), ...u16be(division)]);
}

export function buildSmf(
  format: number,
  division: number,
  trackBodies: readonly (readonly number[])[],
): Uint8Array {
  const out = [...buildHeader(format, trackBodies.length, division)];
  for (const body of trackBodies) {
    out.push(...buildChunk('MTrk', body));
  }
  return Uint8Array.from(out);
}

export function metaEvent(delta: number, type: number, data: readonly number[]): number[] {
  return [...vlq(delta), 0xff, type, ...vlq(data.length), ...data];
}

export function trackName(delta: number, name: string): number[] {
  return metaEvent(delta, 0x03, [...new TextEncoder().encode(name)]);
}

export function tempo(delta: number, bpm: number): number[] {
  const mpqn = Math.round(60_000_000 / bpm);
  return metaEvent(delta, 0x51, [(mpqn >>> 16) & 0xff, (mpqn >>> 8) & 0xff, mpqn & 0xff]);
}

export function timeSig(delta: number, nn: number, ddPow: number, cc = 24, bb = 8): number[] {
  return metaEvent(delta, 0x58, [nn, ddPow, cc, bb]);
}

export function keySig(delta: number, fifths: number, minor = false): number[] {
  const sf = fifths < 0 ? 256 + fifths : fifths;
  return metaEvent(delta, 0x59, [sf, minor ? 1 : 0]);
}

export function eot(delta = 0): number[] {
  return metaEvent(delta, 0x2f, []);
}

export function noteOn(delta: number, ch: number, pitch: number, vel: number): number[] {
  return [...vlq(delta), 0x90 | ch, pitch, vel];
}

export function noteOff(delta: number, ch: number, pitch: number, relVel = 0): number[] {
  return [...vlq(delta), 0x80 | ch, pitch, relVel];
}

export function noteOffVel0(delta: number, ch: number, pitch: number): number[] {
  return [...vlq(delta), 0x90 | ch, pitch, 0];
}

export function cc(delta: number, ch: number, controller: number, value: number): number[] {
  return [...vlq(delta), 0xb0 | ch, controller, value];
}

export function progChange(delta: number, ch: number, program: number): number[] {
  return [...vlq(delta), 0xc0 | ch, program];
}

export function pitchBend(delta: number, ch: number, signedVal: number): number[] {
  const raw = signedVal + 8192;
  return [...vlq(delta), 0xe0 | ch, raw & 0x7f, (raw >>> 7) & 0x7f];
}

export interface GoldenFixture {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly description: string;
}

export function createGoldenFixtures(): readonly GoldenFixture[] {
  // 1. Simple piano melody (Format 0, 480 PPQ)
  const f1 = buildSmf(0, 480, [
    [
      ...trackName(0, 'Simple Melody'),
      ...tempo(0, 120),
      ...timeSig(0, 4, 2),
      ...progChange(0, 0, 0),
      ...noteOn(0, 0, 60, 72),
      ...noteOffVel0(480, 0, 60),
      ...noteOn(0, 0, 62, 80),
      ...noteOffVel0(480, 0, 62),
      ...noteOn(0, 0, 64, 88),
      ...noteOffVel0(480, 0, 64),
      ...noteOn(0, 0, 65, 84),
      ...noteOffVel0(240, 0, 65),
      ...noteOn(0, 0, 67, 96),
      ...noteOffVel0(720, 0, 67),
      ...eot(0),
    ],
  ]);

  // 2. Chords (Format 1, polyphonic Cmaj7 -> G7 -> C)
  const f2 = buildSmf(1, 480, [
    [...trackName(0, 'Chord Progression'), ...tempo(0, 100), ...timeSig(0, 4, 2), ...eot(0)],
    [
      ...trackName(0, 'Grand Piano'),
      ...progChange(0, 0, 0),
      ...noteOn(0, 0, 48, 70),
      ...noteOn(0, 0, 60, 75),
      ...noteOn(0, 0, 64, 80),
      ...noteOn(0, 0, 67, 78),
      ...noteOn(0, 0, 71, 82),
      ...noteOffVel0(960, 0, 48),
      ...noteOffVel0(0, 0, 60),
      ...noteOffVel0(0, 0, 64),
      ...noteOffVel0(0, 0, 67),
      ...noteOffVel0(0, 0, 71),
      ...noteOn(0, 0, 43, 74),
      ...noteOn(0, 0, 59, 76),
      ...noteOn(0, 0, 62, 79),
      ...noteOn(0, 0, 65, 81),
      ...noteOffVel0(960, 0, 43),
      ...noteOffVel0(0, 0, 59),
      ...noteOffVel0(0, 0, 62),
      ...noteOffVel0(0, 0, 65),
      ...eot(0),
    ],
  ]);

  // 3. Overlapping same-pitch notes (FIFO: C4 #1 [0..720] vel 90, C4 #2 [240..960] vel 60, plus retrigger [960..1200] vel 100)
  const f3 = buildSmf(1, 480, [
    [...trackName(0, 'Overlap Study'), ...tempo(0, 120), ...timeSig(0, 4, 2), ...eot(0)],
    [
      ...trackName(0, 'Piano'),
      ...progChange(0, 0, 0),
      ...noteOn(0, 0, 60, 90),
      ...noteOn(240, 0, 60, 60),
      ...noteOffVel0(480, 0, 60), // closes C4 #1 at tick 720
      ...noteOffVel0(240, 0, 60), // closes C4 #2 at tick 960
      ...noteOn(0, 0, 60, 100), // retrigger C4 #3 at tick 960
      ...noteOffVel0(240, 0, 60), // closes C4 #3 at tick 1200
      ...eot(0),
    ],
  ]);

  // 4. Sustain pedal CC64 (including half-pedal & same-tick re-pedaling OFF before ON)
  const f4 = buildSmf(1, 480, [
    [...trackName(0, 'Pedal Etude'), ...tempo(0, 96), ...timeSig(0, 4, 2), ...eot(0)],
    [
      ...trackName(0, 'Piano'),
      ...progChange(0, 0, 0),
      ...cc(0, 0, 64, 127),
      ...noteOn(0, 0, 60, 82),
      ...noteOffVel0(240, 0, 60),
      ...cc(240, 0, 64, 0), // tick 480 OFF
      ...cc(0, 0, 64, 127), // tick 480 ON
      ...noteOn(0, 0, 64, 86),
      ...cc(240, 0, 64, 64), // tick 720 half-pedal
      ...noteOffVel0(240, 0, 64),
      ...cc(0, 0, 64, 0), // tick 960 OFF
      ...eot(0),
    ],
  ]);

  // 5. Multiple tracks (Piano ch0, Electric Piano ch1, Other/Strings ch2)
  const f5 = buildSmf(1, 480, [
    [...trackName(0, 'Trio Sketch'), ...tempo(0, 120), ...timeSig(0, 4, 2), ...keySig(0, 1, false), ...eot(0)],
    [
      ...trackName(0, 'Acoustic Piano'),
      ...progChange(0, 0, 0),
      ...noteOn(0, 0, 67, 88),
      ...noteOffVel0(480, 0, 67),
      ...noteOn(0, 0, 71, 92),
      ...noteOffVel0(480, 0, 71),
      ...eot(0),
    ],
    [
      ...trackName(0, 'Electric Piano'),
      ...progChange(0, 1, 4),
      ...noteOn(0, 1, 55, 72),
      ...noteOffVel0(960, 1, 55),
      ...eot(0),
    ],
    [
      ...trackName(0, 'Strings Pad'),
      ...progChange(0, 2, 48),
      ...noteOn(0, 2, 43, 60),
      ...noteOffVel0(960, 2, 43),
      ...eot(0),
    ],
  ]);

  // 6. Multiple tempos (120 -> 90 -> 150 -> 100)
  const f6 = buildSmf(1, 480, [
    [
      ...trackName(0, 'Tempo Changes'),
      ...tempo(0, 120),
      ...timeSig(0, 4, 2),
      ...tempo(480, 90),
      ...tempo(480, 150),
      ...tempo(960, 100),
      ...eot(0),
    ],
    [
      ...trackName(0, 'Piano'),
      ...progChange(0, 0, 0),
      ...noteOn(0, 0, 60, 80),
      ...noteOffVel0(480, 0, 60),
      ...noteOn(0, 0, 64, 80),
      ...noteOffVel0(480, 0, 64),
      ...noteOn(0, 0, 67, 80),
      ...noteOffVel0(960, 0, 67),
      ...noteOn(0, 0, 72, 80),
      ...noteOffVel0(480, 0, 72),
      ...eot(0),
    ],
  ]);

  // 7. Time signature changes (4/4 -> 3/4 -> 6/8 -> 7/8 -> 4/4)
  const f7 = buildSmf(1, 480, [
    [
      ...trackName(0, 'Mixed Meter'),
      ...tempo(0, 120),
      ...timeSig(0, 4, 2),
      ...timeSig(1920, 3, 2),
      ...timeSig(1440, 6, 3),
      ...timeSig(1440, 7, 3),
      ...timeSig(1680, 4, 2),
      ...eot(0),
    ],
    [
      ...trackName(0, 'Piano'),
      ...progChange(0, 0, 0),
      ...noteOn(0, 0, 60, 85),
      ...noteOffVel0(1920, 0, 60),
      ...noteOn(0, 0, 62, 85),
      ...noteOffVel0(1440, 0, 62),
      ...eot(0),
    ],
  ]);

  // 8. High note density (2,000 notes with running status & CC64)
  const denseBody: number[] = [...trackName(0, 'Dense Virtuoso'), ...progChange(0, 0, 0), ...cc(0, 0, 64, 127)];
  denseBody.push(0x00, 0x90); // initial Note On status byte (running status thereafter)
  for (let i = 0; i < 2000; i += 1) {
    const pitch = 36 + (i % 48);
    const vel = 40 + (i % 80);
    if (i > 0) denseBody.push(...vlq(0));
    denseBody.push(pitch, vel);
    denseBody.push(...vlq(30), pitch, 0); // running status Note Off via vel=0
  }
  denseBody.push(...cc(0, 0, 64, 0), ...eot(0));
  const f8 = buildSmf(1, 480, [
    [...trackName(0, 'High Density'), ...tempo(0, 120), ...timeSig(0, 4, 2), ...eot(0)],
    denseBody,
  ]);

  // 9. Empty track
  const f9 = buildSmf(1, 480, [
    [...trackName(0, 'Empty Piece'), ...tempo(0, 120), ...timeSig(0, 4, 2), ...eot(0)],
    [...trackName(0, 'Empty Piano'), ...eot(0)],
  ]);

  // 10. Edge-case event ordering + unsupported events
  const f10 = buildSmf(1, 480, [
    [
      ...trackName(0, 'Edge Ordering'),
      ...metaEvent(0, 0x02, ascii('MIS 2026')),
      ...tempo(0, 120),
      ...timeSig(0, 4, 2, 36, 8), // non-default metronome click
      ...keySig(0, -3, true), // C minor
      ...metaEvent(0, 0x06, ascii('Intro')), // unsupported marker
      ...eot(0),
    ],
    [
      ...trackName(0, 'Piano'),
      ...progChange(0, 0, 1),
      ...cc(0, 0, 7, 110),
      ...cc(0, 0, 11, 100),
      ...cc(0, 0, 1, 24), // mod wheel -> midi_cc
      ...pitchBend(0, 0, 1024),
      ...cc(0, 0, 64, 127),
      ...noteOn(0, 0, 60, 95),
      // Unsupported SysEx + Poly Aftertouch + Channel Pressure + Lyric
      0x00, 0xf0, 0x03, 0x7e, 0x7f, 0xf7,
      0x00, 0xa0, 60, 50,
      0x00, 0xd0, 45,
      ...metaEvent(0, 0x05, ascii('la')),
      // Same-tick (480) CC64 ON before OFF in raw file -> importer/exporter normalize OFF before ON
      ...cc(480, 0, 64, 120),
      ...cc(0, 0, 64, 0),
      // Explicit release velocity 73 on Note Off + same-tick Note On retrigger
      ...noteOff(0, 0, 60, 73),
      ...noteOn(0, 0, 60, 88),
      ...noteOffVel0(480, 0, 60),
      ...cc(0, 0, 64, 0),
      ...eot(0),
    ],
  ]);

  return [
    { name: 'simple_piano_melody', bytes: f1, description: 'Format 0 5-note C major melody' },
    { name: 'chords', bytes: f2, description: 'Format 1 polyphonic chords (Cmaj7 -> G7)' },
    { name: 'overlapping_same_pitch', bytes: f3, description: 'Overlapping same-pitch C4 FIFO + retrigger' },
    { name: 'sustain_pedal', bytes: f4, description: 'CC64 sustain pedal + half-pedal + same-tick re-pedaling' },
    { name: 'multiple_tracks', bytes: f5, description: 'Format 1 multi-track (Piano, EP, Strings)' },
    { name: 'multiple_tempos', bytes: f6, description: 'Format 1 multi-tempo map (120/90/150/100)' },
    { name: 'time_signature_changes', bytes: f7, description: 'Format 1 mixed meter (4/4, 3/4, 6/8, 7/8, 4/4)' },
    { name: 'high_note_density', bytes: f8, description: '2,000 dense notes using running status + CC64' },
    { name: 'empty_track', bytes: f9, description: 'Format 1 conductor + single empty track' },
    { name: 'edge_case_event_ordering', bytes: f10, description: 'Same-tick ordering, release vel, pitch bend, CCs, unsupported events' },
  ];
}
