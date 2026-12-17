# ADR-016: Standard MIDI File (SMF 0/1) Interoperability, Zero-Dependency Engine & Fidelity Reporting (Phase 06.3)

- **Status:** Accepted (Phase 06.3 — **`AUTOMATED VERIFIED`**; **NOT** Lossless & **NOT** Production Ready Pending External DAW Round-Trip QA & Physical Cross-Browser/Device QA)
- **Date:** December 2026
- **Deciders:** Senior Music Software Architect, MIDI Protocol Engineer, Application Security Engineer
- **Related Documents:** [ADR-004](file:///d:/music/docs/architecture/ARCHITECTURE_DECISIONS.md), [ADR-009](file:///d:/music/docs/architecture/ADR-009-CANONICAL-MUSIC-IR-AND-STORAGE.md), [ADR-013](file:///d:/music/docs/architecture/ADR-013-MUSIC-IR-PAYLOAD-AND-SIZE-LIMITS.md), [ADR-014](file:///d:/music/docs/architecture/ADR-014-PIANO-ROLL-EXPRESSION-AND-AUDITION.md), [ADR-015](file:///d:/music/docs/architecture/ADR-015-PLAYBACK-AUDITION-VOICE-ISOLATION-AND-CC-RESET.md), [MUSIC_IR_SPECIFICATION.md](file:///d:/music/docs/MUSIC_IR_SPECIFICATION.md)

---

## 1. Context

Music Intelligence Studio (MIS) uses Canonical Music IR v1.0.0 (`@mis/music-ir`, `480` PPQ, `10 MiB` JSON ceiling) as its sole musical source of truth across transcription, Piano Roll editing, playback, and immutable revision history. To exchange scores with external DAWs and MIDI editors without breaking Music IR invariants, Phase 06.3 introduces Standard MIDI File (SMF 1.0, Format 0 and Format 1) import and export.

Key architectural constraints:
1. **No second Music IR** and **no arbitrary schema changes** to `@mis/music-ir` v1.0.0 (`source_provenance.source_type = 'MIDI_IMPORT'` already exists).
2. **No new backend microservice, DB migration, or API endpoint** — MIDI import/export runs strictly in a UI-independent shared package (`@mis/midi-io`), with off-main-thread Web Worker parsing in `apps/web` and explicit user confirmation persisting a new immutable revision via the existing `POST /api/v1/workspaces/:wsId/scores/:scoreId/revisions` optimistic-concurrency API (`expectedParentRevisionId` + `expectedVersion`, HTTP `409`).
3. **Untrusted binary security:** SMF files come from external users and may contain crafted chunk lengths (`0xFFFFFFFF`), VLQ overflows (`>4` bytes), invalid running status, corrupt meta payloads, Format 2 / SMPTE timing, event floods, tick overflows, or CR/LF log-injection strings.
4. **Honest fidelity:** SMF and Music IR v1.0.0 are not isomorphic; conversions, defaults, drops, and unsupported events must be surfaced explicitly rather than silently discarded or advertised as lossless.

---

## 2. Options Evaluated (MIDI Library Selection)

| Option | License | Pros | Cons / Risks | Decision |
| :--- | :--- | :--- | :--- | :--- |
| **`@tonejs/midi`** | MIT | Widely used, handles SMF 0/1 & basic notes/CCs. | Adds runtime dependency; lacks pre-allocation security guards, strict VLQ/event/chunk/meta caps, running-status invalidation hardening after Meta/SysEx, and 5-category fidelity tracking; uses floating-point tick/second math internally. | Rejected |
| **`midi-file`** | MIT | Lightweight parser/writer. | No built-in resource limits against event/meta/chunk DoS, no `BigInt` rational PPQ conversion, no structured fidelity tracker; still requires wrapping for every MIS security & validation invariant. | Rejected |
| **`midi-parser-js`** | MIT | Small footprint. | Parser-only (no encoder), weaker TypeScript typing, lacks DoS bounds. | Rejected |
| **Custom zero-dependency TypeScript SMF 1.0 engine (`@mis/midi-io`)** | **100% MIS proprietary** (0 external runtime deps) | Complete deterministic control over bounds-checked `Uint8Array`/`DataView` reads, zero speculative allocation from untrusted header lengths, `BigInt` rational PPQ scaling, strict SMF 1.0 running-status clearing, `~3.8 ms` parse at `40,000` notes, zero third-party license risk. | Owned & maintained internally (~1,400 LOC well-tested TypeScript). | **Chosen** |

---

## 3. Architectural Decisions

### Decision 1 — Standalone `@mis/midi-io` Package (`packages/midi-io`)
- Depends **strictly** on `@mis/music-ir` (`workspace:*`) — zero React, Next.js, NestJS, Prisma, or third-party runtime packages.
- Internal `SmfFile` / `SmfTrack` / `SmfEvent` AST types exist strictly as transient parsing/encoding structures and never become a second canonical music model.
- Added to `apps/web` `transpilePackages` and executed off the main thread in [midi-import.worker.ts](file:///d:/music/apps/web/src/features/piano-roll/midi-import.worker.ts) (with automatic synchronous fallback if `Worker` is unavailable).

### Decision 2 — Exact `BigInt` Rational Timing & Fast Derived Seconds
- All tick conversions between MIDI PPQ (`1..32767`) and Music IR PPQ (`24..15360`, default `480`) use deterministic half-up `BigInt` arithmetic: `(BigInt(tick) * dst + src / 2n) / src` — zero floating-point accumulation drift.
- `scaleNoteSpanExact` enforces `duration_ticks >= 1` so positive-duration short notes never collapse to zero (clamping is recorded as `converted`).
- Tempo `0x51` 24-bit MPQN (`1..16,777,215`) converts to BPM rounded to 6 decimals and clamped to Music IR's `[10, 999]` BPM range (`converted` when clamped). On export, `Math.round(60_000_000 / bpm)` introduces at most `±0.5 µs/quarter` quantization (recorded when `> 1e-6` BPM delta).
- Derived seconds (`onset_seconds`, `duration_seconds`, `time_seconds`) are populated in `O(N log T)` via `FastTempoLookup` reusing `@mis/music-ir`'s `buildTempoSegments` and `roundSeconds`.

### Decision 3 — Deterministic Same-Tick Event Ordering & `release_velocity` Encoding
Within each exported `MTrk` chunk, identical-tick events are sorted deterministically:
1. Track Name (`0x03`) / Copyright (`0x02`)
2. Time Signature (`0x58`)
3. Key Signature (`0x59`)
4. Set Tempo (`0x51`)
5. Program Change (`0xC0`)
6. **Sustain Pedal OFF** (`CC64`, `value < 64`) — piano re-pedaling safety
7. **Sustain Pedal ON** (`CC64`, `value >= 64`)
8. Other Control Change (`0xB0`)
9. Pitch Bend (`0xE0`)
10. **Note Off** (`0x80` or `0x90 vel=0`) — strictly before Note On for same-pitch retrigger
11. **Note On** (`0x90 vel > 0`)
12. **End of Track** (`0xFF 0x2F 0x00`) — strictly last

- **Unset `release_velocity: null`:** Encoded as `0x9n pitch 0x00` (MIDI 1.0 Note Off equivalence) so unset release velocity is never fabricated; explicit `release_velocity: 0..127` is encoded as `0x8n pitch relVel` and round-trips identically.
- **Unset `velocity: null`:** Mapped strictly at the export boundary to `nullVelocityFallback` (default `80`, matching `@mis/piano-playback`'s `DEFAULT_VELOCITY_POLICY.defaultMidiVelocity`), recorded as `defaulted`, and **never** written back to Music IR.

### Decision 4 — Track Separation, Multi-Channel Splitting & Honest Instrument Policy
- **Format 1 Export:** Emits a Track 0 conductor chunk (title, copyright, tempo, time sig, key sig) followed by one `MTrk` chunk per exported `MusicIrTrack`.
- **Format 1 Import:** When Track 0 contains strictly meta events (zero channel voice events) and `tracks.length > 1`, Track 0 is treated as a pure conductor track (avoiding a bogus duplicate empty track). All remaining tracks — including intentionally empty musical tracks — are preserved separately.
- **Multi-Channel SMF Tracks:** Because `MusicIrTrack.channel` is a single scalar (`0..15`), any SMF track carrying multiple channels (including multi-channel Format 0) is partitioned into per-`(trackIndex, channel)` Music IR tracks and recorded as `converted` (`multi_channel_track_split`).
- **No Instrument / Hand Guessing:** `hand` is never inferred. GM programs `0..3, 6..7` map to `'piano'`, `4..5` to `'electric_piano'`, channel `9` (GM Ch 10) to `'drums'` (warning), and `8..127` to `'other'` (preserving `instrument_program` verbatim). Tracks **without** a Program Change default to `instrument_program: 0` and `instrument_type: 'other'` (`defaulted`, never guessed). `PianoRollWorkspace` passes `engineOptions: { enforcePianoOnly: false }` so imported `'other'`/`'drums'` tracks still preview on the existing piano synthesizer without adding new instruments.
- **Deterministic Compact IDs:** `trk_{t}`, `t{t}_n{i}`, `t{t}_c{i}` satisfy `SAFE_ID_REGEX` and keep `40,000`-note documents at `9.17 MiB` (`<= 10 MiB` ADR-013 ceiling).

### Decision 5 — Supported vs Unsupported MIDI Specification Matrix

| MIDI Construct | Import | Export | Fidelity Category / Notes |
| :--- | :---: | :---: | :--- |
| SMF Format 0 (single track) | Supported | Supported | Multi-channel splits on import (`converted`); multi-track merges on export (`converted`). |
| SMF Format 1 (multi-track) | Supported | Supported (default) | Preserves track separation with Track 0 conductor chunk. |
| SMF Format 2 (multi-pattern) | **Rejected** | Unsupported | `MidiIoError('UNSUPPORTED_MIDI_FORMAT')`. |
| SMPTE timecode division (`bit 15 = 1`) | **Rejected** | Unsupported | `MidiIoError('UNSUPPORTED_SMPTE_TIMING')`. |
| Metrical PPQ (`1..32767` in, `24..15360` out) | Supported | Supported | `BigInt` half-up scaling to `480` (or target PPQ). |
| Running status | Supported | Explicit status written | Reset at track start; cleared by Meta (`0xFF`) & SysEx (`0xF0`/`0xF7`) per SMF 1.0. |
| Note On (`0x9n`, `vel 1..127`) | Supported | Supported | FIFO pairing per `(track, channel, pitch)`. `velocity: null` → `80` on export (`defaulted`). |
| Note Off (`0x8n`) & `0x9n vel=0` | Supported | Supported | `0x8n` preserves `release_velocity`; `0x9n vel=0` preserves `null`. |
| Unclosed Note On / Zero-duration Note | Policy-driven | N/A | `close_at_end_of_track` (default) or `drop`; `clamp_to_one_tick` (default) or `drop`. |
| Sustain Pedal (`CC64`) | Supported | Supported | `sustain_pedal`; same-tick OFF `< 64` before ON `>= 64`. |
| Volume (`CC7`), Expression (`CC11`), other CC | Supported | Supported | `volume`, `expression`, generic `midi_cc`. |
| Pitch Bend (`0xEn`, 14-bit) | Supported | Supported | Signed `-8192..8191` ↔ unsigned `0..16383`. |
| Program Change (`0xCn`) | Initial preserved | Tick 0 emitted | Subsequent mid-track Program Changes dropped (`dropped`). |
| Tempo (`0x51`), Time Sig (`0x58`), Key Sig (`0x59`) | Supported | Supported | Clamped/deduped/defaulted (`120 BPM`, `4/4`) as needed; `0x58` metronome/32nd bytes dropped on import & defaulted (`24, 8`) on export. |
| Track Name (`0x03`), Copyright (`0x02`) | Supported | Supported | Control chars stripped to prevent log injection. |
| End of Track (`0x2F`) | Supported | Always emitted | Length must be `0`. |
| Poly Aftertouch (`0xAn`), Channel Pressure (`0xDn`) | Unsupported | Unsupported | Counted & reported (`unsupported`), never silently discarded. |
| SysEx (`0xF0` / `0xF7`) | Unsupported | Unsupported | Bounds-checked, skipped without copy, reported (`unsupported`). |
| Meta `0x00, 0x01, 0x04–0x09, 0x20, 0x21, 0x54, 0x7F` | Unsupported | Unsupported | Counted by name & reported (`unsupported`). |
| Unknown non-`MTrk` chunks | Skipped safely | Not emitted | Bounds-checked, no allocation, reported (`unsupported`). |
| System Common/Real-Time (`0xF1–0xF6, 0xF8–0xFE`) | **Rejected** | Unsupported | Invalid in SMF 1.0 (`INVALID_STATUS_BYTE`). |

### Decision 6 — Configurable Security Limits (`DEFAULT_MIDI_LIMITS`)
- `maxFileBytes`: `4 MiB` (`4,194,304 B`)
- `maxHeaderLength`: `64 KiB`
- `maxTracks`: `64`
- `maxChunks`: `256`
- `maxEventsPerTrack`: `250,000`
- `maxEventsTotal`: `500,000`
- `maxNotesTotal`: `250,000`
- `maxMetaEventBytes` / `maxSysexBytes`: `64 KiB`
- `maxVlqBytes`: `4` (`0x0FFFFFFF`)
- `maxTick`: `100,000,000`
- `maxMusicIrDocumentBytes`: `10 MiB` (`10,485,760 B`, ADR-013)
