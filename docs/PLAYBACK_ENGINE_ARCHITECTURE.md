# Piano Playback Engine Architecture — Music Intelligence Studio (Phase 05.5)

**Package:** [`@mis/piano-playback`](file:///d:/music/packages/piano-playback/src/index.ts)  
**Single Musical Source of Truth:** Canonical Music IR v1.0.0 ([`@mis/music-ir`](file:///d:/music/packages/music-ir/src/index.ts))  
**Status:** Foundation Complete (Beta / Pre-GA; Sample-Based Acoustic Grand Piano Renderer Deferred to Phase 05.6+)  
**Related Docs:**
- [PLAYBACK_SCHEDULER_SPECIFICATION.md](file:///d:/music/docs/PLAYBACK_SCHEDULER_SPECIFICATION.md)
- [ADR-010-PIANO-PLAYBACK-AUDIO-RENDERER.md](file:///d:/music/docs/architecture/ADR-010-PIANO-PLAYBACK-AUDIO-RENDERER.md)
- [MUSIC_IR_SPECIFICATION.md](file:///d:/music/docs/MUSIC_IR_SPECIFICATION.md)

---

## 1. Architectural Boundaries & Decoupling

`@mis/piano-playback` is a standalone, zero-UI-dependency TypeScript ESM package that consumes Canonical Music IR v1.0.0 directly without introducing any secondary musical format and without importing React, Next.js, NestJS, Prisma, or any backend API client.

```mermaid
flowchart LR
    IR["Canonical Music IR v1.0.0\n(@mis/music-ir)"]
    VAL["3-Layer Validation Gate\n(validateMusicIr + Resource Limits)"]
    TL["PlaybackTimeline\n(480 PPQ + O(log M) Multi-Tempo)"]
    COMP["EventCompiler\n(note_on, note_off, control, tempo)"]
    SCHED["LookAheadScheduler\n(Web Audio Anchor + Bounded Window)"]
    ENG["PianoPlaybackEngine\n(Strict State Machine + Public API)"]
    CLK["AudioClockPort\n(WebAudioClockAdapter / FakeAudioClock)"]
    REND["PianoAudioRenderer Port\n(WebAudioPianoSynthesizer / Future Sampler)"]
    UI["Framework-Agnostic UI Adapter\n(getSnapshot + subscribe)"]

    IR --> VAL
    VAL --> ENG
    ENG --> TL
    ENG --> COMP
    ENG --> SCHED
    CLK --> SCHED
    SCHED --> REND
    ENG --> UI
```

### Module Breakdown (`packages/piano-playback/src/`)
| Directory | Responsibility |
| :--- | :--- |
| `src/timeline/` | [playback-timeline.ts](file:///d:/music/packages/piano-playback/src/timeline/playback-timeline.ts) — Piecewise multi-tempo & multi-meter conversion (`O(log M)` binary search over `@mis/music-ir` tempo segments). |
| `src/events/` | [event-compiler.ts](file:///d:/music/packages/piano-playback/src/events/event-compiler.ts) & [sustain-pedal.ts](file:///d:/music/packages/piano-playback/src/events/sustain-pedal.ts) — Compiles Music IR tracks/notes/controls into a deterministically sorted event stream; implements MIDI CC64 sustain pedal state machine. |
| `src/scheduler/` | [lookahead-scheduler.ts](file:///d:/music/packages/piano-playback/src/scheduler/lookahead-scheduler.ts) & [playback-engine.ts](file:///d:/music/packages/piano-playback/src/scheduler/playback-engine.ts) — Drift-free Web Audio look-ahead scheduler, loop wrapping, dynamic tempo updates, and strict state machine controller. |
| `src/audio/` | [piano-audio-renderer.ts](file:///d:/music/packages/piano-playback/src/audio/piano-audio-renderer.ts) & [web-audio-piano-synthesizer.ts](file:///d:/music/packages/piano-playback/src/audio/web-audio-piano-synthesizer.ts) — Pluggable renderer port, renderer-layer velocity policy, safe audio asset URL allowlist validator, and built-in zero-asset Web Audio piano synthesizer. |
| `src/adapters/` | [audio-clock.ts](file:///d:/music/packages/piano-playback/src/adapters/audio-clock.ts) & [ui-state-adapter.ts](file:///d:/music/packages/piano-playback/src/adapters/ui-state-adapter.ts) — Browser `AudioContext` clock wrapper, browser factory helper, and React/Zustand/Vue-compatible `subscribe`/`getSnapshot` adapter. |
| `src/testing/` | [fake-audio-clock.ts](file:///d:/music/packages/piano-playback/src/testing/fake-audio-clock.ts) & [recording-piano-renderer.ts](file:///d:/music/packages/piano-playback/src/testing/recording-piano-renderer.ts) — Deterministic virtual clock and inspectable test renderer for zero-flake CI verification. |

---

## 2. Playback State Machine

```mermaid
stateDiagram-v2
    [*] --> IDLE
    IDLE --> READY : load(validScore)
    READY --> PLAYING : play()
    READY --> READY : seek(tick) / load(score)
    READY --> STOPPED : stop()
    PLAYING --> PAUSED : pause()
    PLAYING --> PLAYING : seek(tick) / updateTempoMap()
    PLAYING --> STOPPED : stop() / end-of-score
    PAUSED --> PLAYING : resume() / play()
    PAUSED --> PAUSED : seek(tick)
    PAUSED --> STOPPED : stop()
    STOPPED --> PLAYING : play()
    STOPPED --> READY : load(score)
    IDLE --> DISPOSED : dispose()
    READY --> DISPOSED : dispose()
    PLAYING --> DISPOSED : dispose()
    PAUSED --> DISPOSED : dispose()
    STOPPED --> DISPOSED : dispose()
    DISPOSED --> DISPOSED : dispose() (idempotent)
```

Every invalid transition (e.g., `play()` while `IDLE`, `resume()` while `STOPPED`, `pause()` while `READY`, or any operation after `DISPOSED`) throws `PlaybackStateError` (`INVALID_PLAYBACK_STATE_TRANSITION`).

---

## 3. Piano Event Handling & Renderer Default Velocity Policy

- **Note On / Note Off:** Every note voice is keyed by Music IR's unique `note_id` (not solely `midiPitch`), guaranteeing that overlapping notes of the same pitch never prematurely truncate each other.
- **Null Velocity Policy (`resolveRendererVelocity`):** When a Music IR note has `velocity: null` (such as outputs from Phase 05.3 Basic Pitch Beta), the renderer resolves a configurable fallback (`defaultMidiVelocity: 80`) and tags the scheduled command `velocitySource: 'renderer_default'` (distinct from `'music_ir'`). **The renderer default is NEVER written back into the Music IR document.**
- **Sustain Pedal (MIDI CC64):** Processed strictly from genuine `control_events` (`type: 'sustain_pedal'`). When `value >= 64`, `noteOff` moves voices into `sustained` state until `value < 64` lifts the damper. If no pedal events exist in Music IR, none are fabricated.

---

## 4. Security, Performance & Resource Bounds

| Control | Mechanism |
| :--- | :--- |
| **Input Validation Gate** | `engine.load(score)` executes full 3-layer `validateMusicIr(score)` (structural + semantic + business + piano-only guard) BEFORE compiling any events. |
| **Score Resource Ceilings** | Enforces configurable limits: `maxDocumentBytes` (`10 MiB`), `maxNotes` (`250,000`), `maxCompiledEvents` (`600,000`), `maxPolyphony` (`64` voices with oldest-voice stealing). |
| **Bounded Look-Ahead Window** | Never schedules all events upfront; caps each look-ahead pass at `maxEventsPerLookaheadWindow` (`512`) and defers bursts cleanly with a `LOOKAHEAD_WINDOW_EVENT_CAP_REACHED` warning. |
| **Zero Untrusted Audio URLs** | Built-in v1 synthesizer uses zero external audio assets; `assertSafeAudioAssetUrl` enforces HTTPS + explicit origin allowlist and blocks `file://`, `javascript:`, `data:`, `..`, and `//` for future sample-based renderers. |
| **Zero Memory / Node / Timer Leaks** | Every `OscillatorNode`, `GainNode`, and `BiquadFilterNode` is disconnected on `onended`, `allNotesOff`, and `dispose()`. Timers and event listeners are cleared deterministically. Verified in Node.js (25 consecutive cycles) and headless Chromium (10 consecutive cycles on real `AudioContext`). |

---

## 5. Usage Example with Canonical Music IR v1.0.0

```ts
import { createEmptyPianoScore, synchronizeDerivedSeconds } from '@mis/music-ir';
import {
  createPlaybackUiAdapter,
  createWebAudioPlaybackEngine,
} from '@mis/piano-playback';

// 1. Load or build a Canonical Music IR v1.0.0 score (or fetch from GET /api/v1/workspaces/:wsId/scores/:id)
const score = createEmptyPianoScore({
  scoreId: 'score-demo-1',
  workspaceId: 'ws-demo-1',
  projectId: 'proj-demo-1',
  title: 'C Major Arpeggio',
  ppq: 480,
});
score.tempo_map = [
  { tick: 0, bpm: 120 },
  { tick: 960, bpm: 100 },
];
score.tracks[0].notes = [
  {
    note_id: 'n_1',
    pitch_midi: 60,
    onset_ticks: 0,
    duration_ticks: 480,
    onset_seconds: null,
    duration_seconds: null,
    velocity: null, // Uses renderer default (80) without mutating Music IR
    release_velocity: null,
    confidence: 0.94,
    source_note_id: 'n_00001',
    source_segment_id: 'seg_0000',
  },
  {
    note_id: 'n_2',
    pitch_midi: 64,
    onset_ticks: 480,
    duration_ticks: 480,
    onset_seconds: null,
    duration_seconds: null,
    velocity: 92, // Uses exact Music IR velocity
    release_velocity: null,
    confidence: 0.93,
    source_note_id: 'n_00002',
    source_segment_id: 'seg_0000',
  },
];
const validScore = synchronizeDerivedSeconds(score);

// 2. Create browser playback engine + framework-agnostic UI adapter (call inside user click handler)
const { engine } = createWebAudioPlaybackEngine();
const uiAdapter = createPlaybackUiAdapter(engine);
const unsubscribe = uiAdapter.subscribe(() => {
  const { state, position } = uiAdapter.getSnapshot();
  console.log(state, `bar=${position.barBeat?.bar} beat=${position.barBeat?.beat} tick=${position.tick}`);
});

await engine.load(validScore);
engine.setLoop(0, 960);
await engine.play();

// 3. Clean up on unmount
unsubscribe();
uiAdapter.destroy();
await engine.dispose();
```

---

## 6. Known Limitations (Honest Disclosure)

1. **Synthesized Piano Timbre (Pre-GA):** `WebAudioPianoSynthesizer` is a lightweight physical-additive Web Audio synthesizer designed for zero-asset latency, CI determinism, and clean architecture validation — it does **not** match concert grand acoustic realism. Full commercial GA playback requires integrating a commercially licensed sample-based `PianoAudioRenderer` (e.g., Salamander Grand Piano CC BY 3.0 with attribution or MIS-owned studio samples hosted on private/CDN storage).
2. **Browser Autoplay Policy:** Real browsers require calling `engine.play()` or `engine.resume()` inside a user interaction gesture (`click` / `keydown`) so `AudioContext.resume()` succeeds.
3. **Piano-Only Scope:** Phase 05.5 enforces `enforcePianoOnly: true` by default; multi-instrument routing, mixing consoles, and orchestral SoundFonts are intentionally deferred.
4. **Live Tempo Change & Already-Scheduled Look-Ahead Window:** When `updateTempoMap()` is called mid-playback, events already handed to Web Audio inside the tiny `<= 120 ms` look-ahead buffer play out at their pre-scheduled timestamps while all events beyond the re-anchor point immediately follow the new tempo cleanly.
