/**
 * Deterministic multi-stage track & note matching for `@mis/music-diff`.
 *
 * Matching stages:
 *  1. `note_id` (ONLY when `sameLineage` is true or `mode === 'id_first'`, so recycled positional
 *     IDs across separate MIDI imports like `t0_n0` are never mis-paired).
 *  2. `exact_musical` — O(N) bucketed FIFO match on `(canonicalTrack, pitch, onset, duration, vel, relVel)`.
 *  3. `same_onset_musical` — O(N) bucketed match on `(canonicalTrack, pitch, onset)` using exact
 *     min-cost assignment for `k <= 6` overlapping same-pitch notes (and sorted greedy for larger buckets).
 *  4. `tolerant_musical` — strictly conservative bounded match (`|Δonset| <= onsetToleranceTicks`,
 *     default `16` ticks) requiring same track, same pitch, and `durationEqual || overlapRatio >= 0.5`.
 *     Never matches a note at tick 0 with a distant note at tick 480!
 *  5. `cross_track_exact` — exact `(pitch, onset, duration, vel)` match across tracks when IDs differ.
 */

import type { MusicIrScoreDocument, MusicIrTrack } from '@mis/music-ir';
import type {
  IndexedNoteInternal,
  NoteMatchMethod,
  NoteMatchingMode,
  TrackPairInternal,
} from './types.js';

export interface MatchedNotePair {
  readonly base: IndexedNoteInternal;
  readonly compare: IndexedNoteInternal;
  readonly method: NoteMatchMethod;
  readonly confidence: number;
}

export interface NoteMatchOutcome {
  readonly sameLineageDetected: boolean;
  readonly pairs: readonly MatchedNotePair[];
  readonly unmatchedBase: readonly IndexedNoteInternal[];
  readonly unmatchedCompare: readonly IndexedNoteInternal[];
  readonly counts: {
    readonly matchedById: number;
    readonly matchedExactMusical: number;
    readonly matchedSameOnset: number;
    readonly matchedTolerant: number;
    readonly matchedCrossTrack: number;
    readonly lowConfidenceMatches: number;
  };
}

export function scaleTickToBase(tick: number, srcPpq: number, dstPpq: number): number {
  if (srcPpq === dstPpq) return tick;
  const s = BigInt(srcPpq);
  const d = BigInt(dstPpq);
  return Number((BigInt(tick) * d + s / 2n) / s);
}

/**
 * Determines whether two Music IR documents share stable `note_id` lineage.
 * Separate MIDI/MusicXML imports regenerate positional IDs (`t0_n0`, `t0_n1`, ...),
 * so matching blindly by ID across distinct imports produces false mismatches when a single
 * earlier note is inserted or removed.
 */
export function detectSameLineage(base: MusicIrScoreDocument, compare: MusicIrScoreDocument): boolean {
  const bProv = base.source_provenance;
  const cProv = compare.source_provenance;
  const bImported = bProv?.source_type === 'MIDI_IMPORT' || bProv?.source_type === 'MUSICXML_IMPORT';
  const cImported = cProv?.source_type === 'MIDI_IMPORT' || cProv?.source_type === 'MUSICXML_IMPORT';

  if (!bImported && !cImported) return true;
  if (bImported !== cImported) return false;
  // Both imported: same lineage ONLY if they originate from the exact same conversion timestamp
  return (
    typeof bProv?.converted_at === 'string' &&
    bProv.converted_at.length > 0 &&
    bProv.converted_at === cProv?.converted_at &&
    bProv.source_type === cProv?.source_type
  );
}

export function matchTracks(
  baseTracks: readonly MusicIrTrack[],
  compareTracks: readonly MusicIrTrack[],
): {
  readonly pairs: readonly TrackPairInternal[];
  readonly baseToCanonical: ReadonlyMap<string, string>;
  readonly compareToCanonical: ReadonlyMap<string, string>;
} {
  const pairs: TrackPairInternal[] = [];
  const baseToCanonical = new Map<string, string>();
  const compareToCanonical = new Map<string, string>();
  const usedBase = new Set<string>();
  const usedCompare = new Set<string>();

  const compareById = new Map<string, MusicIrTrack>(compareTracks.map((t) => [t.track_id, t]));

  // 1. Exact track_id match
  for (const bt of baseTracks) {
    const ct = compareById.get(bt.track_id);
    if (ct && !usedCompare.has(ct.track_id)) {
      usedBase.add(bt.track_id);
      usedCompare.add(ct.track_id);
      const key = bt.track_id;
      baseToCanonical.set(bt.track_id, key);
      compareToCanonical.set(ct.track_id, key);
      pairs.push({ canonicalKey: key, baseTrack: bt, compareTrack: ct, method: 'track_id' });
    }
  }

  // 2. Unmatched tracks matched by (channel, instrument_program, ascending index)
  const remBase = baseTracks.filter((t) => !usedBase.has(t.track_id));
  const remCompare = compareTracks.filter((t) => !usedCompare.has(t.track_id));

  if (remBase.length > 0 && remCompare.length > 0) {
    const compBuckets = new Map<string, MusicIrTrack[]>();
    for (const ct of remCompare) {
      const k = `${ct.channel}:${ct.instrument_program}`;
      let list = compBuckets.get(k);
      if (!list) {
        list = [];
        compBuckets.set(k, list);
      }
      list.push(ct);
    }

    for (const bt of remBase) {
      const k = `${bt.channel}:${bt.instrument_program}`;
      const list = compBuckets.get(k);
      const ct = list && list.length > 0 ? list.shift() : undefined;
      if (ct) {
        usedBase.add(bt.track_id);
        usedCompare.add(ct.track_id);
        const key = ct.track_id;
        baseToCanonical.set(bt.track_id, key);
        compareToCanonical.set(ct.track_id, key);
        pairs.push({
          canonicalKey: key,
          baseTrack: bt,
          compareTrack: ct,
          method: 'channel_program_index',
        });
      }
    }
  }

  // 3. Remaining unmatched tracks (added/removed)
  for (const bt of baseTracks) {
    if (!usedBase.has(bt.track_id)) {
      const key = `base:${bt.track_id}`;
      baseToCanonical.set(bt.track_id, key);
      pairs.push({ canonicalKey: key, baseTrack: bt, compareTrack: null, method: 'unmatched_base' });
    }
  }
  for (const ct of compareTracks) {
    if (!usedCompare.has(ct.track_id)) {
      const key = `cmp:${ct.track_id}`;
      compareToCanonical.set(ct.track_id, key);
      pairs.push({ canonicalKey: key, baseTrack: null, compareTrack: ct, method: 'unmatched_compare' });
    }
  }

  return { pairs, baseToCanonical, compareToCanonical };
}

function sameOnsetCost(a: IndexedNoteInternal, b: IndexedNoteInternal): number {
  const maxDur = Math.max(1, a.durationTicks, b.durationTicks);
  const durDiff = Math.abs(a.durationTicks - b.durationTicks) / maxDur;
  const aVel = a.note.velocity;
  const bVel = b.note.velocity;
  const velDiff = aVel === bVel ? 0 : aVel === null || bVel === null ? 0.25 : Math.abs(aVel - bVel) / 127;
  const aRel = a.note.release_velocity;
  const bRel = b.note.release_velocity;
  const relDiff = aRel === bRel ? 0 : aRel === null || bRel === null ? 0.1 : Math.abs(aRel - bRel) / 127;
  return durDiff * 2.0 + velDiff * 0.8 + relDiff * 0.2;
}

/**
 * Exact minimum-cost 1-to-1 matching for small overlapping buckets (`k <= 6`).
 */
function solveSmallBipartite(
  left: readonly IndexedNoteInternal[],
  right: readonly IndexedNoteInternal[],
  costFn: (a: IndexedNoteInternal, b: IndexedNoteInternal) => number,
): Array<[IndexedNoteInternal, IndexedNoteInternal, number]> {
  const n = left.length;
  const m = right.length;
  const swapped = n > m;
  const rows = swapped ? right : left;
  const cols = swapped ? left : right;
  const rLen = rows.length;
  const cLen = cols.length;

  const matrix: number[][] = [];
  for (let i = 0; i < rLen; i += 1) {
    const row: number[] = [];
    for (let j = 0; j < cLen; j += 1) {
      const a = swapped ? cols[j]! : rows[i]!;
      const b = swapped ? rows[i]! : cols[j]!;
      row.push(costFn(a, b));
    }
    matrix.push(row);
  }

  let bestCost = Infinity;
  let bestAssign: number[] = [];
  const used = new Uint8Array(cLen);
  const current = new Array<number>(rLen).fill(-1);

  const dfs = (r: number, acc: number): void => {
    if (acc >= bestCost) return;
    if (r === rLen) {
      bestCost = acc;
      bestAssign = [...current];
      return;
    }
    const row = matrix[r]!;
    for (let c = 0; c < cLen; c += 1) {
      if (used[c]) continue;
      used[c] = 1;
      current[r] = c;
      dfs(r + 1, acc + (row[c] ?? 0));
      used[c] = 0;
    }
  };
  dfs(0, 0);

  const result: Array<[IndexedNoteInternal, IndexedNoteInternal, number]> = [];
  for (let r = 0; r < rLen; r += 1) {
    const c = bestAssign[r]!;
    if (c < 0) continue;
    const cost = matrix[r]![c]!;
    if (swapped) {
      result.push([cols[c]!, rows[r]!, cost]);
    } else {
      result.push([rows[r]!, cols[c]!, cost]);
    }
  }
  return result;
}

export function matchNotes(params: {
  readonly baseNotes: readonly IndexedNoteInternal[];
  readonly compareNotes: readonly IndexedNoteInternal[];
  readonly mode: NoteMatchingMode;
  readonly sameLineageDetected: boolean;
  readonly onsetToleranceTicks: number;
  readonly minOverlapRatio: number;
  readonly allowCrossTrack: boolean;
}): NoteMatchOutcome {
  const {
    baseNotes,
    compareNotes,
    mode,
    sameLineageDetected,
    onsetToleranceTicks,
    minOverlapRatio,
    allowCrossTrack,
  } = params;

  const usedBase = new Uint8Array(baseNotes.length);
  const usedCompare = new Uint8Array(compareNotes.length);
  const pairs: MatchedNotePair[] = [];

  let matchedById = 0;
  let matchedExactMusical = 0;
  let matchedSameOnset = 0;
  let matchedTolerant = 0;
  let matchedCrossTrack = 0;
  let lowConfidenceMatches = 0;

  // Stage 1: Exact note_id match (same lineage or explicit id_first)
  const runIdStage = mode === 'id_first' || (mode === 'auto' && sameLineageDetected);
  if (runIdStage) {
    const compareById = new Map<string, IndexedNoteInternal>();
    for (const cn of compareNotes) {
      compareById.set(cn.note.note_id, cn);
    }
    for (const bn of baseNotes) {
      const cn = compareById.get(bn.note.note_id);
      if (cn && !usedCompare[cn.index]) {
        usedBase[bn.index] = 1;
        usedCompare[cn.index] = 1;
        pairs.push({ base: bn, compare: cn, method: 'note_id', confidence: 1.0 });
        matchedById += 1;
      }
    }
  }

  // Stage 2: Exact musical signature match (O(N), FIFO within identical overlapping notes)
  const exactMap = new Map<string, IndexedNoteInternal[]>();
  const exactCursor = new Map<string, number>();
  for (const cn of compareNotes) {
    if (usedCompare[cn.index]) continue;
    const key = `${cn.canonicalTrackKey}\0${cn.note.pitch_midi}\0${cn.onsetTicks}\0${cn.durationTicks}\0${cn.note.velocity ?? 'n'}\0${cn.note.release_velocity ?? 'n'}`;
    let list = exactMap.get(key);
    if (!list) {
      list = [];
      exactMap.set(key, list);
    }
    list.push(cn);
  }
  for (const bn of baseNotes) {
    if (usedBase[bn.index]) continue;
    const key = `${bn.canonicalTrackKey}\0${bn.note.pitch_midi}\0${bn.onsetTicks}\0${bn.durationTicks}\0${bn.note.velocity ?? 'n'}\0${bn.note.release_velocity ?? 'n'}`;
    const list = exactMap.get(key);
    if (!list) continue;
    const cur = exactCursor.get(key) ?? 0;
    if (cur < list.length) {
      const cn = list[cur]!;
      exactCursor.set(key, cur + 1);
      usedBase[bn.index] = 1;
      usedCompare[cn.index] = 1;
      pairs.push({ base: bn, compare: cn, method: 'exact_musical', confidence: 0.99 });
      matchedExactMusical += 1;
    }
  }

  // Stage 3: Same (canonicalTrack, pitch, onset) — velocity/duration/release_velocity edits
  const baseOnsetMap = new Map<string, IndexedNoteInternal[]>();
  const compOnsetMap = new Map<string, IndexedNoteInternal[]>();
  for (const bn of baseNotes) {
    if (usedBase[bn.index]) continue;
    const key = `${bn.canonicalTrackKey}\0${bn.note.pitch_midi}\0${bn.onsetTicks}`;
    let list = baseOnsetMap.get(key);
    if (!list) {
      list = [];
      baseOnsetMap.set(key, list);
    }
    list.push(bn);
  }
  for (const cn of compareNotes) {
    if (usedCompare[cn.index]) continue;
    const key = `${cn.canonicalTrackKey}\0${cn.note.pitch_midi}\0${cn.onsetTicks}`;
    if (!baseOnsetMap.has(key)) continue;
    let list = compOnsetMap.get(key);
    if (!list) {
      list = [];
      compOnsetMap.set(key, list);
    }
    list.push(cn);
  }

  for (const [key, bList] of baseOnsetMap.entries()) {
    const cList = compOnsetMap.get(key);
    if (!cList || cList.length === 0) continue;
    if (bList.length === 1 && cList.length === 1) {
      const bn = bList[0]!;
      const cn = cList[0]!;
      usedBase[bn.index] = 1;
      usedCompare[cn.index] = 1;
      pairs.push({ base: bn, compare: cn, method: 'same_onset_musical', confidence: 0.94 });
      matchedSameOnset += 1;
    } else if (Math.max(bList.length, cList.length) <= 6) {
      const assigned = solveSmallBipartite(bList, cList, sameOnsetCost);
      for (const [bn, cn, cost] of assigned) {
        usedBase[bn.index] = 1;
        usedCompare[cn.index] = 1;
        const conf = Number(Math.max(0.75, 0.94 - Math.min(0.19, cost * 0.08)).toFixed(2));
        pairs.push({ base: bn, compare: cn, method: 'same_onset_musical', confidence: conf });
        matchedSameOnset += 1;
      }
    } else {
      // Deterministic sorted greedy pairing by (duration, velocity)
      const bs = [...bList].sort((a, b) => a.durationTicks - b.durationTicks || a.index - b.index);
      const cs = [...cList].sort((a, b) => a.durationTicks - b.durationTicks || a.index - b.index);
      const count = Math.min(bs.length, cs.length);
      for (let i = 0; i < count; i += 1) {
        const bn = bs[i]!;
        const cn = cs[i]!;
        usedBase[bn.index] = 1;
        usedCompare[cn.index] = 1;
        pairs.push({ base: bn, compare: cn, method: 'same_onset_musical', confidence: 0.85 });
        matchedSameOnset += 1;
      }
    }
  }

  // Stage 4: Strictly conservative bounded-tolerance onset match (PPQ rounding / tiny jitter only)
  if (onsetToleranceTicks > 0) {
    const bPitchMap = new Map<string, IndexedNoteInternal[]>();
    const cPitchMap = new Map<string, IndexedNoteInternal[]>();
    for (const bn of baseNotes) {
      if (usedBase[bn.index]) continue;
      const key = `${bn.canonicalTrackKey}\0${bn.note.pitch_midi}`;
      let list = bPitchMap.get(key);
      if (!list) {
        list = [];
        bPitchMap.set(key, list);
      }
      list.push(bn);
    }
    for (const cn of compareNotes) {
      if (usedCompare[cn.index]) continue;
      const key = `${cn.canonicalTrackKey}\0${cn.note.pitch_midi}`;
      if (!bPitchMap.has(key)) continue;
      let list = cPitchMap.get(key);
      if (!list) {
        list = [];
        cPitchMap.set(key, list);
      }
      list.push(cn);
    }

    for (const [key, bList] of bPitchMap.entries()) {
      const cList = cPitchMap.get(key);
      if (!cList || cList.length === 0) continue;
      bList.sort((a, b) => a.onsetTicks - b.onsetTicks || a.durationTicks - b.durationTicks || a.index - b.index);
      cList.sort((a, b) => a.onsetTicks - b.onsetTicks || a.durationTicks - b.durationTicks || a.index - b.index);

      interface Edge {
        readonly bn: IndexedNoteInternal;
        readonly cn: IndexedNoteInternal;
        readonly dOnset: number;
        readonly dDur: number;
        readonly cost: number;
      }
      const edges: Edge[] = [];
      let startJ = 0;
      for (const bn of bList) {
        while (startJ < cList.length && (cList[startJ]!.onsetTicks < bn.onsetTicks - onsetToleranceTicks)) {
          startJ += 1;
        }
        let addedForNote = 0;
        for (let j = startJ; j < cList.length; j += 1) {
          const cn = cList[j]!;
          if (cn.onsetTicks > bn.onsetTicks + onsetToleranceTicks) break;
          const dOnset = Math.abs(cn.onsetTicks - bn.onsetTicks);
          const overlapStart = Math.max(bn.onsetTicks, cn.onsetTicks);
          const overlapEnd = Math.min(bn.endTicks, cn.endTicks);
          const overlap = Math.max(0, overlapEnd - overlapStart);
          const union = Math.max(1, Math.max(bn.endTicks, cn.endTicks) - Math.min(bn.onsetTicks, cn.onsetTicks));
          const overlapRatio = overlap / union;
          if (bn.durationTicks !== cn.durationTicks && overlapRatio < minOverlapRatio) {
            continue;
          }
          const dDur = Math.abs(cn.durationTicks - bn.durationTicks);
          const normOnset = dOnset / Math.max(1, onsetToleranceTicks);
          const cost = normOnset * 2.0 + sameOnsetCost(bn, cn);
          edges.push({ bn, cn, dOnset, dDur, cost });
          addedForNote += 1;
          if (addedForNote >= 8) break;
        }
      }

      edges.sort(
        (a, b) =>
          a.cost - b.cost ||
          a.dOnset - b.dOnset ||
          a.dDur - b.dDur ||
          a.bn.index - b.bn.index ||
          a.cn.index - b.cn.index,
      );

      for (const edge of edges) {
        if (usedBase[edge.bn.index] || usedCompare[edge.cn.index]) continue;
        usedBase[edge.bn.index] = 1;
        usedCompare[edge.cn.index] = 1;
        const conf = Number(Math.max(0.6, 0.88 - Math.min(0.28, edge.cost * 0.08)).toFixed(2));
        if (conf < 0.75) lowConfidenceMatches += 1;
        pairs.push({ base: edge.bn, compare: edge.cn, method: 'tolerant_musical', confidence: conf });
        matchedTolerant += 1;
      }
    }
  }

  // Stage 5: Cross-track exact musical match (when note IDs were regenerated across tracks)
  if (allowCrossTrack) {
    const crossMap = new Map<string, IndexedNoteInternal[]>();
    const crossCursor = new Map<string, number>();
    for (const cn of compareNotes) {
      if (usedCompare[cn.index]) continue;
      const key = `${cn.note.pitch_midi}\0${cn.onsetTicks}\0${cn.durationTicks}\0${cn.note.velocity ?? 'n'}`;
      let list = crossMap.get(key);
      if (!list) {
        list = [];
        crossMap.set(key, list);
      }
      list.push(cn);
    }
    for (const bn of baseNotes) {
      if (usedBase[bn.index]) continue;
      const key = `${bn.note.pitch_midi}\0${bn.onsetTicks}\0${bn.durationTicks}\0${bn.note.velocity ?? 'n'}`;
      const list = crossMap.get(key);
      if (!list) continue;
      const cur = crossCursor.get(key) ?? 0;
      if (cur < list.length) {
        const cn = list[cur]!;
        crossCursor.set(key, cur + 1);
        usedBase[bn.index] = 1;
        usedCompare[cn.index] = 1;
        pairs.push({ base: bn, compare: cn, method: 'cross_track_exact', confidence: 0.85 });
        matchedCrossTrack += 1;
      }
    }
  }

  const unmatchedBase: IndexedNoteInternal[] = [];
  const unmatchedCompare: IndexedNoteInternal[] = [];
  for (const bn of baseNotes) {
    if (!usedBase[bn.index]) unmatchedBase.push(bn);
  }
  for (const cn of compareNotes) {
    if (!usedCompare[cn.index]) unmatchedCompare.push(cn);
  }

  return {
    sameLineageDetected,
    pairs,
    unmatchedBase,
    unmatchedCompare,
    counts: {
      matchedById,
      matchedExactMusical,
      matchedSameOnset,
      matchedTolerant,
      matchedCrossTrack,
      lowConfidenceMatches,
    },
  };
}
