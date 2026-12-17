/**
 * Deterministic Music IR -> Playback Event Compiler.
 *
 * Transforms a validated Canonical Music IR v1.0.0 document into a single flat,
 * deterministically ordered array of `CompiledPlaybackEvent` objects (`tempo_change`,
 * `control_change`, `note_off`, `note_on`) directly mapped onto `PlaybackTimeline`.
 *
 * Invariants:
 * - Never mutates the input `MusicIrScoreDocument`.
 * - Never fabricates velocity or sustain pedal events (preserves `rawVelocity: null`).
 * - Respects track mute/solo rules cleanly.
 * - Deterministic tie-breaking at identical ticks:
 *   tempo_change (0) -> control_change (1) -> note_off (2) -> note_on (3).
 */

import type { MusicIrScoreDocument } from '@mis/music-ir';
import type { PlaybackTimeline } from '../timeline/playback-timeline.js';
import {
  PlaybackValidationError,
  type CompiledControlChangeEvent,
  type CompiledNoteOffEvent,
  type CompiledNoteOnEvent,
  type CompiledPlaybackEvent,
  type CompiledTempoChangeEvent,
} from '../types.js';

export interface CompiledScoreData {
  readonly scoreId: string;
  readonly revisionId: string | null;
  readonly timeline: PlaybackTimeline;
  readonly events: CompiledPlaybackEvent[];
  readonly totalNotes: number;
  readonly totalTracksPlayed: number;
}

export function compareCompiledEvents(a: CompiledPlaybackEvent, b: CompiledPlaybackEvent): number {
  if (a.tick !== b.tick) return a.tick - b.tick;
  if (a.sortPriority !== b.sortPriority) return a.sortPriority - b.sortPriority;
  if (a.type === 'note_on' && b.type === 'note_on') {
    if (a.midiPitch !== b.midiPitch) return a.midiPitch - b.midiPitch;
  } else if (a.type === 'note_off' && b.type === 'note_off') {
    if (a.midiPitch !== b.midiPitch) return a.midiPitch - b.midiPitch;
  } else if (
    a.type === 'control_change' &&
    b.type === 'control_change' &&
    a.controlType === 'sustain_pedal' &&
    b.controlType === 'sustain_pedal'
  ) {
    // Piano re-pedaling semantics at an identical tick: lift damper (OFF < 64) before depressing (ON >= 64).
    const aDown = a.value >= 64 ? 1 : 0;
    const bDown = b.value >= 64 ? 1 : 0;
    if (aDown !== bDown) return aDown - bDown;
  }
  return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0;
}

/**
 * Compiles a validated Music IR v1.0.0 score directly into a sorted playback event stream.
 */
export function compileScoreEvents(
  score: MusicIrScoreDocument,
  timeline: PlaybackTimeline,
  limits: { maxNotes: number; maxCompiledEvents: number },
): CompiledScoreData {
  const events: CompiledPlaybackEvent[] = [];
  let totalNotes = 0;

  // 1. Emit tempo_change events for every point in tempo_map
  const tempoMap = timeline.getTempoMap();
  tempoMap.forEach((evt, idx) => {
    const tempoEvt: CompiledTempoChangeEvent = {
      eventId: `tempo_${idx}_${evt.tick}`,
      type: 'tempo_change',
      sortPriority: 0,
      tick: evt.tick,
      scoreTimeSec: timeline.tickToSeconds(evt.tick),
      bpm: evt.bpm,
      source: evt.source ?? null,
    };
    events.push(tempoEvt);
  });

  // 2. Respect track solo / mute semantics
  const hasSoloTrack = score.tracks.some((t) => t.solo);
  let totalTracksPlayed = 0;

  for (const track of score.tracks) {
    if (track.mute) continue;
    if (hasSoloTrack && !track.solo) continue;
    totalTracksPlayed += 1;

    // Notes -> Note On + Note Off (each uniquely keyed by stable `note_id` for overlapping same-pitch notes!)
    for (const note of track.notes) {
      totalNotes += 1;
      if (totalNotes > limits.maxNotes) {
        throw new PlaybackValidationError(
          'RESOURCE_LIMIT_EXCEEDED',
          `Score note count exceeds playback engine limit (${limits.maxNotes}).`,
        );
      }
      const endTick = note.onset_ticks + note.duration_ticks;
      const noteOn: CompiledNoteOnEvent = {
        eventId: `on_${note.note_id}`,
        type: 'note_on',
        sortPriority: 3,
        tick: note.onset_ticks,
        scoreTimeSec: timeline.tickToSeconds(note.onset_ticks),
        trackId: track.track_id,
        noteId: note.note_id,
        midiPitch: note.pitch_midi,
        rawVelocity: note.velocity, // Preserved verbatim (null stays null!)
        durationTicks: note.duration_ticks,
        endTick,
        channel: track.channel,
      };
      const noteOff: CompiledNoteOffEvent = {
        eventId: `off_${note.note_id}`,
        type: 'note_off',
        sortPriority: 2,
        tick: endTick,
        scoreTimeSec: timeline.tickToSeconds(endTick),
        trackId: track.track_id,
        noteId: note.note_id,
        midiPitch: note.pitch_midi,
        releaseVelocity: note.release_velocity,
        channel: track.channel,
      };
      events.push(noteOn, noteOff);
      if (events.length > limits.maxCompiledEvents) {
        throw new PlaybackValidationError(
          'RESOURCE_LIMIT_EXCEEDED',
          `Compiled event count exceeds playback engine limit (${limits.maxCompiledEvents}).`,
        );
      }
    }

    // Genuine control events only (never fabricated!)
    for (const ctrl of track.control_events) {
      const isCc64Alias = ctrl.type === 'midi_cc' && ctrl.controller_number === 64;
      const controlType = isCc64Alias ? 'sustain_pedal' : ctrl.type;
      const ctrlEvt: CompiledControlChangeEvent = {
        eventId: `ctrl_${ctrl.event_id}`,
        type: 'control_change',
        sortPriority: 1,
        tick: ctrl.tick,
        scoreTimeSec: timeline.tickToSeconds(ctrl.tick),
        trackId: track.track_id,
        controlType,
        controllerNumber: controlType === 'sustain_pedal' ? 64 : (ctrl.controller_number ?? null),
        value: ctrl.value,
        channel: track.channel,
      };
      events.push(ctrlEvt);
      if (events.length > limits.maxCompiledEvents) {
        throw new PlaybackValidationError(
          'RESOURCE_LIMIT_EXCEEDED',
          `Compiled event count exceeds playback engine limit (${limits.maxCompiledEvents}).`,
        );
      }
    }
  }

  events.sort(compareCompiledEvents);

  return {
    scoreId: score.score_id,
    revisionId: score.revision_id,
    timeline,
    events,
    totalNotes,
    totalTracksPlayed,
  };
}

/**
 * Re-projects `scoreTimeSec` across all compiled events after a live tempo map change
 * without reallocating or recompiling note/control structures.
 */
export function recomputeCompiledEventTimes(
  events: CompiledPlaybackEvent[],
  timeline: PlaybackTimeline,
): void {
  // Remove old tempo_change events and replace with fresh tempo_map entries
  const nonTempo = events.filter((e) => e.type !== 'tempo_change');
  for (const evt of nonTempo) {
    evt.scoreTimeSec = timeline.tickToSeconds(evt.tick);
  }
  const freshTempo: CompiledTempoChangeEvent[] = timeline.getTempoMap().map((evt, idx) => ({
    eventId: `tempo_${idx}_${evt.tick}`,
    type: 'tempo_change',
    sortPriority: 0,
    tick: evt.tick,
    scoreTimeSec: timeline.tickToSeconds(evt.tick),
    bpm: evt.bpm,
    source: evt.source ?? null,
  }));
  const merged = [...nonTempo, ...freshTempo].sort(compareCompiledEvents);
  events.length = 0;
  events.push(...merged);
}

/**
 * Binary search returning the index of the first event with `event.tick >= targetTick`.
 */
export function findFirstEventIndexAtOrAfterTick(
  events: readonly CompiledPlaybackEvent[],
  targetTick: number,
): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (events[mid]!.tick < targetTick) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Computes the effective control state (e.g., CC64 sustain pedal, CC7 volume, CC11 expression)
 * immediately prior to `targetTick` so seeking into the middle of a pedaled passage restores
 * accurate damper state without re-triggering earlier notes.
 */
export function collectEffectiveControlStateBeforeTick(
  events: readonly CompiledPlaybackEvent[],
  targetTick: number,
): CompiledControlChangeEvent[] {
  const latestByKey = new Map<string, CompiledControlChangeEvent>();
  for (const evt of events) {
    if (evt.tick >= targetTick) break;
    if (evt.type === 'control_change') {
      const key = `${evt.trackId}:${evt.controlType}:${evt.controllerNumber ?? ''}`;
      latestByKey.set(key, evt);
    }
  }
  return [...latestByKey.values()];
}
