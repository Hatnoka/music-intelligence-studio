/**
 * Deterministic Canonical Music IR v1.0.0 Diff Engine (`@mis/music-diff`).
 *
 * Strictly pure and non-mutating: never alters either input `MusicIrScoreDocument`.
 * Handles structural changes (tracks, tempo, time signature, key signature, metadata),
 * multi-stage note matching (pitch, onset, duration, velocity, release velocity, track),
 * control events (CC64, CC7, CC11, generic midi_cc, pitch_bend), pagination for large scores,
 * and O(log M + K) viewport-culled overlay indexing.
 */

import {
  MUSIC_IR_SCHEMA_VERSION,
  type MusicIrControlEvent,
  type MusicIrKeySignatureEvent,
  type MusicIrScoreDocument,
  type MusicIrTempoEvent,
  type MusicIrTimeSignatureEvent,
} from '@mis/music-ir';
import { detectSameLineage, matchNotes, matchTracks, scaleTickToBase } from './matcher.js';
import type {
  DiffControlEventChange,
  DiffEntry,
  DiffKeySignatureChange,
  DiffNoteAdded,
  DiffNoteModified,
  DiffNoteRemoved,
  DiffNoteUnchanged,
  DiffOverlayIndex,
  DiffOverlayNote,
  DiffPage,
  DiffTempoChange,
  DiffTimeSignatureChange,
  DiffTrackChange,
  DiffUnsupportedItem,
  IndexedNoteInternal,
  MusicDiffOptions,
  MusicDiffResult,
  MusicDiffSummary,
  NoteChangedField,
} from './types.js';

const PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

export function formatMidiPitch(midi: number): string {
  const name = PITCH_NAMES[((midi % 12) + 12) % 12] ?? 'C';
  const octave = Math.floor(midi / 12) - 1;
  return `${name}${octave}`;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function paginate<T>(items: readonly T[], offset: number, limit: number): DiffPage<T> {
  const safeOffset = Math.max(0, offset);
  const safeLimit = Math.max(1, Math.min(10_000, limit));
  const slice = items.slice(safeOffset, safeOffset + safeLimit);
  return {
    items: slice,
    totalCount: items.length,
    offset: safeOffset,
    limit: safeLimit,
    hasMore: safeOffset + slice.length < items.length,
    truncated: slice.length < items.length,
  };
}

function describeControl(type: MusicIrControlEvent['type'], controllerNumber: number | null): string {
  if (type === 'sustain_pedal') return 'CC64 Sustain';
  if (type === 'volume') return 'CC7 Volume';
  if (type === 'expression') return 'CC11 Expression';
  if (type === 'pitch_bend') return 'Pitch Bend';
  return `CC${controllerNumber ?? 0}`;
}

function diffTempo(
  baseMap: readonly MusicIrTempoEvent[],
  compareMap: readonly MusicIrTempoEvent[],
  basePpq: number,
  comparePpq: number,
): DiffTempoChange[] {
  const out: DiffTempoChange[] = [];
  const bMap = new Map<number, number>(baseMap.map((e) => [e.tick, e.bpm]));
  const cMap = new Map<number, number>(
    compareMap.map((e) => [scaleTickToBase(e.tick, comparePpq, basePpq), e.bpm]),
  );
  const ticks = [...new Set([...bMap.keys(), ...cMap.keys()])].sort((a, b) => a - b);
  for (const tick of ticks) {
    const bv = bMap.get(tick);
    const cv = cMap.get(tick);
    if (bv === undefined && cv !== undefined) {
      out.push({
        kind: 'added',
        category: 'tempo',
        id: `tempo_add_${tick}`,
        tick,
        pitchMidi: null,
        trackId: null,
        fromBpm: null,
        toBpm: cv,
        summary: `Added tempo ${cv} BPM at tick ${tick}`,
      });
    } else if (bv !== undefined && cv === undefined) {
      out.push({
        kind: 'removed',
        category: 'tempo',
        id: `tempo_rem_${tick}`,
        tick,
        pitchMidi: null,
        trackId: null,
        fromBpm: bv,
        toBpm: null,
        summary: `Removed tempo ${bv} BPM at tick ${tick}`,
      });
    } else if (bv !== undefined && cv !== undefined && Math.abs(bv - cv) > 1e-6) {
      out.push({
        kind: 'modified',
        category: 'tempo',
        id: `tempo_mod_${tick}`,
        tick,
        pitchMidi: null,
        trackId: null,
        fromBpm: bv,
        toBpm: cv,
        summary: `Tempo ${bv} → ${cv} BPM at tick ${tick}`,
      });
    }
  }
  return out;
}

function diffTimeSig(
  baseMap: readonly MusicIrTimeSignatureEvent[],
  compareMap: readonly MusicIrTimeSignatureEvent[],
  basePpq: number,
  comparePpq: number,
): DiffTimeSignatureChange[] {
  const out: DiffTimeSignatureChange[] = [];
  const bMap = new Map(baseMap.map((e) => [e.tick, { numerator: e.numerator, denominator: e.denominator }]));
  const cMap = new Map(
    compareMap.map((e) => [
      scaleTickToBase(e.tick, comparePpq, basePpq),
      { numerator: e.numerator, denominator: e.denominator },
    ]),
  );
  const ticks = [...new Set([...bMap.keys(), ...cMap.keys()])].sort((a, b) => a - b);
  for (const tick of ticks) {
    const bv = bMap.get(tick);
    const cv = cMap.get(tick);
    if (!bv && cv) {
      out.push({
        kind: 'added',
        category: 'time_signature',
        id: `ts_add_${tick}`,
        tick,
        pitchMidi: null,
        trackId: null,
        from: null,
        to: cv,
        summary: `Added time signature ${cv.numerator}/${cv.denominator} at tick ${tick}`,
      });
    } else if (bv && !cv) {
      out.push({
        kind: 'removed',
        category: 'time_signature',
        id: `ts_rem_${tick}`,
        tick,
        pitchMidi: null,
        trackId: null,
        from: bv,
        to: null,
        summary: `Removed time signature ${bv.numerator}/${bv.denominator} at tick ${tick}`,
      });
    } else if (bv && cv && (bv.numerator !== cv.numerator || bv.denominator !== cv.denominator)) {
      out.push({
        kind: 'modified',
        category: 'time_signature',
        id: `ts_mod_${tick}`,
        tick,
        pitchMidi: null,
        trackId: null,
        from: bv,
        to: cv,
        summary: `Time signature ${bv.numerator}/${bv.denominator} → ${cv.numerator}/${cv.denominator} at tick ${tick}`,
      });
    }
  }
  return out;
}

function diffKeySig(
  baseMap: readonly MusicIrKeySignatureEvent[],
  compareMap: readonly MusicIrKeySignatureEvent[],
  basePpq: number,
  comparePpq: number,
): DiffKeySignatureChange[] {
  const out: DiffKeySignatureChange[] = [];
  const bMap = new Map(baseMap.map((e) => [e.tick, { fifths: e.fifths, mode: e.mode }]));
  const cMap = new Map(
    compareMap.map((e) => [
      scaleTickToBase(e.tick, comparePpq, basePpq),
      { fifths: e.fifths, mode: e.mode },
    ]),
  );
  const ticks = [...new Set([...bMap.keys(), ...cMap.keys()])].sort((a, b) => a - b);
  for (const tick of ticks) {
    const bv = bMap.get(tick);
    const cv = cMap.get(tick);
    if (!bv && cv) {
      out.push({
        kind: 'added',
        category: 'key_signature',
        id: `ks_add_${tick}`,
        tick,
        pitchMidi: null,
        trackId: null,
        from: null,
        to: cv,
        summary: `Added key signature (${cv.fifths}, ${cv.mode}) at tick ${tick}`,
      });
    } else if (bv && !cv) {
      out.push({
        kind: 'removed',
        category: 'key_signature',
        id: `ks_rem_${tick}`,
        tick,
        pitchMidi: null,
        trackId: null,
        from: bv,
        to: null,
        summary: `Removed key signature (${bv.fifths}, ${bv.mode}) at tick ${tick}`,
      });
    } else if (bv && cv && (bv.fifths !== cv.fifths || bv.mode !== cv.mode)) {
      out.push({
        kind: 'modified',
        category: 'key_signature',
        id: `ks_mod_${tick}`,
        tick,
        pitchMidi: null,
        trackId: null,
        from: bv,
        to: cv,
        summary: `Key signature (${bv.fifths}, ${bv.mode}) → (${cv.fifths}, ${cv.mode}) at tick ${tick}`,
      });
    }
  }
  return out;
}

interface IndexedCtrl {
  readonly idx: number;
  readonly event: MusicIrControlEvent;
  readonly trackId: string;
  readonly canonicalTrackKey: string;
  readonly tick: number;
  readonly controllerNumber: number | null;
}

function normalizedControllerNum(ev: MusicIrControlEvent): number | null {
  if (ev.type === 'sustain_pedal') return 64;
  if (ev.type === 'volume') return 7;
  if (ev.type === 'expression') return 11;
  if (ev.type === 'pitch_bend') return null;
  return ev.controller_number ?? 0;
}

function diffControlEvents(
  baseControls: readonly IndexedCtrl[],
  compareControls: readonly IndexedCtrl[],
  useIdStage: boolean,
): DiffControlEventChange[] {
  const out: DiffControlEventChange[] = [];
  const usedB = new Uint8Array(baseControls.length);
  const usedC = new Uint8Array(compareControls.length);

  // 1. event_id match when same lineage
  if (useIdStage) {
    const cById = new Map<string, IndexedCtrl>(compareControls.map((c) => [c.event.event_id, c]));
    for (const bc of baseControls) {
      const cc = cById.get(bc.event.event_id);
      if (!cc || usedC[cc.idx]) continue;
      if (bc.event.type !== cc.event.type || bc.controllerNumber !== cc.controllerNumber) continue;
      usedB[bc.idx] = 1;
      usedC[cc.idx] = 1;
      if (bc.tick !== cc.tick || bc.event.value !== cc.event.value) {
        const label = describeControl(cc.event.type, cc.controllerNumber);
        const parts: string[] = [];
        if (bc.tick !== cc.tick) parts.push(`tick ${bc.tick} → ${cc.tick}`);
        if (bc.event.value !== cc.event.value) parts.push(`${bc.event.value} → ${cc.event.value}`);
        out.push({
          kind: 'modified',
          category: 'control',
          id: `ctrl_mod_${cc.event.event_id}`,
          tick: cc.tick,
          pitchMidi: null,
          trackId: cc.trackId,
          canonicalTrackKey: cc.canonicalTrackKey,
          controlType: cc.event.type,
          controllerNumber: cc.controllerNumber,
          fromTick: bc.tick,
          toTick: cc.tick,
          fromValue: bc.event.value,
          toValue: cc.event.value,
          summary: `${label}: ${parts.join(', ')}`,
        });
      }
    }
  }

  // 2. Exact FIFO match on (canonicalTrack, type, controllerNumber, tick, value)
  const exactC = new Map<string, IndexedCtrl[]>();
  const exactCur = new Map<string, number>();
  for (const cc of compareControls) {
    if (usedC[cc.idx]) continue;
    const k = `${cc.canonicalTrackKey}\0${cc.event.type}\0${cc.controllerNumber ?? 'n'}\0${cc.tick}\0${cc.event.value}`;
    let list = exactC.get(k);
    if (!list) {
      list = [];
      exactC.set(k, list);
    }
    list.push(cc);
  }
  for (const bc of baseControls) {
    if (usedB[bc.idx]) continue;
    const k = `${bc.canonicalTrackKey}\0${bc.event.type}\0${bc.controllerNumber ?? 'n'}\0${bc.tick}\0${bc.event.value}`;
    const list = exactC.get(k);
    if (!list) continue;
    const cur = exactCur.get(k) ?? 0;
    if (cur < list.length) {
      usedB[bc.idx] = 1;
      usedC[list[cur]!.idx] = 1;
      exactCur.set(k, cur + 1);
    }
  }

  // 3. Same (canonicalTrack, type, controllerNumber, tick) value-change FIFO match
  const tickC = new Map<string, IndexedCtrl[]>();
  const tickCur = new Map<string, number>();
  for (const cc of compareControls) {
    if (usedC[cc.idx]) continue;
    const k = `${cc.canonicalTrackKey}\0${cc.event.type}\0${cc.controllerNumber ?? 'n'}\0${cc.tick}`;
    let list = tickC.get(k);
    if (!list) {
      list = [];
      tickC.set(k, list);
    }
    list.push(cc);
  }
  for (const bc of baseControls) {
    if (usedB[bc.idx]) continue;
    const k = `${bc.canonicalTrackKey}\0${bc.event.type}\0${bc.controllerNumber ?? 'n'}\0${bc.tick}`;
    const list = tickC.get(k);
    if (!list) continue;
    const cur = tickCur.get(k) ?? 0;
    if (cur < list.length) {
      const cc = list[cur]!;
      tickCur.set(k, cur + 1);
      usedB[bc.idx] = 1;
      usedC[cc.idx] = 1;
      const label = describeControl(cc.event.type, cc.controllerNumber);
      out.push({
        kind: 'modified',
        category: 'control',
        id: `ctrl_mod_${bc.idx}_${cc.idx}`,
        tick: cc.tick,
        pitchMidi: null,
        trackId: cc.trackId,
        canonicalTrackKey: cc.canonicalTrackKey,
        controlType: cc.event.type,
        controllerNumber: cc.controllerNumber,
        fromTick: bc.tick,
        toTick: cc.tick,
        fromValue: bc.event.value,
        toValue: cc.event.value,
        summary: `${label}: ${bc.event.value} → ${cc.event.value} at tick ${cc.tick}`,
      });
    }
  }

  // 4. Remaining removed / added
  for (const bc of baseControls) {
    if (usedB[bc.idx]) continue;
    const label = describeControl(bc.event.type, bc.controllerNumber);
    out.push({
      kind: 'removed',
      category: 'control',
      id: `ctrl_rem_${bc.event.event_id}_${bc.idx}`,
      tick: bc.tick,
      pitchMidi: null,
      trackId: bc.trackId,
      canonicalTrackKey: bc.canonicalTrackKey,
      controlType: bc.event.type,
      controllerNumber: bc.controllerNumber,
      fromTick: bc.tick,
      toTick: null,
      fromValue: bc.event.value,
      toValue: null,
      summary: `Removed ${label} (${bc.event.value}) at tick ${bc.tick}`,
    });
  }
  for (const cc of compareControls) {
    if (usedC[cc.idx]) continue;
    const label = describeControl(cc.event.type, cc.controllerNumber);
    out.push({
      kind: 'added',
      category: 'control',
      id: `ctrl_add_${cc.event.event_id}_${cc.idx}`,
      tick: cc.tick,
      pitchMidi: null,
      trackId: cc.trackId,
      canonicalTrackKey: cc.canonicalTrackKey,
      controlType: cc.event.type,
      controllerNumber: cc.controllerNumber,
      fromTick: null,
      toTick: cc.tick,
      fromValue: null,
      toValue: cc.event.value,
      summary: `Added ${label} (${cc.event.value}) at tick ${cc.tick}`,
    });
  }

  return out;
}

function shallowJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function diffMusicScores(
  base: MusicIrScoreDocument,
  compare: MusicIrScoreDocument,
  options?: MusicDiffOptions,
): MusicDiffResult {
  const tStart = nowMs();

  const mode = options?.matchingMode ?? 'auto';
  const onsetToleranceTicks = Math.max(0, options?.onsetToleranceTicks ?? 16);
  const minOverlapRatio = Math.max(0, Math.min(1, options?.minOverlapRatio ?? 0.5));
  const offset = Math.max(0, options?.offset ?? 0);
  const limit = Math.max(1, Math.min(10_000, options?.limit ?? 500));
  const includeUnchangedItems = options?.includeUnchangedItems ?? false;
  const includeOverlay = options?.includeOverlay ?? true;
  const filterTrackId = options?.trackId;

  const unsupported: DiffUnsupportedItem[] = [];
  const ppqBase = base.ppq;
  const ppqCompare = compare.ppq;
  const ppqNormalized = ppqBase !== ppqCompare;

  if (base.schema_version !== MUSIC_IR_SCHEMA_VERSION || compare.schema_version !== MUSIC_IR_SCHEMA_VERSION) {
    unsupported.push({
      code: 'SCHEMA_VERSION_MISMATCH',
      path: 'schema_version',
      count: 1,
      message: `Expected Music IR v${MUSIC_IR_SCHEMA_VERSION}; compared ${base.schema_version} vs ${compare.schema_version}.`,
    });
  }
  if (ppqNormalized) {
    unsupported.push({
      code: 'PPQ_NORMALIZED',
      path: 'ppq',
      count: 1,
      message: `Compare PPQ (${ppqCompare}) differed from base PPQ (${ppqBase}); ticks were rescaled to ${ppqBase} via BigInt rational arithmetic for comparison.`,
    });
  }
  if (!shallowJsonEqual(base.metadata?.extra, compare.metadata?.extra)) {
    unsupported.push({
      code: 'METADATA_EXTRA_DIFF',
      path: 'metadata.extra',
      count: 1,
      message: 'Custom score metadata.extra objects differ; key-level comparison of unstructured extra JSON is not performed.',
    });
  }

  const sameLineageDetected = detectSameLineage(base, compare);
  const useIdStage = mode === 'id_first' || (mode === 'auto' && sameLineageDetected);

  // 1. Metadata (title, copyright)
  const allEntries: DiffEntry[] = [];
  let metadataChanges = 0;
  if (base.title !== compare.title) {
    metadataChanges += 1;
    allEntries.push({
      kind: 'modified',
      category: 'metadata',
      id: 'meta_title',
      tick: 0,
      pitchMidi: null,
      trackId: null,
      field: 'title',
      from: base.title,
      to: compare.title,
      summary: `Title "${base.title}" → "${compare.title}"`,
    });
  }
  const bCopy = base.metadata?.copyright ?? null;
  const cCopy = compare.metadata?.copyright ?? null;
  if (bCopy !== cCopy) {
    metadataChanges += 1;
    allEntries.push({
      kind: 'modified',
      category: 'metadata',
      id: 'meta_copyright',
      tick: 0,
      pitchMidi: null,
      trackId: null,
      field: 'copyright',
      from: bCopy,
      to: cCopy,
      summary: `Copyright updated`,
    });
  }

  // 2. Tempo / Time Signature / Key Signature maps
  const tempoChanges = diffTempo(base.tempo_map, compare.tempo_map, ppqBase, ppqCompare);
  const tsChanges = diffTimeSig(base.time_signature_map, compare.time_signature_map, ppqBase, ppqCompare);
  const ksChanges = diffKeySig(base.key_signature_map, compare.key_signature_map, ppqBase, ppqCompare);
  allEntries.push(...tempoChanges, ...tsChanges, ...ksChanges);

  // 3. Track structural matching & metadata diff
  const { pairs: trackPairs, baseToCanonical, compareToCanonical } = matchTracks(
    base.tracks,
    compare.tracks,
  );

  let tracksAdded = 0;
  let tracksRemoved = 0;
  let tracksModified = 0;
  let tracksRenamed = 0;
  let trackInstrumentChanges = 0;

  for (const tp of trackPairs) {
    if (!tp.baseTrack && tp.compareTrack) {
      tracksAdded += 1;
      allEntries.push({
        kind: 'added',
        category: 'track',
        id: `trk_add_${tp.compareTrack.track_id}`,
        tick: 0,
        pitchMidi: null,
        trackId: tp.compareTrack.track_id,
        baseTrackId: null,
        compareTrackId: tp.compareTrack.track_id,
        name: tp.compareTrack.name,
        summary: `Added track "${tp.compareTrack.name}" (${tp.compareTrack.notes.length} notes)`,
      });
    } else if (tp.baseTrack && !tp.compareTrack) {
      tracksRemoved += 1;
      allEntries.push({
        kind: 'removed',
        category: 'track',
        id: `trk_rem_${tp.baseTrack.track_id}`,
        tick: 0,
        pitchMidi: null,
        trackId: tp.baseTrack.track_id,
        baseTrackId: tp.baseTrack.track_id,
        compareTrackId: null,
        name: tp.baseTrack.name,
        summary: `Removed track "${tp.baseTrack.name}" (${tp.baseTrack.notes.length} notes)`,
      });
    } else if (tp.baseTrack && tp.compareTrack) {
      const bt = tp.baseTrack;
      const ct = tp.compareTrack;
      const changes: NonNullable<DiffTrackChange['changes']> extends readonly (infer U)[] ? U[] : never = [];
      if (bt.name !== ct.name) {
        changes.push({ field: 'name', from: bt.name, to: ct.name });
        tracksRenamed += 1;
      }
      if (bt.instrument_type !== ct.instrument_type) {
        changes.push({ field: 'instrument_type', from: bt.instrument_type, to: ct.instrument_type });
        trackInstrumentChanges += 1;
      }
      if (bt.instrument_program !== ct.instrument_program) {
        changes.push({ field: 'instrument_program', from: bt.instrument_program, to: ct.instrument_program });
        if (bt.instrument_type === ct.instrument_type) trackInstrumentChanges += 1;
      }
      if (bt.channel !== ct.channel) changes.push({ field: 'channel', from: bt.channel, to: ct.channel });
      if (bt.volume !== ct.volume) changes.push({ field: 'volume', from: bt.volume, to: ct.volume });
      if (bt.pan !== ct.pan) changes.push({ field: 'pan', from: bt.pan, to: ct.pan });
      if (bt.mute !== ct.mute) changes.push({ field: 'mute', from: bt.mute, to: ct.mute });
      if (bt.solo !== ct.solo) changes.push({ field: 'solo', from: bt.solo, to: ct.solo });
      if (changes.length > 0) {
        tracksModified += 1;
        allEntries.push({
          kind: 'modified',
          category: 'track',
          id: `trk_mod_${ct.track_id}`,
          tick: 0,
          pitchMidi: null,
          trackId: ct.track_id,
          baseTrackId: bt.track_id,
          compareTrackId: ct.track_id,
          name: ct.name,
          changes,
          summary: `Track "${ct.name}": ${changes.map((c) => `${c.field} ${String(c.from)} → ${String(c.to)}`).join(', ')}`,
        });
      }
    }
  }

  // 4. Index notes & run multi-stage deterministic matching
  const baseNotes: IndexedNoteInternal[] = [];
  for (const trk of base.tracks) {
    const canon = baseToCanonical.get(trk.track_id) ?? trk.track_id;
    for (const note of trk.notes) {
      baseNotes.push({
        index: baseNotes.length,
        trackId: trk.track_id,
        canonicalTrackKey: canon,
        note,
        onsetTicks: note.onset_ticks,
        durationTicks: note.duration_ticks,
        endTicks: note.onset_ticks + note.duration_ticks,
      });
    }
  }

  const compareNotes: IndexedNoteInternal[] = [];
  for (const trk of compare.tracks) {
    const canon = compareToCanonical.get(trk.track_id) ?? trk.track_id;
    for (const note of trk.notes) {
      const onset = scaleTickToBase(note.onset_ticks, ppqCompare, ppqBase);
      const endRaw = scaleTickToBase(note.onset_ticks + note.duration_ticks, ppqCompare, ppqBase);
      const dur = Math.max(1, endRaw - onset);
      compareNotes.push({
        index: compareNotes.length,
        trackId: trk.track_id,
        canonicalTrackKey: canon,
        note,
        onsetTicks: onset,
        durationTicks: dur,
        endTicks: onset + dur,
      });
    }
  }

  const matchOutcome = matchNotes({
    baseNotes,
    compareNotes,
    mode,
    sameLineageDetected,
    onsetToleranceTicks,
    minOverlapRatio,
    allowCrossTrack: base.tracks.length > 1 || compare.tracks.length > 1,
  });

  let notesModified = 0;
  let notesUnchanged = 0;
  let pitchChanges = 0;
  let onsetChanges = 0;
  let durationChanges = 0;
  let velocityChanges = 0;
  let releaseVelocityChanges = 0;
  let noteTrackChanges = 0;
  let noteNotationHintDiffs = 0;
  let noteMetaDiffs = 0;

  const unchangedItems: DiffNoteUnchanged[] = [];
  const overlayNotes: DiffOverlayNote[] = [];

  for (const pair of matchOutcome.pairs) {
    const bn = pair.base;
    const cn = pair.compare;
    const changedFields: NoteChangedField[] = [];
    const parts: string[] = [];

    const trackChanged =
      pair.method === 'note_id'
        ? bn.canonicalTrackKey !== cn.canonicalTrackKey || bn.trackId !== cn.trackId
        : bn.canonicalTrackKey !== cn.canonicalTrackKey;
    if (trackChanged) {
      changedFields.push('track');
      noteTrackChanges += 1;
      parts.push(`track ${bn.trackId} → ${cn.trackId}`);
    }
    if (bn.note.pitch_midi !== cn.note.pitch_midi) {
      changedFields.push('pitch');
      pitchChanges += 1;
      parts.push(`pitch ${formatMidiPitch(bn.note.pitch_midi)} → ${formatMidiPitch(cn.note.pitch_midi)}`);
    }
    if (bn.onsetTicks !== cn.onsetTicks) {
      changedFields.push('onset');
      onsetChanges += 1;
      parts.push(`onset ${bn.onsetTicks} → ${cn.onsetTicks}`);
    }
    if (bn.durationTicks !== cn.durationTicks) {
      changedFields.push('duration');
      durationChanges += 1;
      parts.push(`dur ${bn.durationTicks} → ${cn.durationTicks}`);
    }
    if (bn.note.velocity !== cn.note.velocity) {
      changedFields.push('velocity');
      velocityChanges += 1;
      parts.push(`vel ${bn.note.velocity ?? 'null'} → ${cn.note.velocity ?? 'null'}`);
    }
    if (bn.note.release_velocity !== cn.note.release_velocity) {
      changedFields.push('release_velocity');
      releaseVelocityChanges += 1;
      parts.push(`rel ${bn.note.release_velocity ?? 'null'} → ${cn.note.release_velocity ?? 'null'}`);
    }

    if (
      bn.note.hand !== cn.note.hand ||
      bn.note.staff !== cn.note.staff ||
      bn.note.voice !== cn.note.voice ||
      !shallowJsonEqual(bn.note.articulations, cn.note.articulations)
    ) {
      noteNotationHintDiffs += 1;
    }
    if (!shallowJsonEqual(bn.note.metadata, cn.note.metadata)) {
      noteMetaDiffs += 1;
    }

    if (changedFields.length === 0) {
      notesUnchanged += 1;
      if (includeUnchangedItems && unchangedItems.length < offset + limit) {
        unchangedItems.push({
          baseNoteId: bn.note.note_id,
          compareNoteId: cn.note.note_id,
          trackId: cn.trackId,
          pitchMidi: cn.note.pitch_midi,
          onsetTicks: cn.onsetTicks,
          durationTicks: cn.durationTicks,
          matchMethod: pair.method,
          matchConfidence: pair.confidence,
        });
      }
      continue;
    }

    notesModified += 1;
    const id = `note_mod_${bn.index}_${cn.index}`;
    const entry: DiffNoteModified = {
      kind: 'modified',
      category: 'note',
      id,
      trackId: cn.trackId,
      baseTrackId: bn.trackId,
      canonicalTrackKey: cn.canonicalTrackKey,
      tick: cn.onsetTicks,
      pitchMidi: cn.note.pitch_midi,
      baseNote: {
        noteId: bn.note.note_id,
        trackId: bn.trackId,
        pitchMidi: bn.note.pitch_midi,
        onsetTicks: bn.onsetTicks,
        durationTicks: bn.durationTicks,
        velocity: bn.note.velocity,
        releaseVelocity: bn.note.release_velocity,
      },
      compareNote: {
        noteId: cn.note.note_id,
        trackId: cn.trackId,
        pitchMidi: cn.note.pitch_midi,
        onsetTicks: cn.onsetTicks,
        durationTicks: cn.durationTicks,
        velocity: cn.note.velocity,
        releaseVelocity: cn.note.release_velocity,
      },
      changedFields,
      matchMethod: pair.method,
      matchConfidence: pair.confidence,
      summary: `${formatMidiPitch(cn.note.pitch_midi)}: ${parts.join(', ')}`,
    };
    allEntries.push(entry);

    if (includeOverlay) {
      overlayNotes.push({
        id,
        kind: 'modified',
        trackId: cn.trackId,
        baseTrackId: bn.trackId,
        minStartTick: Math.min(bn.onsetTicks, cn.onsetTicks),
        maxEndTick: Math.max(bn.endTicks, cn.endTicks),
        pitchMidi: cn.note.pitch_midi,
        onsetTicks: cn.onsetTicks,
        durationTicks: cn.durationTicks,
        basePitchMidi: bn.note.pitch_midi,
        baseOnsetTicks: bn.onsetTicks,
        baseDurationTicks: bn.durationTicks,
        changedFields,
      });
    }
  }

  for (const bn of matchOutcome.unmatchedBase) {
    const id = `note_rem_${bn.index}`;
    const entry: DiffNoteRemoved = {
      kind: 'removed',
      category: 'note',
      id,
      trackId: bn.trackId,
      canonicalTrackKey: bn.canonicalTrackKey,
      tick: bn.onsetTicks,
      pitchMidi: bn.note.pitch_midi,
      note: {
        noteId: bn.note.note_id,
        trackId: bn.trackId,
        pitchMidi: bn.note.pitch_midi,
        onsetTicks: bn.onsetTicks,
        durationTicks: bn.durationTicks,
        velocity: bn.note.velocity,
        releaseVelocity: bn.note.release_velocity,
      },
      summary: `Removed ${formatMidiPitch(bn.note.pitch_midi)} at tick ${bn.onsetTicks} (dur ${bn.durationTicks})`,
    };
    allEntries.push(entry);
    if (includeOverlay) {
      overlayNotes.push({
        id,
        kind: 'removed',
        trackId: bn.trackId,
        baseTrackId: bn.trackId,
        minStartTick: bn.onsetTicks,
        maxEndTick: bn.endTicks,
        pitchMidi: bn.note.pitch_midi,
        onsetTicks: bn.onsetTicks,
        durationTicks: bn.durationTicks,
        basePitchMidi: bn.note.pitch_midi,
        baseOnsetTicks: bn.onsetTicks,
        baseDurationTicks: bn.durationTicks,
      });
    }
  }

  for (const cn of matchOutcome.unmatchedCompare) {
    const id = `note_add_${cn.index}`;
    const entry: DiffNoteAdded = {
      kind: 'added',
      category: 'note',
      id,
      trackId: cn.trackId,
      canonicalTrackKey: cn.canonicalTrackKey,
      tick: cn.onsetTicks,
      pitchMidi: cn.note.pitch_midi,
      note: {
        noteId: cn.note.note_id,
        trackId: cn.trackId,
        pitchMidi: cn.note.pitch_midi,
        onsetTicks: cn.onsetTicks,
        durationTicks: cn.durationTicks,
        velocity: cn.note.velocity,
        releaseVelocity: cn.note.release_velocity,
      },
      summary: `Added ${formatMidiPitch(cn.note.pitch_midi)} at tick ${cn.onsetTicks} (dur ${cn.durationTicks})`,
    };
    allEntries.push(entry);
    if (includeOverlay) {
      overlayNotes.push({
        id,
        kind: 'added',
        trackId: cn.trackId,
        baseTrackId: cn.trackId,
        minStartTick: cn.onsetTicks,
        maxEndTick: cn.endTicks,
        pitchMidi: cn.note.pitch_midi,
        onsetTicks: cn.onsetTicks,
        durationTicks: cn.durationTicks,
        basePitchMidi: null,
        baseOnsetTicks: null,
        baseDurationTicks: null,
      });
    }
  }

  if (noteNotationHintDiffs > 0) {
    unsupported.push({
      code: 'NOTE_NOTATION_HINT_DIFF',
      path: 'tracks[].notes[].{hand,staff,voice,articulations}',
      count: noteNotationHintDiffs,
      message: `${noteNotationHintDiffs} matched note(s) differ in optional notation hints (hand/staff/voice/articulations).`,
    });
  }
  if (noteMetaDiffs > 0) {
    unsupported.push({
      code: 'NOTE_METADATA_DIFF',
      path: 'tracks[].notes[].metadata',
      count: noteMetaDiffs,
      message: `${noteMetaDiffs} matched note(s) differ in custom metadata objects.`,
    });
  }

  // 5. Control events (CC64, CC7, CC11, midi_cc, pitch_bend)
  const baseControls: IndexedCtrl[] = [];
  for (const trk of base.tracks) {
    const canon = baseToCanonical.get(trk.track_id) ?? trk.track_id;
    for (const ev of trk.control_events) {
      baseControls.push({
        idx: baseControls.length,
        event: ev,
        trackId: trk.track_id,
        canonicalTrackKey: canon,
        tick: ev.tick,
        controllerNumber: normalizedControllerNum(ev),
      });
    }
  }
  const compareControls: IndexedCtrl[] = [];
  for (const trk of compare.tracks) {
    const canon = compareToCanonical.get(trk.track_id) ?? trk.track_id;
    for (const ev of trk.control_events) {
      compareControls.push({
        idx: compareControls.length,
        event: ev,
        trackId: trk.track_id,
        canonicalTrackKey: canon,
        tick: scaleTickToBase(ev.tick, ppqCompare, ppqBase),
        controllerNumber: normalizedControllerNum(ev),
      });
    }
  }

  const controlChanges = diffControlEvents(baseControls, compareControls, useIdStage);
  let controlEventsAdded = 0;
  let controlEventsRemoved = 0;
  let controlEventsModified = 0;
  let cc64Changes = 0;
  for (const cc of controlChanges) {
    if (cc.kind === 'added') controlEventsAdded += 1;
    else if (cc.kind === 'removed') controlEventsRemoved += 1;
    else controlEventsModified += 1;
    if (cc.controlType === 'sustain_pedal' || cc.controllerNumber === 64) {
      cc64Changes += 1;
    }
  }
  allEntries.push(...controlChanges);

  // 6. Optional track filter & deterministic sort
  const filteredEntries = filterTrackId
    ? allEntries.filter((e) => e.trackId === null || e.trackId === filterTrackId || ('baseTrackId' in e && e.baseTrackId === filterTrackId))
    : allEntries;

  const catOrder: Record<DiffEntry['category'], number> = {
    metadata: 0,
    track: 1,
    tempo: 2,
    time_signature: 3,
    key_signature: 4,
    control: 5,
    note: 6,
  };
  const kindOrder: Record<DiffEntry['kind'], number> = { removed: 0, modified: 1, added: 2 };

  filteredEntries.sort(
    (a, b) =>
      a.tick - b.tick ||
      catOrder[a.category] - catOrder[b.category] ||
      (a.pitchMidi ?? -1) - (b.pitchMidi ?? -1) ||
      kindOrder[a.kind] - kindOrder[b.kind] ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  const addedAll = filteredEntries.filter((e) => e.kind === 'added');
  const removedAll = filteredEntries.filter((e) => e.kind === 'removed');
  const modifiedAll = filteredEntries.filter((e) => e.kind === 'modified');

  // 7. Build O(log M + K) viewport-culled overlay index
  overlayNotes.sort(
    (a, b) =>
      a.minStartTick - b.minStartTick ||
      a.pitchMidi - b.pitchMidi ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const prefixMaxEnd = new Array<number>(overlayNotes.length);
  let runningMax = 0;
  for (let i = 0; i < overlayNotes.length; i += 1) {
    const end = overlayNotes[i]!.maxEndTick;
    if (end > runningMax) runningMax = end;
    prefixMaxEnd[i] = runningMax;
  }

  const totalChanges = allEntries.length;
  const summary: MusicDiffSummary = {
    hasChanges: totalChanges > 0,
    totalChanges,
    notesAdded: matchOutcome.unmatchedCompare.length,
    notesRemoved: matchOutcome.unmatchedBase.length,
    notesModified,
    notesUnchanged,
    pitchChanges,
    onsetChanges,
    durationChanges,
    velocityChanges,
    releaseVelocityChanges,
    noteTrackChanges,
    tracksAdded,
    tracksRemoved,
    tracksModified,
    tracksRenamed,
    trackInstrumentChanges,
    tempoChanges: tempoChanges.length,
    timeSignatureChanges: tsChanges.length,
    keySignatureChanges: ksChanges.length,
    controlEventsAdded,
    controlEventsRemoved,
    controlEventsModified,
    cc64Changes,
    metadataChanges,
    unsupportedCount: unsupported.length,
  };

  return {
    baseRevisionId: base.revision_id,
    compareRevisionId: compare.revision_id,
    ppq: ppqBase,
    summary,
    added: paginate(addedAll, offset, limit),
    removed: paginate(removedAll, offset, limit),
    modified: paginate(modifiedAll, offset, limit),
    unchanged: {
      items: includeUnchangedItems ? unchangedItems.slice(offset, offset + limit) : [],
      totalCount: notesUnchanged,
      offset,
      limit,
      hasMore: includeUnchangedItems ? offset + limit < notesUnchanged : notesUnchanged > 0,
      truncated: !includeUnchangedItems && notesUnchanged > 0,
    },
    unsupported,
    changes: paginate(filteredEntries, offset, limit),
    matchingDiagnostics: {
      mode,
      sameLineageDetected,
      ppqBase,
      ppqCompare,
      ppqNormalized,
      onsetToleranceTicks,
      matchedById: matchOutcome.counts.matchedById,
      matchedExactMusical: matchOutcome.counts.matchedExactMusical,
      matchedSameOnset: matchOutcome.counts.matchedSameOnset,
      matchedTolerant: matchOutcome.counts.matchedTolerant,
      matchedCrossTrack: matchOutcome.counts.matchedCrossTrack,
      lowConfidenceMatches: matchOutcome.counts.lowConfidenceMatches,
      unmatchedBase: matchOutcome.unmatchedBase.length,
      unmatchedCompare: matchOutcome.unmatchedCompare.length,
      trackMappings: trackPairs.map((tp) => ({
        canonicalKey: tp.canonicalKey,
        baseTrackId: tp.baseTrack?.track_id ?? null,
        compareTrackId: tp.compareTrack?.track_id ?? null,
        method: tp.method,
      })),
    },
    overlay: {
      notes: overlayNotes,
      prefixMaxEnd,
      totalChangedNotes: overlayNotes.length,
    },
    durationMs: nowMs() - tStart,
  };
}

/**
 * Queries ONLY changed overlay notes intersecting `[startTick, endTick]` in `O(log M + K)` time,
 * capping output at `maxItems` so Canvas 2D never attempts to draw 40,000 rects at once.
 */
export function queryDiffOverlayNotes(
  overlay: DiffOverlayIndex,
  startTick: number,
  endTick: number,
  options?: { readonly trackId?: string | null; readonly maxItems?: number },
): { readonly items: readonly DiffOverlayNote[]; readonly truncated: boolean } {
  const notes = overlay.notes;
  const prefix = overlay.prefixMaxEnd;
  if (notes.length === 0 || endTick < startTick) {
    return { items: [], truncated: false };
  }

  // Binary search for rightmost index where notes[i].minStartTick <= endTick
  let lo = 0;
  let hi = notes.length - 1;
  let right = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (notes[mid]!.minStartTick <= endTick) {
      right = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (right < 0) return { items: [], truncated: false };

  const trackId = options?.trackId ?? null;
  const maxItems = Math.max(1, options?.maxItems ?? 2_000);
  const items: DiffOverlayNote[] = [];
  let truncated = false;

  for (let i = right; i >= 0; i -= 1) {
    if ((prefix[i] ?? 0) < startTick) break;
    const n = notes[i]!;
    if (n.maxEndTick < startTick) continue;
    if (trackId && n.trackId !== trackId && n.baseTrackId !== trackId) continue;
    if (items.length >= maxItems) {
      truncated = true;
      break;
    }
    items.push(n);
  }
  items.reverse();
  return { items, truncated };
}

/**
 * Generates a strictly factual, non-fabricated human-readable revision description from a real diff.
 */
export function computeDiffSummaryText(summary: MusicDiffSummary, maxLength = 200): string {
  if (!summary.hasChanges) return 'No musical changes';
  const parts: string[] = [];
  if (summary.notesAdded > 0) parts.push(`Added ${summary.notesAdded} note${summary.notesAdded === 1 ? '' : 's'}`);
  if (summary.notesRemoved > 0) parts.push(`removed ${summary.notesRemoved} note${summary.notesRemoved === 1 ? '' : 's'}`);
  if (summary.pitchChanges > 0) parts.push(`changed pitch (${summary.pitchChanges})`);
  if (summary.onsetChanges > 0) parts.push(`moved timing (${summary.onsetChanges})`);
  if (summary.durationChanges > 0) parts.push(`resized duration (${summary.durationChanges})`);
  if (summary.velocityChanges > 0) parts.push(`updated velocity (${summary.velocityChanges})`);
  if (summary.releaseVelocityChanges > 0) parts.push(`updated release velocity (${summary.releaseVelocityChanges})`);
  if (summary.noteTrackChanges > 0) parts.push(`moved tracks (${summary.noteTrackChanges})`);
  if (summary.tracksAdded > 0) parts.push(`added ${summary.tracksAdded} track${summary.tracksAdded === 1 ? '' : 's'}`);
  if (summary.tracksRemoved > 0) parts.push(`removed ${summary.tracksRemoved} track${summary.tracksRemoved === 1 ? '' : 's'}`);
  if (summary.tracksRenamed > 0) parts.push(`renamed track (${summary.tracksRenamed})`);
  if (summary.trackInstrumentChanges > 0) parts.push(`changed instrument (${summary.trackInstrumentChanges})`);
  if (summary.tempoChanges > 0) parts.push(`changed tempo (${summary.tempoChanges})`);
  if (summary.timeSignatureChanges > 0) parts.push(`changed time signature (${summary.timeSignatureChanges})`);
  if (summary.keySignatureChanges > 0) parts.push(`changed key signature (${summary.keySignatureChanges})`);
  if (summary.cc64Changes > 0) parts.push(`updated CC64 (${summary.cc64Changes})`);
  const otherCc =
    summary.controlEventsAdded + summary.controlEventsRemoved + summary.controlEventsModified - summary.cc64Changes;
  if (otherCc > 0) parts.push(`updated controls (${otherCc})`);
  if (summary.metadataChanges > 0) parts.push(`updated metadata (${summary.metadataChanges})`);
  if (parts.length === 0) return `Updated score (${summary.totalChanges} changes)`;
  const raw = parts.join(', ');
  const capitalized = raw.charAt(0).toUpperCase() + raw.slice(1);
  return capitalized.length > maxLength ? `${capitalized.slice(0, maxLength - 1)}…` : capitalized;
}
