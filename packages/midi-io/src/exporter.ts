/**
 * Canonical Music IR v1.0.0 -> Standard MIDI File (SMF 0/1) Export Pipeline.
 *
 * Design invariants:
 * - NEVER mutates the input `MusicIrScoreDocument`.
 * - NEVER writes a fallback velocity back into Music IR; `null` velocities are mapped
 *   strictly at the MIDI export boundary (default 80) and recorded as `defaulted`.
 * - Uses exact BigInt rational PPQ scaling and preserves `duration_ticks >= 1`.
 * - Applies deterministic same-tick event ordering (CC64 OFF before ON, Note Off before Note On).
 * - Reports all dropped non-MIDI Music IR fields (`note_id`, `confidence`, `source_provenance`,
 *   `hand`/`staff`/`voice`, `articulations`, `metadata`, `mute`/`solo`/`volume`/`pan` mix scalars).
 */

import {
  DEFAULT_MUSIC_IR_PPQ,
  validateMusicIr,
  type MusicIrScoreDocument,
  type MusicIrTrack,
} from '@mis/music-ir';
import { encodeMidi, type EncodableMidiEvent } from './encoder.js';
import { FidelityTracker } from './fidelity.js';
import { DEFAULT_EXPORT_NULL_VELOCITY, buildSafeMidiFileName, DEFAULT_MIDI_LIMITS } from './limits.js';
import { assertValidPpq, musicIrBpmToMpqn, scaleNoteSpanExact, scaleTickExact } from './timing.js';
import { MidiIoError, type MidiExportOptions, type MidiExportResult, type SmfFormat } from './types.js';

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function exportMusicIrToMidi(
  document: MusicIrScoreDocument,
  options?: MidiExportOptions,
): MidiExportResult {
  const tStart = nowMs();

  if (options?.validateInput !== false) {
    const check = validateMusicIr(document, {
      maxDocumentBytes: options?.maxDocumentBytes,
    });
    if (!check.valid) {
      throw new MidiIoError(
        'INVALID_MUSIC_IR',
        `Cannot export invalid Music IR document: ${check.issues[0]?.code ?? 'UNKNOWN'} — ${check.issues[0]?.message ?? ''}`,
        { issues: check.issues },
      );
    }
  }

  const targetPpq = options?.targetPpq ?? DEFAULT_MUSIC_IR_PPQ;
  assertValidPpq(targetPpq, 'Target export PPQ');

  const nullVelocityFallback = options?.nullVelocityFallback ?? DEFAULT_EXPORT_NULL_VELOCITY;
  if (
    !Number.isInteger(nullVelocityFallback) ||
    nullVelocityFallback < 1 ||
    nullVelocityFallback > 127
  ) {
    throw new MidiIoError(
      'INVALID_EXPORT_OPTIONS',
      `nullVelocityFallback (${String(nullVelocityFallback)}) must be an integer between 1 and 127.`,
    );
  }

  const preserveTrackAndChannel = options?.preserveTrackAndChannel ?? true;
  const includeTempoMap = options?.includeTempoMap ?? true;
  const includeControlEvents = options?.includeControlEvents ?? true;

  let selectedTracks: readonly MusicIrTrack[];
  if (options?.trackIds !== undefined) {
    const wanted = new Set(options.trackIds);
    selectedTracks = document.tracks.filter((t) => wanted.has(t.track_id));
    if (selectedTracks.length === 0) {
      throw new MidiIoError(
        'NO_TRACKS_SELECTED',
        'No matching tracks selected for MIDI export.',
      );
    }
  } else {
    selectedTracks = document.tracks;
  }

  const format: SmfFormat = options?.format ?? 1;
  if (format !== 0 && format !== 1) {
    throw new MidiIoError('INVALID_EXPORT_OPTIONS', `Unsupported SMF export format (${String(format)}).`);
  }

  const fidelity = new FidelityTracker('export');
  const sourcePpq = document.ppq;
  const maxTick = DEFAULT_MIDI_LIMITS.maxTick;

  if (options?.trackIds !== undefined && selectedTracks.length < document.tracks.length) {
    fidelity.record(
      'dropped',
      'unselected_tracks',
      document.tracks.length - selectedTracks.length,
      'Excluded unselected tracks per export trackIds filter.',
      'info',
    );
  }

  if (sourcePpq !== targetPpq) {
    const exactMultiple = BigInt(targetPpq) % BigInt(sourcePpq) === 0n;
    fidelity.record(
      'converted',
      'ppq_rescaling',
      1,
      exactMultiple
        ? `Rescaled ticks from ${sourcePpq} PPQ to ${targetPpq} PPQ using exact integer arithmetic.`
        : `Rescaled ticks from ${sourcePpq} PPQ to ${targetPpq} PPQ using BigInt half-up rational rounding (max error ±0.5 target ticks).`,
      exactMultiple ? 'info' : 'warning',
    );
  }

  if (format === 0 && selectedTracks.length > 1) {
    fidelity.record(
      'converted',
      'format_0_merged_tracks',
      selectedTracks.length,
      'SMF Format 0 supports only 1 track chunk; merged selected tracks into a single MTrk chunk (track boundaries are not preserved).',
      'warning',
    );
  }

  if (!preserveTrackAndChannel) {
    fidelity.record(
      'converted',
      'channel_collapsed_to_0',
      selectedTracks.length,
      'Export option preserveTrackAndChannel=false mapped all channel voice events to MIDI channel 0.',
      'warning',
    );
  }

  if (document.source_provenance) {
    fidelity.record(
      'dropped',
      'source_provenance',
      1,
      'Standard MIDI File format does not carry MIS source_provenance metadata.',
      'info',
    );
  }

  let seq = 0;
  const nextSeq = () => {
    seq += 1;
    return seq;
  };

  // Conductor / global meta events
  const metaEvents: EncodableMidiEvent[] = [];
  if (document.title.trim()) {
    metaEvents.push({
      kind: 'track_name',
      tick: 0,
      text: document.title,
      seq: nextSeq(),
    });
  }
  if (document.metadata.copyright) {
    metaEvents.push({
      kind: 'copyright',
      tick: 0,
      text: document.metadata.copyright,
      seq: nextSeq(),
    });
    fidelity.record('preserved', 'meta_copyright', 1, 'Exported copyright metadata as meta 0x02.');
  }

  if (includeTempoMap) {
    let roundedTempoCount = 0;
    for (const t of document.tempo_map) {
      const tick = scaleTickExact(t.tick, sourcePpq, targetPpq, maxTick);
      const { mpqn, rounded } = musicIrBpmToMpqn(t.bpm);
      if (rounded) roundedTempoCount += 1;
      metaEvents.push({ kind: 'tempo', tick, microsecondsPerQuarter: mpqn, seq: nextSeq() });
      fidelity.record('preserved', 'tempo_event', 1, 'Exported tempo_map entry as meta 0x51.');
    }
    if (roundedTempoCount > 0) {
      fidelity.record(
        'converted',
        'tempo_mpqn_quantized',
        roundedTempoCount,
        'Tempo BPM rounded to nearest 24-bit integer microseconds-per-quarter-note (SMF 0x51 precision limit).',
        'info',
      );
    }

    for (const ts of document.time_signature_map) {
      const tick = scaleTickExact(ts.tick, sourcePpq, targetPpq, maxTick);
      metaEvents.push({
        kind: 'time_signature',
        tick,
        numerator: ts.numerator,
        denominator: ts.denominator,
        clocksPerMetronomeClick: 24,
        thirtySecondNotesPerQuarter: 8,
        seq: nextSeq(),
      });
      fidelity.record('preserved', 'time_signature_event', 1, 'Exported time_signature_map entry as meta 0x58.');
    }

    for (const ks of document.key_signature_map) {
      const tick = scaleTickExact(ks.tick, sourcePpq, targetPpq, maxTick);
      metaEvents.push({
        kind: 'key_signature',
        tick,
        fifths: ks.fifths,
        mode: ks.mode,
        seq: nextSeq(),
      });
      fidelity.record('preserved', 'key_signature_event', 1, 'Exported key_signature_map entry as meta 0x59.');
    }
  } else {
    if (document.tempo_map.length > 0) {
      fidelity.record('dropped', 'tempo_map_excluded', document.tempo_map.length, 'Excluded tempo_map per includeTempoMap=false.', 'info');
    }
    if (document.time_signature_map.length > 0) {
      fidelity.record('dropped', 'time_signature_map_excluded', document.time_signature_map.length, 'Excluded time_signature_map per includeTempoMap=false.', 'info');
    }
    if (document.key_signature_map.length > 0) {
      fidelity.record('dropped', 'key_signature_map_excluded', document.key_signature_map.length, 'Excluded key_signature_map per includeTempoMap=false.', 'info');
    }
  }

  let exportedNoteCount = 0;
  let exportedCc64Count = 0;
  let nullVelocityCount = 0;
  let confidenceCount = 0;
  let notationHintCount = 0;
  let noteMetaCount = 0;
  let clampedShortNoteCount = 0;
  let quantizedNoteCount = 0;
  let droppedMixFlagCount = 0;

  const smfTracks: EncodableMidiEvent[][] = [];
  const mergedEvents: EncodableMidiEvent[] = format === 0 ? [...metaEvents] : [];

  if (format === 1) {
    smfTracks.push(metaEvents);
  }

  for (let i = 0; i < selectedTracks.length; i += 1) {
    const trk = selectedTracks[i]!;
    const outChannel = preserveTrackAndChannel ? trk.channel & 0x0f : 0;
    const trackEvents: EncodableMidiEvent[] = format === 1 ? [] : mergedEvents;

    if (format === 1 && trk.name.trim()) {
      trackEvents.push({ kind: 'track_name', tick: 0, text: trk.name, seq: nextSeq() });
      fidelity.record('preserved', 'track_name', 1, 'Exported track name as meta 0x03.');
    } else if (format === 0 && trk.name.trim() && selectedTracks.length === 1 && metaEvents.length === 0) {
      trackEvents.push({ kind: 'track_name', tick: 0, text: trk.name, seq: nextSeq() });
    }

    if (trk.mute || trk.solo || trk.volume !== 1 || trk.pan !== 0) {
      droppedMixFlagCount += 1;
    }

    // Emit explicit Program Change at tick 0 when preserveTrackAndChannel (or always for Format 1 / first track)
    if (preserveTrackAndChannel || i === 0) {
      trackEvents.push({
        kind: 'program_change',
        tick: 0,
        channel: outChannel,
        program: trk.instrument_program & 0x7f,
        seq: nextSeq(),
      });
      fidelity.record('preserved', 'program_change', 1, 'Exported track instrument_program as Program Change (0xCn) at tick 0.');
    }

    // Notes
    for (const note of trk.notes) {
      const span = scaleNoteSpanExact(
        note.onset_ticks,
        note.onset_ticks + note.duration_ticks,
        sourcePpq,
        targetPpq,
        maxTick,
      );
      if (span.clampedToMinDuration) clampedShortNoteCount += 1;
      if (span.wasQuantized) quantizedNoteCount += 1;

      let velocity: number;
      if (note.velocity === null) {
        velocity = nullVelocityFallback;
        nullVelocityCount += 1;
      } else {
        velocity = note.velocity;
      }

      if (note.confidence !== null) confidenceCount += 1;
      if (
        note.hand != null ||
        note.staff != null ||
        note.voice != null ||
        (note.articulations && note.articulations.length > 0)
      ) {
        notationHintCount += 1;
      }
      if (note.metadata && Object.keys(note.metadata).length > 0) {
        noteMetaCount += 1;
      }

      trackEvents.push({
        kind: 'note_on',
        tick: span.onsetTicks,
        channel: outChannel,
        pitch: note.pitch_midi,
        velocity,
        seq: nextSeq(),
      });
      trackEvents.push({
        kind: 'note_off',
        tick: span.endTicks,
        channel: outChannel,
        pitch: note.pitch_midi,
        releaseVelocity: note.release_velocity,
        seq: nextSeq(),
      });
      exportedNoteCount += 1;
    }

    // Control events
    if (includeControlEvents) {
      for (const ce of trk.control_events) {
        const tick = scaleTickExact(ce.tick, sourcePpq, targetPpq, maxTick);
        if (ce.type === 'sustain_pedal') {
          trackEvents.push({
            kind: 'control_change',
            tick,
            channel: outChannel,
            controller: 64,
            value: ce.value,
            seq: nextSeq(),
          });
          exportedCc64Count += 1;
          fidelity.record('preserved', 'sustain_pedal_cc64', 1, 'Exported sustain_pedal as CC64.');
        } else if (ce.type === 'volume') {
          trackEvents.push({
            kind: 'control_change',
            tick,
            channel: outChannel,
            controller: 7,
            value: ce.value,
            seq: nextSeq(),
          });
          fidelity.record('preserved', 'volume_cc7', 1, 'Exported volume control event as CC7.');
        } else if (ce.type === 'expression') {
          trackEvents.push({
            kind: 'control_change',
            tick,
            channel: outChannel,
            controller: 11,
            value: ce.value,
            seq: nextSeq(),
          });
          fidelity.record('preserved', 'expression_cc11', 1, 'Exported expression control event as CC11.');
        } else if (ce.type === 'midi_cc') {
          trackEvents.push({
            kind: 'control_change',
            tick,
            channel: outChannel,
            controller: ce.controller_number ?? 0,
            value: ce.value,
            seq: nextSeq(),
          });
          fidelity.record('preserved', 'midi_cc', 1, 'Exported generic midi_cc control event.');
        } else if (ce.type === 'pitch_bend') {
          trackEvents.push({
            kind: 'pitch_bend',
            tick,
            channel: outChannel,
            value: ce.value,
            seq: nextSeq(),
          });
          fidelity.record('preserved', 'pitch_bend', 1, 'Exported pitch_bend as 14-bit 0xEn.');
        }
      }
    } else if (trk.control_events.length > 0) {
      fidelity.record(
        'dropped',
        'control_events_excluded',
        trk.control_events.length,
        'Excluded control events per includeControlEvents=false.',
        'info',
      );
    }

    if (format === 1) {
      smfTracks.push(trackEvents);
    }
  }

  if (format === 0) {
    smfTracks.push(mergedEvents);
  }

  if (exportedNoteCount > 0) {
    fidelity.record('preserved', 'note_events', exportedNoteCount, 'Exported Note On/Off pairs.');
    fidelity.record(
      'dropped',
      'note_ids',
      exportedNoteCount,
      'Standard MIDI File format does not carry stable Music IR note_id strings; re-importing assigns deterministic IDs.',
      'info',
    );
  }
  if (nullVelocityCount > 0) {
    fidelity.record(
      'defaulted',
      'null_velocity_fallback',
      nullVelocityCount,
      `Mapped null AI note velocities to MIDI velocity ${nullVelocityFallback} in the exported file only (source Music IR unchanged; MIDI Note On velocity 0 denotes Note Off).`,
      'warning',
    );
  }
  if (clampedShortNoteCount > 0) {
    fidelity.record(
      'converted',
      'short_note_duration_clamped',
      clampedShortNoteCount,
      `Clamped short note durations to >= 1 tick at ${targetPpq} PPQ to prevent losing notes.`,
      'warning',
    );
  }
  if (quantizedNoteCount > 0) {
    fidelity.record(
      'converted',
      'ppq_quantized_notes',
      quantizedNoteCount,
      `Note onset/offset rounded via BigInt rational arithmetic from ${sourcePpq} PPQ to ${targetPpq} PPQ.`,
      'warning',
    );
  }
  if (confidenceCount > 0) {
    fidelity.record('dropped', 'note_confidence', confidenceCount, 'SMF does not represent AI transcription confidence scores.', 'info');
  }
  if (notationHintCount > 0) {
    fidelity.record('dropped', 'note_notation_hints', notationHintCount, 'SMF does not represent Music IR hand/staff/voice/articulation hints.', 'warning');
  }
  if (noteMetaCount > 0) {
    fidelity.record('dropped', 'note_metadata', noteMetaCount, 'SMF does not carry custom Music IR note metadata objects.', 'info');
  }
  if (droppedMixFlagCount > 0) {
    fidelity.record('dropped', 'track_mix_scalars', droppedMixFlagCount, 'Track-level mute/solo/volume/pan floats are not auto-synthesized into MIDI CC messages.', 'info');
  }

  const encoded = encodeMidi({ format, ppq: targetPpq, tracks: smfTracks });
  const exportMs = nowMs() - tStart;

  return {
    bytes: encoded.bytes,
    byteLength: encoded.bytes.byteLength,
    fileName: buildSafeMidiFileName(options?.fileName ?? document.title),
    format,
    sourcePpq,
    targetPpq,
    exportedMusicTrackCount: selectedTracks.length,
    smfTrackChunkCount: smfTracks.length,
    noteCount: exportedNoteCount,
    sustainPedalEventCount: exportedCc64Count,
    eventCount: encoded.eventCount,
    fidelity: fidelity.build(),
    exportMs,
  };
}
