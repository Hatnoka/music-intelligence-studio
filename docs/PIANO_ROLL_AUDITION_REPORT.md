# Piano Keyboard Audition Report (Phase 06.2)

- **Status:** **`VERIFIED`** (automated unit, integration, and full-stack Playwright E2E on Chrome `159.0.8154.58`) — physical touch/audio-hardware QA (macOS Safari, iOS Safari, Android Chrome, Bluetooth routing, real OS phone-call interruptions) remains **`NOT TESTED`**.
- **Core Module:** [audition-controller.ts](file:///d:/music/packages/piano-roll/src/adapters/audition-controller.ts) (`PianoAuditionController`).

---

## 1. Architectural Guarantees

1. **Single `AudioContext`, Zero Second Scheduler:** [PianoRollWorkspace.tsx](file:///d:/music/apps/web/src/features/piano-roll/PianoRollWorkspace.tsx) invokes `createWebAudioPlaybackEngine()` once per mounted score and passes its exact `wired.clock` (`WebAudioClockAdapter`) and `wired.renderer` (`WebAudioPianoSynthesizer` — or `SamplePianoRenderer` whenever configured) into `PianoRollController`. Verified live via `window.AudioContext` constructor instrumentation in Playwright: **`window.__audioCtxCount === 1`**.
2. **Collision-Free Voice IDs:** Every audition note uses `trackId: '__audition__'` and `noteId: audition_<midi>_<seq>` so live audition voices never overwrite or prematurely cancel scheduled score playback notes.
3. **Zero Document / History Mutation:** Audition never touches Canonical Music IR, `CommandHistory`, selection, or `isDirty`, and emits **`0`** `POST /revisions` requests. It remains enabled in read-only mode (`VIEWER`).
4. **Async `resume()` Race Protection:** Each `noteOn` stamps a monotonic `token` and `cancelled` boolean. If `noteOff`, pointer cancel, `blur`, `visibilitychange`, `Escape`, or `dispose` fires while `clock.resume()` / `renderer.initialize()` is awaiting — or if `resume()` throws (e.g., autoplay policy) or resolves with `clock.state !== 'running'` — the pending press is cancelled **once** (`cancelledBeforeResumeCount` incremented once, ghost pitch removed) and **zero** orphaned `noteOn` is emitted.
5. **Bounded Polyphony:** `maxSimultaneousKeys` defaults to `16` (clamped `1..64`), releasing the oldest held audition pitch before adding a new one.
6. **Non-Destructive Disposal:** `PianoAuditionController.dispose()` calls `releaseAll()` and marks itself disposed without disposing the shared `clock` or `renderer` (owned by `PianoPlaybackEngine`).

---

## 2. Supported Interactions & Stuck-Note Safeguards

- **Pointer / Mouse / Touch:** `onPointerDown` (with `setPointerCapture`), `onPointerMove` (glissando across keys; black keys hit-tested before `PIANO_WHITE_KEY_SPANS`; multi-touch tracks `Map<pointerId, midi>` so releasing/sliding one finger keeps a pitch held by a second finger), `onPointerUp`, `onLostPointerCapture`, `onPointerLeave` (when uncaptured), and `onPointerCancel`.
- **Keyboard Accessibility:** `keyboardCanvas` sets `tabIndex={0}`, `role="application"`, and live `aria-label` announcing focused SPN pitch (`midiToPitchLabel`). `Focus` initializes `C4` (MIDI `60`); `ArrowUp`/`ArrowDown` step ±1 semitone; `Home` (`A0`/21); `End` (`C8`/108); `Enter`/`Space` audition the focused pitch (`e.stopPropagation()` so `Space` does **not** toggle transport playback; `e.repeat` ignored; exact held pitch tracked in `keyboardAuditionHeldRef` so `keyup` releases it even if focus moved). `renderKeyboardCanvas` renders a visible focus ring around `focusedMidi`.
- **Window / Audio Interruption Release:** `PianoRollWorkspace` subscribes to `AudioContext.statechange` (`handleAudioStateChange`), `window.blur`, and `document.visibilitychange` (`if (document.hidden)`), plus `Escape` key and `loadPersistedEnvelope()` — all calling `releaseAllAudition()`.

---

## 3. Known Limitations

- **Shared `WebAudioPianoSynthesizer` Default Renderer:** Until the Salamander Grand V3 public HTTPS CDN (`ADR-011`, currently `BLOCKED`) is wired, audition uses `WebAudioPianoSynthesizer` (the same renderer as playback). Because `PianoAuditionController` targets the `PianoAudioRenderer` port directly, switching the workspace renderer to `SamplePianoRenderer` automatically upgrades audition with zero code change in `PianoAuditionController`.
- **Headless Audio Output:** Playwright launched Chrome with `--autoplay-policy=no-user-gesture-required` to exercise `AudioContext` deterministically; audible speaker latency and Safari user-gesture unlock require physical device QA.

---

## 4. Verification Evidence

- **Unit & Integration ([piano-roll-expression.spec.ts](file:///d:/music/packages/piano-roll/test/piano-roll-expression.spec.ts), Tests 3 & 5):** Verified release-before-async-resume cancellation (`noteOns === 0`, `cancelledBeforeResumeCount === 1`), polyphony cap `3` oldest-key steal, `handleAudioStateChange('interrupted')` release (`3` voices released), rejected and still-suspended `resume()` cleanup (`0` ghost pitches), `dispose()` leaving shared `clock` & `renderer` alive with `noteOns === noteOffs`, multi-touch shared pitch + glissando, `pointercancel`, `pointerleave`, `Escape`, read-only `VIEWER` audition, and identical serialized Music IR JSON + `isDirty === false` + `canUndo === false`.
- **Full-Stack Playwright E2E ([phase06-2-expression-e2e.mjs](file:///d:/music/scripts/e2e/phase06-2-expression-e2e.mjs), Suites 4 & 5):** Verified `window.__audioCtxCount === 1`, pointer down/up on C4 (`data-active-audition` `'60'` -> `''`), keyboard focus (`60`) -> `ArrowUp` (`61`) -> `Space` hold (`61`, transport `Play` button untouched) -> release (`''`), `Enter` hold + `window.blur` (`''`), `save-status === 'saved'`, `0` `POST /revisions`, `1 note` unchanged, and `VIEWER` pointer audition active (`'60'`) with `0` `POST /revisions`.
