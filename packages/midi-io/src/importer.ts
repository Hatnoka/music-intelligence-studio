/**
 * Standard MIDI File (SMF 0/1) -> Canonical Music IR v1.0.0 Import Pipeline.
 *
 * Design invariants:
 * - Strictly non-mutating on input bytes and never persists revisions.
 * - Uses exact BigInt rational PPQ scaling (zero floating-point accumulation drift).
 * - Pairs overlapping same-pitch notes with per-(track, channel, pitch) FIFO queues.
 * - Never fabricates velocity, sustain pedal, left/right hand, or guessed instruments.
 * - Produces a complete 5-category `MidiFidelityReport` and validates the final
 *   document against `@mis/music-ir`'s 3-layer validator (respecting ADR-013's 10 MiB cap).
 */

import {
  DEFAULT_MUSIC_IR_PPQ,
  DEFAULT_TEMPO_BPM,
  DEFAULT_TIME_SIGNATURE_DENOMINATOR,
  DEFAULT_TIME_SIGNATURE_NUMERATOR,
  MUSIC_IR_SCHEMA_VERSION,
  validateMusicIr,
  type MusicIrControlEvent,
  type MusicIrInstrumentType,
  type MusicIrKeyMode,
  type MusicIrKeySignatureEvent,
  type MusicIrNoteEvent,
  type MusicIrScoreDocument,
  type MusicIrTempoEvent,
  type MusicIrTimeSignatureEvent,
  type MusicIrTrack,
} from '@mis/music-ir';
import { FidelityTracker, describeMetaEventType } from './fidelity.js';
import { resolveMidiLimits, sanitizeMidiString, validateMidiFileMetadata } from './limits.js';
import { parseMidi } from './parser.js';
import {
  FastTempoLookup,
  assertValidPpq,
  mpqnToMusicIrBpm,
  scaleNoteSpanExact,
  scaleTickExact,
} from './timing.js';
import {
  MidiIoError,
  type MidiImportContext,
  type MidiImportOptions,
  type MidiImportResult,
  type MidiImportTrackSummary,
  type SmfTrack,
} from './types.js';

interface OpenNote {
  readonly onsetRawTick: number;
  readonly velocity: number;
  readonly seq: number;
}

interface PendingNote {
  readonly pitchMidi: number;
  readonly onsetTicks: number;
  readonly durationTicks: number;
  readonly velocity: number;
  readonly releaseVelocity: number | null;
  readonly seq: number;
}

interface PendingControl {
  readonly type: MusicIrControlEvent['type'];
  readonly tick: number;
  readonly value: number;
  readonly controllerNumber: number | null;
  readonly seq: number;
}

interface ChannelBucket {
  readonly channel: number;
  readonly notes: PendingNote[];
  readonly controls: PendingControl[];
  hasProgramChange: boolean;
  program: number;
  programTick: number;
}

const textEncoder = new TextEncoder();

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function resolveInstrumentType(
  channel: number,
  hasProgramChange: boolean,
  program: number,
  defaultInstrumentType: MusicIrInstrumentType,
  fidelity: FidelityTracker,
): MusicIrInstrumentType {
  if (channel === 9) {
    fidelity.record(
      'converted',
      'midi_channel_10_percussion',
      1,
      'MIDI channel 10 (GM percussion) mapped to instrument_type="drums"; MIS currently plays back using the piano renderer only.',
      'warning',
    );
    return 'drums';
  }
  if (!hasProgramChange) {
    fidelity.record(
      'defaulted',
      'missing_program_change',
      1,
      `Track had no Program Change (0xC0); defaulted instrument_program=0 and instrument_type="${defaultInstrumentType}" without guessing instrument.`,
      'info',
    );
    return defaultInstrumentType;
  }
  if (program >= 0 && program <= 3) return 'piano';
  if (program === 4 || program === 5) return 'electric_piano';
  if (program === 6 || program === 7) return 'piano';
  fidelity.record(
    'converted',
    'non_piano_gm_program',
    1,
    `GM program ${program} preserved in instrument_program with instrument_type="other" (no extra instrument synthesizer added in Phase 06.3).`,
    'warning',
  );
  return 'other';
}

function isPureConductorTrack(track: SmfTrack): boolean {
  for (const ev of track.events) {
    if (
      ev.kind === 'note_on' ||
      ev.kind === 'note_off' ||
      ev.kind === 'control_change' ||
      ev.kind === 'program_change' ||
      ev.kind === 'pitch_bend'
    ) {
      return false;
    }
  }
  return true;
}

function controlSortRank(c: PendingControl): number {
  if (c.type === 'sustain_pedal') {
    // Re-pedaling at identical tick: damper OFF (< 64) before ON (>= 64).
    return c.value < 64 ? 0 : 1;
  }
  if (c.type === 'volume') return 2;
  if (c.type === 'expression') return 3;
  if (c.type === 'midi_cc') return 4;
  return 5; // pitch_bend
}

function formatKeySignature(fifths: number, mode: MusicIrKeyMode): string {
  const majorNames = ['Cb', 'Gb', 'Db', 'Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#'];
  const minorNames = ['Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#', 'G#', 'D#', 'A#'];
  const idx = fifths + 7;
  const tonic = mode === 'minor' ? (minorNames[idx] ?? 'A') : (majorNames[idx] ?? 'C');
  return `${tonic} ${mode}`;
}

export function importMidiToMusicIr(
  bytes: Uint8Array,
  context: MidiImportContext,
  options?: MidiImportOptions,
): MidiImportResult {
  const limits = resolveMidiLimits(options?.limits);
  const targetPpq = options?.targetPpq ?? DEFAULT_MUSIC_IR_PPQ;
  assertValidPpq(targetPpq, 'Target Music IR PPQ');

  const unclosedNotePolicy = options?.unclosedNotePolicy ?? 'close_at_end_of_track';
  const zeroDurationPolicy = options?.zeroDurationPolicy ?? 'clamp_to_one_tick';
  const defaultInstrumentType = options?.defaultInstrumentType ?? 'other';
  const validateDocument = options?.validateDocument ?? true;

  const metaCheck = validateMidiFileMetadata(
    { name: context.fileName, size: bytes instanceof Uint8Array ? bytes.byteLength : undefined, type: context.mimeType },
    limits,
  );
  if (!metaCheck.valid && metaCheck.errorCode) {
    throw new MidiIoError(metaCheck.errorCode, metaCheck.errorMessage ?? 'Invalid MIDI file metadata.');
  }

  const fidelity = new FidelityTracker('import');
  for (const w of metaCheck.warnings) {
    fidelity.addWarning(w);
  }

  const tParseStart = nowMs();
  const parsed = parseMidi(bytes, limits);
  const parseMs = nowMs() - tParseStart;

  const tConvStart = nowMs();
  const sourcePpq = parsed.header.ticksPerQuarterNote;

  if (sourcePpq !== targetPpq) {
    const exactMultiple =
      (BigInt(targetPpq) % BigInt(sourcePpq)) === 0n;
    fidelity.record(
      'converted',
      'ppq_rescaling',
      1,
      exactMultiple
        ? `Rescaled ticks from ${sourcePpq} PPQ to ${targetPpq} PPQ using exact integer arithmetic (zero rounding error).`
        : `Rescaled ticks from ${sourcePpq} PPQ to ${targetPpq} PPQ using BigInt half-up rational rounding (max error ±0.5 target ticks).`,
      exactMultiple ? 'info' : 'warning',
    );
  }

  if (parsed.extraHeaderBytes > 0) {
    fidelity.record(
      'unsupported',
      'extra_header_bytes',
      parsed.extraHeaderBytes,
      'MThd header contained extra bytes beyond the standard 6-byte SMF header; skipped safely.',
      'warning',
    );
  }
  if (parsed.unknownChunkCount > 0) {
    fidelity.record(
      'unsupported',
      'unknown_chunks',
      parsed.unknownChunkCount,
      `Skipped unknown non-MTrk chunk(s): ${parsed.unknownChunkIds.join(', ')}.`,
      'warning',
    );
  }
  if (parsed.trailingBytes > 0) {
    fidelity.record(
      'dropped',
      'trailing_bytes_after_tracks',
      parsed.trailingBytes,
      'Ignored extra trailing bytes after the declared number of MTrk chunks.',
      'warning',
    );
  }

  // 1. Collect global tempo, time signature, key signature, and copyright meta events
  interface RawTempo {
    readonly scaledTick: number;
    readonly rawTick: number;
    readonly trackIndex: number;
    readonly seq: number;
    readonly bpm: number;
  }
  interface RawTimeSig {
    readonly scaledTick: number;
    readonly rawTick: number;
    readonly trackIndex: number;
    readonly seq: number;
    readonly numerator: number;
    readonly denominator: number;
  }
  interface RawKeySig {
    readonly scaledTick: number;
    readonly rawTick: number;
    readonly trackIndex: number;
    readonly seq: number;
    readonly fifths: number;
    readonly mode: MusicIrKeyMode;
  }

  const rawTempos: RawTempo[] = [];
  const rawTimeSigs: RawTimeSig[] = [];
  const rawKeySigs: RawKeySig[] = [];
  let copyrightText: string | null = null;
  let globalSeq = 0;

  for (const track of parsed.tracks) {
    if (!track.hasExplicitEndOfTrack) {
      fidelity.record(
        'converted',
        'missing_end_of_track',
        1,
        'Track lacked an explicit End of Track (0xFF 0x2F 0x00) meta event; closed at chunk boundary.',
        'warning',
      );
    }
    for (const ev of track.events) {
      globalSeq += 1;
      if (ev.kind === 'meta_tempo') {
        const scaledTick = scaleTickExact(ev.tick, sourcePpq, targetPpq, limits.maxTick);
        const { bpm, rawBpm, clamped } = mpqnToMusicIrBpm(ev.microsecondsPerQuarter);
        if (parsed.header.format === 1 && track.index > 0) {
          fidelity.record(
            'converted',
            'tempo_in_non_conductor_track',
            1,
            'Merged Set Tempo (0x51) event from a non-zero track into the global Music IR tempo_map.',
            'info',
          );
        }
        if (clamped) {
          fidelity.record(
            'converted',
            'tempo_bpm_clamped',
            1,
            `Tempo ${rawBpm} BPM was outside Music IR v1.0.0 range (10..999 BPM) and was clamped to ${bpm} BPM.`,
            'warning',
          );
        } else {
          fidelity.record('preserved', 'tempo_event', 1, 'Preserved Set Tempo (0x51) event.');
        }
        rawTempos.push({ scaledTick, rawTick: ev.tick, trackIndex: track.index, seq: globalSeq, bpm });
      } else if (ev.kind === 'meta_time_signature') {
        if (ev.numerator > 64 || ev.denominatorPower > 6) {
          fidelity.record(
            'dropped',
            'unsupported_time_signature',
            1,
            `Time signature ${ev.numerator}/${ev.denominator} is outside Music IR v1.0.0 limits (numerator 1..64, denominator 1..64).`,
            'warning',
          );
          continue;
        }
        if (ev.clocksPerMetronomeClick !== 24 || ev.thirtySecondNotesPerQuarter !== 8) {
          fidelity.record(
            'dropped',
            'time_signature_metronome_metadata',
            1,
            'Music IR v1.0.0 does not store MIDI clocks-per-metronome-click or 32nd-notes-per-quarter bytes from meta 0x58.',
            'info',
          );
        }
        const scaledTick = scaleTickExact(ev.tick, sourcePpq, targetPpq, limits.maxTick);
        fidelity.record('preserved', 'time_signature_event', 1, 'Preserved Time Signature (0x58) event.');
        rawTimeSigs.push({
          scaledTick,
          rawTick: ev.tick,
          trackIndex: track.index,
          seq: globalSeq,
          numerator: ev.numerator,
          denominator: ev.denominator,
        });
      } else if (ev.kind === 'meta_key_signature') {
        const scaledTick = scaleTickExact(ev.tick, sourcePpq, targetPpq, limits.maxTick);
        fidelity.record('preserved', 'key_signature_event', 1, 'Preserved Key Signature (0x59) event.');
        rawKeySigs.push({
          scaledTick,
          rawTick: ev.tick,
          trackIndex: track.index,
          seq: globalSeq,
          fifths: ev.fifths,
          mode: ev.mode,
        });
      } else if (ev.kind === 'meta_copyright' && ev.text) {
        if (copyrightText === null) {
          copyrightText = ev.text;
          fidelity.record('preserved', 'meta_copyright', 1, 'Preserved Copyright (0x02) text.');
        } else {
          fidelity.record(
            'dropped',
            'duplicate_meta_copyright',
            1,
            'Multiple Copyright (0x02) events found; kept first.',
            'info',
          );
        }
      }
    }
  }

  const byOrder = (
    a: { scaledTick: number; rawTick: number; trackIndex: number; seq: number },
    b: { scaledTick: number; rawTick: number; trackIndex: number; seq: number },
  ): number =>
    a.scaledTick - b.scaledTick ||
    a.rawTick - b.rawTick ||
    a.trackIndex - b.trackIndex ||
    a.seq - b.seq;

  rawTempos.sort(byOrder);
  const tempoMap: MusicIrTempoEvent[] = [];
  for (const t of rawTempos) {
    const prev = tempoMap[tempoMap.length - 1];
    if (prev && prev.tick === t.scaledTick) {
      tempoMap[tempoMap.length - 1] = { tick: t.scaledTick, bpm: t.bpm, source: 'midi_import' };
      fidelity.record(
        'dropped',
        'duplicate_same_tick_tempo',
        1,
        'Multiple tempo events mapped to the same tick; kept the latest event.',
        'warning',
      );
    } else {
      tempoMap.push({ tick: t.scaledTick, bpm: t.bpm, source: 'midi_import' });
    }
  }
  if (tempoMap.length === 0 || (tempoMap[0]?.tick ?? -1) !== 0) {
    tempoMap.unshift({ tick: 0, bpm: DEFAULT_TEMPO_BPM, source: 'default' });
    fidelity.record(
      'defaulted',
      'default_tempo_120_bpm',
      1,
      'No Set Tempo (0x51) at tick 0; inserted SMF 1.0 default 120 BPM.',
      'info',
    );
  }

  rawTimeSigs.sort(byOrder);
  const timeSignatureMap: MusicIrTimeSignatureEvent[] = [];
  for (const ts of rawTimeSigs) {
    const prev = timeSignatureMap[timeSignatureMap.length - 1];
    if (prev && prev.tick === ts.scaledTick) {
      timeSignatureMap[timeSignatureMap.length - 1] = {
        tick: ts.scaledTick,
        numerator: ts.numerator,
        denominator: ts.denominator,
      };
      fidelity.record(
        'dropped',
        'duplicate_same_tick_time_signature',
        1,
        'Multiple time signature events mapped to the same tick; kept the latest event.',
        'warning',
      );
    } else {
      timeSignatureMap.push({
        tick: ts.scaledTick,
        numerator: ts.numerator,
        denominator: ts.denominator,
      });
    }
  }
  if (timeSignatureMap.length === 0 || (timeSignatureMap[0]?.tick ?? -1) !== 0) {
    timeSignatureMap.unshift({
      tick: 0,
      numerator: DEFAULT_TIME_SIGNATURE_NUMERATOR,
      denominator: DEFAULT_TIME_SIGNATURE_DENOMINATOR,
    });
    fidelity.record(
      'defaulted',
      'default_time_signature_4_4',
      1,
      'No Time Signature (0x58) at tick 0; inserted default 4/4.',
      'info',
    );
  }

  rawKeySigs.sort(byOrder);
  const keySignatureMap: MusicIrKeySignatureEvent[] = [];
  for (const ks of rawKeySigs) {
    const prev = keySignatureMap[keySignatureMap.length - 1];
    if (prev && prev.tick === ks.scaledTick) {
      keySignatureMap[keySignatureMap.length - 1] = {
        tick: ks.scaledTick,
        fifths: ks.fifths,
        mode: ks.mode,
      };
      fidelity.record(
        'dropped',
        'duplicate_same_tick_key_signature',
        1,
        'Multiple key signature events mapped to the same tick; kept the latest event.',
        'warning',
      );
    } else {
      keySignatureMap.push({ tick: ks.scaledTick, fifths: ks.fifths, mode: ks.mode });
    }
  }

  // 2. Determine whether Track 0 in Format 1 is a pure conductor/meta-only track
  let conductorTitle: string | null = null;
  const firstTrack = parsed.tracks[0];
  const skipTrack0AsConductor =
    parsed.header.format === 1 &&
    parsed.tracks.length > 1 &&
    firstTrack !== undefined &&
    isPureConductorTrack(firstTrack);

  if (skipTrack0AsConductor && firstTrack) {
    for (const ev of firstTrack.events) {
      if (ev.kind === 'meta_track_name' && ev.text && conductorTitle === null) {
        conductorTitle = ev.text;
        fidelity.record('preserved', 'conductor_track_title', 1, 'Used Track 0 conductor name as fallback score title.');
      } else if (ev.kind === 'sysex') {
        fidelity.record('unsupported', 'sysex', 1, 'System Exclusive (SysEx) events have no representation in Music IR v1.0.0.');
      } else if (ev.kind === 'meta_unsupported') {
        fidelity.record(
          'unsupported',
          describeMetaEventType(ev.metaType),
          1,
          `Meta event 0x${ev.metaType.toString(16).toUpperCase().padStart(2, '0')} has no representation in Music IR v1.0.0.`,
        );
      } else if (ev.kind === 'poly_aftertouch') {
        fidelity.record('unsupported', 'poly_aftertouch', 1, 'Polyphonic key pressure (0xAn) is not represented in Music IR v1.0.0.');
      } else if (ev.kind === 'channel_pressure') {
        fidelity.record('unsupported', 'channel_pressure', 1, 'Channel pressure / aftertouch (0xDn) is not represented in Music IR v1.0.0.');
      }
    }
  }

  // 3. Pair notes & bucket channel events per SMF track (splitting multi-channel tracks honestly)
  const tracks: MusicIrTrack[] = [];
  const trackSummaries: MidiImportTrackSummary[] = [];
  const tempoLookup = new FastTempoLookup(targetPpq, tempoMap);

  let totalNotes = 0;
  let totalControlEvents = 0;
  let totalSustainPedalEvents = 0;
  let maxDocumentTick = 0;
  let preservedNoteCount = 0;
  let preservedReleaseVelCount = 0;
  let quantizedNoteCount = 0;

  const startTrackIdx = skipTrack0AsConductor ? 1 : 0;

  for (let sIdx = startTrackIdx; sIdx < parsed.tracks.length; sIdx += 1) {
    const smfTrack = parsed.tracks[sIdx]!;
    const buckets = new Map<number, ChannelBucket>();
    const openQueues = new Map<number, OpenNote[]>();
    let trackName: string | null = null;
    let localSeq = 0;

    const getBucket = (channel: number): ChannelBucket => {
      let bucket = buckets.get(channel);
      if (!bucket) {
        bucket = {
          channel,
          notes: [],
          controls: [],
          hasProgramChange: false,
          program: 0,
          programTick: -1,
        };
        buckets.set(channel, bucket);
      }
      return bucket;
    };

    const emitPairedNote = (
      channel: number,
      pitch: number,
      onsetRawTick: number,
      endRawTick: number,
      velocity: number,
      releaseVelocity: number | null,
      seq: number,
    ): void => {
      if (endRawTick === onsetRawTick) {
        if (zeroDurationPolicy === 'drop') {
          fidelity.record(
            'dropped',
            'zero_duration_note',
            1,
            'Dropped raw zero-duration MIDI note (Note On and Note Off at identical tick).',
            'warning',
          );
          return;
        }
        fidelity.record(
          'converted',
          'zero_duration_note_clamped',
          1,
          'Raw zero-duration MIDI note was clamped to duration_ticks=1 (Music IR v1.0.0 requires duration_ticks >= 1).',
          'warning',
        );
      }

      const span = scaleNoteSpanExact(onsetRawTick, endRawTick, sourcePpq, targetPpq, limits.maxTick);
      if (endRawTick > onsetRawTick && span.clampedToMinDuration) {
        fidelity.record(
          'converted',
          'short_note_duration_clamped',
          1,
          `Short note collapsed during ${sourcePpq}->${targetPpq} PPQ scaling and was clamped to duration_ticks=1.`,
          'warning',
        );
      }
      if (span.wasQuantized) {
        quantizedNoteCount += 1;
      }

      totalNotes += 1;
      if (totalNotes > limits.maxNotesTotal) {
        throw new MidiIoError(
          'TOO_MANY_NOTES',
          `Imported note count exceeds maximum allowed limit (${limits.maxNotesTotal}).`,
        );
      }

      preservedNoteCount += 1;
      if (releaseVelocity !== null) {
        preservedReleaseVelCount += 1;
      }
      if (span.endTicks > maxDocumentTick) {
        maxDocumentTick = span.endTicks;
      }

      getBucket(channel).notes.push({
        pitchMidi: pitch,
        onsetTicks: span.onsetTicks,
        durationTicks: span.durationTicks,
        velocity,
        releaseVelocity,
        seq,
      });
    };

    for (const ev of smfTrack.events) {
      localSeq += 1;
      switch (ev.kind) {
        case 'meta_track_name': {
          if (trackName === null && ev.text) {
            trackName = ev.text;
            fidelity.record('preserved', 'track_name', 1, 'Preserved Track Name (0x03).');
          }
          break;
        }
        case 'note_on': {
          const key = (ev.channel << 7) | ev.pitch;
          let q = openQueues.get(key);
          if (!q) {
            q = [];
            openQueues.set(key, q);
          }
          q.push({ onsetRawTick: ev.tick, velocity: ev.velocity, seq: localSeq });
          break;
        }
        case 'note_off': {
          const key = (ev.channel << 7) | ev.pitch;
          const q = openQueues.get(key);
          const open = q && q.length > 0 ? q.shift() : undefined;
          if (!open) {
            fidelity.record(
              'dropped',
              'stray_note_off',
              1,
              'Ignored Note Off event without a matching active Note On on the same track/channel/pitch.',
              'warning',
            );
            break;
          }
          emitPairedNote(
            ev.channel,
            ev.pitch,
            open.onsetRawTick,
            ev.tick,
            open.velocity,
            ev.releaseVelocity,
            open.seq,
          );
          break;
        }
        case 'control_change': {
          const scaledTick = scaleTickExact(ev.tick, sourcePpq, targetPpq, limits.maxTick);
          if (scaledTick > maxDocumentTick) maxDocumentTick = scaledTick;
          const bucket = getBucket(ev.channel);
          if (ev.controller === 64) {
            bucket.controls.push({
              type: 'sustain_pedal',
              tick: scaledTick,
              value: ev.value,
              controllerNumber: 64,
              seq: localSeq,
            });
            totalSustainPedalEvents += 1;
            fidelity.record('preserved', 'sustain_pedal_cc64', 1, 'Preserved Sustain Pedal (CC64).');
          } else if (ev.controller === 7) {
            bucket.controls.push({
              type: 'volume',
              tick: scaledTick,
              value: ev.value,
              controllerNumber: 7,
              seq: localSeq,
            });
            fidelity.record('preserved', 'volume_cc7', 1, 'Preserved Channel Volume (CC7).');
          } else if (ev.controller === 11) {
            bucket.controls.push({
              type: 'expression',
              tick: scaledTick,
              value: ev.value,
              controllerNumber: 11,
              seq: localSeq,
            });
            fidelity.record('preserved', 'expression_cc11', 1, 'Preserved Expression (CC11).');
          } else {
            bucket.controls.push({
              type: 'midi_cc',
              tick: scaledTick,
              value: ev.value,
              controllerNumber: ev.controller,
              seq: localSeq,
            });
            fidelity.record('preserved', 'midi_cc', 1, 'Preserved generic MIDI Control Change event.');
          }
          break;
        }
        case 'pitch_bend': {
          const scaledTick = scaleTickExact(ev.tick, sourcePpq, targetPpq, limits.maxTick);
          if (scaledTick > maxDocumentTick) maxDocumentTick = scaledTick;
          getBucket(ev.channel).controls.push({
            type: 'pitch_bend',
            tick: scaledTick,
            value: ev.value,
            controllerNumber: null,
            seq: localSeq,
          });
          fidelity.record('preserved', 'pitch_bend', 1, 'Preserved 14-bit Pitch Bend (0xEn).');
          break;
        }
        case 'program_change': {
          const bucket = getBucket(ev.channel);
          if (!bucket.hasProgramChange) {
            bucket.hasProgramChange = true;
            bucket.program = ev.program;
            bucket.programTick = ev.tick;
            fidelity.record('preserved', 'program_change', 1, 'Preserved initial Program Change (0xCn) on track.');
          } else if (bucket.programTick === ev.tick) {
            bucket.program = ev.program;
            fidelity.record(
              'dropped',
              'duplicate_same_tick_program_change',
              1,
              'Multiple Program Change events at the same tick on a channel; kept the latest value.',
              'warning',
            );
          } else {
            fidelity.record(
              'dropped',
              'mid_track_program_change',
              1,
              'Music IR v1.0.0 stores a single scalar instrument_program per track; subsequent mid-track Program Change was dropped.',
              'warning',
            );
          }
          break;
        }
        case 'poly_aftertouch': {
          fidelity.record('unsupported', 'poly_aftertouch', 1, 'Polyphonic key pressure (0xAn) is not represented in Music IR v1.0.0.');
          break;
        }
        case 'channel_pressure': {
          fidelity.record('unsupported', 'channel_pressure', 1, 'Channel pressure / aftertouch (0xDn) is not represented in Music IR v1.0.0.');
          break;
        }
        case 'sysex': {
          fidelity.record('unsupported', 'sysex', 1, 'System Exclusive (SysEx) events have no representation in Music IR v1.0.0.');
          break;
        }
        case 'meta_unsupported': {
          fidelity.record(
            'unsupported',
            describeMetaEventType(ev.metaType),
            1,
            `Meta event 0x${ev.metaType.toString(16).toUpperCase().padStart(2, '0')} has no representation in Music IR v1.0.0.`,
          );
          break;
        }
        case 'meta_tempo':
        case 'meta_time_signature':
        case 'meta_key_signature':
        case 'meta_copyright':
        case 'meta_end_of_track':
          // Already handled above
          break;
      }
    }

    // Handle any unclosed Note On events remaining at End of Track
    for (const [key, q] of openQueues.entries()) {
      if (q.length === 0) continue;
      const channel = key >>> 7;
      const pitch = key & 0x7f;
      for (const open of q) {
        if (unclosedNotePolicy === 'drop') {
          fidelity.record(
            'dropped',
            'unclosed_note_dropped',
            1,
            'Dropped unclosed Note On (missing Note Off before End of Track) per unclosedNotePolicy="drop".',
            'warning',
          );
        } else {
          const closeRawTick = Math.max(open.onsetRawTick + 1, smfTrack.endTick);
          fidelity.record(
            'converted',
            'unclosed_note_closed_at_eot',
            1,
            'Closed unclosed Note On at End of Track per unclosedNotePolicy="close_at_end_of_track".',
            'warning',
          );
          emitPairedNote(channel, pitch, open.onsetRawTick, closeRawTick, open.velocity, null, open.seq);
        }
      }
    }

    const baseName = trackName || `Track ${tracks.length + 1}`;
    const sortedChannels = [...buckets.keys()].sort((a, b) => a - b);

    if (sortedChannels.length === 0) {
      // Preserve empty musical track cleanly (e.g. empty track golden fixture or blank MIDI)
      const tIdx = tracks.length;
      if (tIdx >= limits.maxTracks) {
        throw new MidiIoError(
          'TOO_MANY_TRACKS',
          `Resulting Music IR track count exceeds maximum (${limits.maxTracks}).`,
        );
      }
      const trackId = `trk_${tIdx}`;
      const instrumentType = resolveInstrumentType(0, false, 0, defaultInstrumentType, fidelity);
      tracks.push({
        track_id: trackId,
        name: baseName,
        instrument_type: instrumentType,
        instrument_program: 0,
        channel: 0,
        volume: 1.0,
        pan: 0.0,
        mute: false,
        solo: false,
        notes: [],
        control_events: [],
      });
      trackSummaries.push({
        trackId,
        name: baseName,
        sourceTrackIndex: smfTrack.index,
        channel: 0,
        instrumentType,
        instrumentProgram: 0,
        hasExplicitProgramChange: false,
        noteCount: 0,
        sustainPedalEventCount: 0,
        controlEventCount: 0,
      });
      continue;
    }

    const isMultiChannel = sortedChannels.length > 1;
    if (isMultiChannel) {
      fidelity.record(
        'converted',
        'multi_channel_track_split',
        sortedChannels.length,
        `SMF track ${smfTrack.index} contained ${sortedChannels.length} MIDI channels; split into separate Music IR tracks because MusicIrTrack holds a single scalar channel.`,
        'warning',
      );
    }

    for (const ch of sortedChannels) {
      const bucket = buckets.get(ch)!;
      const tIdx = tracks.length;
      if (tIdx >= limits.maxTracks) {
        throw new MidiIoError(
          'TOO_MANY_TRACKS',
          `Resulting Music IR track count after channel separation exceeds maximum (${limits.maxTracks}).`,
        );
      }

      bucket.notes.sort(
        (a, b) =>
          a.onsetTicks - b.onsetTicks ||
          a.pitchMidi - b.pitchMidi ||
          a.durationTicks - b.durationTicks ||
          a.velocity - b.velocity ||
          a.seq - b.seq,
      );

      const finalNotes: MusicIrNoteEvent[] = new Array<MusicIrNoteEvent>(bucket.notes.length);
      for (let i = 0; i < bucket.notes.length; i += 1) {
        const pn = bucket.notes[i]!;
        const sec = tempoLookup.tickRangeToSeconds(pn.onsetTicks, pn.durationTicks);
        finalNotes[i] = {
          note_id: `t${tIdx}_n${i}`,
          pitch_midi: pn.pitchMidi,
          onset_ticks: pn.onsetTicks,
          duration_ticks: pn.durationTicks,
          onset_seconds: sec.onsetSeconds,
          duration_seconds: sec.durationSeconds,
          velocity: pn.velocity,
          release_velocity: pn.releaseVelocity,
          confidence: null,
          source_note_id: null,
          source_segment_id: null,
        };
      }

      bucket.controls.sort(
        (a, b) =>
          a.tick - b.tick ||
          controlSortRank(a) - controlSortRank(b) ||
          (a.controllerNumber ?? -1) - (b.controllerNumber ?? -1) ||
          a.seq - b.seq,
      );

      let trackCc64Count = 0;
      const finalControls: MusicIrControlEvent[] = new Array<MusicIrControlEvent>(bucket.controls.length);
      for (let i = 0; i < bucket.controls.length; i += 1) {
        const pc = bucket.controls[i]!;
        if (pc.type === 'sustain_pedal') trackCc64Count += 1;
        const evObj: MusicIrControlEvent = {
          event_id: `t${tIdx}_c${i}`,
          type: pc.type,
          tick: pc.tick,
          value: pc.value,
          time_seconds: tempoLookup.tickToSeconds(pc.tick),
          source: 'midi_import',
        };
        if (pc.controllerNumber !== null) {
          evObj.controller_number = pc.controllerNumber;
        }
        finalControls[i] = evObj;
      }

      totalControlEvents += finalControls.length;
      const trackId = `trk_${tIdx}`;
      const resolvedName = isMultiChannel ? sanitizeMidiString(`${baseName} (Ch ${ch + 1})`, limits.maxTextLength) : baseName;
      const instrumentType = resolveInstrumentType(
        ch,
        bucket.hasProgramChange,
        bucket.program,
        defaultInstrumentType,
        fidelity,
      );

      tracks.push({
        track_id: trackId,
        name: resolvedName || `Track ${tIdx + 1}`,
        instrument_type: instrumentType,
        instrument_program: bucket.hasProgramChange ? bucket.program : 0,
        channel: ch,
        volume: 1.0,
        pan: 0.0,
        mute: false,
        solo: false,
        notes: finalNotes,
        control_events: finalControls,
      });

      trackSummaries.push({
        trackId,
        name: resolvedName || `Track ${tIdx + 1}`,
        sourceTrackIndex: smfTrack.index,
        channel: ch,
        instrumentType,
        instrumentProgram: bucket.hasProgramChange ? bucket.program : 0,
        hasExplicitProgramChange: bucket.hasProgramChange,
        noteCount: finalNotes.length,
        sustainPedalEventCount: trackCc64Count,
        controlEventCount: finalControls.length,
      });
    }
  }

  if (preservedNoteCount > 0) {
    fidelity.record('preserved', 'note_events', preservedNoteCount, 'Preserved paired Note On/Off events with pitch, timing, and velocity (1..127).');
  }
  if (preservedReleaseVelCount > 0) {
    fidelity.record('preserved', 'release_velocity', preservedReleaseVelCount, 'Preserved explicit Note Off (0x8n) release velocity.');
  }
  if (quantizedNoteCount > 0) {
    fidelity.record(
      'converted',
      'ppq_quantized_notes',
      quantizedNoteCount,
      `Note onset/offset rounded via BigInt rational arithmetic from ${sourcePpq} PPQ to ${targetPpq} PPQ (max rounding error ±0.5 target ticks).`,
      'warning',
    );
  }

  const fidelityReport = fidelity.build();
  const nowIso = context.nowIso ?? new Date().toISOString();
  const safeFileName = sanitizeMidiString(context.fileName ?? 'import.mid', 120) || 'import.mid';
  const fileTitleFallback = safeFileName.replace(/\.(midi|mid)$/i, '').replace(/[_-]+/g, ' ').trim();
  const scoreTitle =
    sanitizeMidiString(context.title ?? '', 200) ||
    conductorTitle ||
    sanitizeMidiString(fileTitleFallback, 200) ||
    'Imported MIDI Score';

  const durationSeconds = tempoLookup.tickToSeconds(maxDocumentTick);

  const document: MusicIrScoreDocument = {
    score_id: context.scoreId,
    workspace_id: context.workspaceId,
    project_id: context.projectId,
    title: scoreTitle,
    schema_version: MUSIC_IR_SCHEMA_VERSION,
    revision_id: null,
    parent_revision_id: context.parentRevisionId ?? null,
    ppq: targetPpq,
    duration_ticks: maxDocumentTick,
    duration_seconds: durationSeconds,
    tempo_map: tempoMap,
    time_signature_map: timeSignatureMap,
    key_signature_map: keySignatureMap,
    tracks,
    metadata: copyrightText ? { copyright: copyrightText } : {},
    source_provenance: {
      source_type: 'MIDI_IMPORT',
      transcription_job_id: null,
      transcription_output_sha256: null,
      provider_id: 'mis-midi-io',
      model_id: null,
      model_version: null,
      preprocessing_profile_id: null,
      preprocessing_profile_version: null,
      source_audio_sha256: null,
      processed_audio_sha256: null,
      result_schema_version: `smf-${parsed.header.format}`,
      is_mock_output: false,
      converted_at: nowIso,
      conversion_warnings: fidelityReport.warnings.slice(0, 64),
    },
    created_at: nowIso,
    updated_at: nowIso,
  };

  const estimatedMusicIrBytes = textEncoder.encode(JSON.stringify(document)).byteLength;
  if (estimatedMusicIrBytes > limits.maxMusicIrDocumentBytes) {
    throw new MidiIoError(
      'MUSIC_IR_TOO_LARGE',
      `Converted Music IR JSON (${estimatedMusicIrBytes} bytes) exceeds the configured ${limits.maxMusicIrDocumentBytes}-byte limit (ADR-013).`,
    );
  }

  if (validateDocument) {
    const check = validateMusicIr(document, {
      maxDocumentBytes: limits.maxMusicIrDocumentBytes,
      maxNotesPerScore: limits.maxNotesTotal,
      maxTracksPerScore: limits.maxTracks,
    });
    if (!check.valid) {
      const tooLarge = check.issues.some((i) => i.code === 'DOCUMENT_TOO_LARGE');
      throw new MidiIoError(
        tooLarge ? 'MUSIC_IR_TOO_LARGE' : 'INVALID_MUSIC_IR',
        `Imported Music IR failed validation: ${check.issues[0]?.code ?? 'UNKNOWN'} — ${check.issues[0]?.message ?? ''}`,
        { issues: check.issues },
      );
    }
  }

  let minBpm = Infinity;
  let maxBpm = -Infinity;
  for (const t of tempoMap) {
    if (t.bpm < minBpm) minBpm = t.bpm;
    if (t.bpm > maxBpm) maxBpm = t.bpm;
  }

  const convertMs = nowMs() - tConvStart;

  return {
    document,
    preview: {
      fileName: safeFileName,
      fileBytes: bytes.byteLength,
      format: parsed.header.format,
      sourcePpq,
      targetPpq,
      sourceTrackCount: parsed.tracks.length,
      trackCount: tracks.length,
      totalNotes,
      sustainPedalEventCount: totalSustainPedalEvents,
      totalControlEvents,
      totalRawEvents: parsed.totalEvents,
      durationTicks: maxDocumentTick,
      durationSeconds,
      tempoSummary: {
        count: tempoMap.length,
        minBpm: Number.isFinite(minBpm) ? minBpm : DEFAULT_TEMPO_BPM,
        maxBpm: Number.isFinite(maxBpm) ? maxBpm : DEFAULT_TEMPO_BPM,
        initialBpm: tempoMap[0]?.bpm ?? DEFAULT_TEMPO_BPM,
      },
      timeSignatures: [...new Set(timeSignatureMap.map((ts) => `${ts.numerator}/${ts.denominator}`))],
      keySignatures: [...new Set(keySignatureMap.map((ks) => formatKeySignature(ks.fifths, ks.mode)))],
      tracks: trackSummaries,
      estimatedMusicIrBytes,
    },
    fidelity: fidelityReport,
    header: parsed.header,
    stats: {
      totalRawEvents: parsed.totalEvents,
      totalNotes,
      totalControlEvents,
      sustainPedalEventCount: totalSustainPedalEvents,
      trackCount: tracks.length,
      parseMs,
      convertMs,
    },
  };
}
