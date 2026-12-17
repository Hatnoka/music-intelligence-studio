# Physical Cross-Browser & Device QA Matrix — Acoustic Piano Playback (Phase 05.7.1)

**Interactive Device QA Workbench:** [serve-qa-workbench.mjs](file:///d:/music/scripts/piano-samples/serve-qa-workbench.mjs)  
**Overall Physical Device QA Status:** **`NOT TESTED`** *(Automated Headless Chromium verification is **`PASSED`**, but Headless Chrome is strictly separated and NEVER substituted for physical hardware QA.)*

---

## 1. Platform Verification Status Summary

| Target Platform | Automated Engine Verification | Physical Device Hardware QA | Blocking Issues / Notes |
| :--- | :---: | :---: | :--- |
| **Desktop Chrome (Windows / macOS)** | **PASSED** *(Headless Chrome 159 — `OfflineAudioContext`, `AudioContext` lifecycle, `CacheStorage`, SHA-256, Opus & AAC `decodeAudioData`)* | **NOT TESTED** | Live speaker/headphone output, sleep/wake, Bluetooth routing & real audio-clock drift must be verified on a physical desktop Chrome session. |
| **Desktop Safari (macOS)** | **NOT TESTED** | **NOT TESTED** | No macOS hardware attached; real Apple CoreAudio M4A/AAC `decodeAudioData()`, `canPlayType` codec switch, and `AudioContext` resume unverified. |
| **Mobile Safari (iOS)** | **NOT TESTED** | **NOT TESTED** | No iOS device attached; JetSam memory pressure under `24/32 MiB` cache cap, silent-switch behavior, `'interrupted'` recovery (phone calls), and Safari AAC decoding unverified. |
| **Mobile Chrome (Android)** | **NOT TESTED** | **NOT TESTED** | No Android device attached; background tab timer throttling, Bluetooth A2DP latency, low-RAM LRU eviction, and Opus hardware/software decode unverified. |

---

## 2. Detailed Physical Cross-Browser Checklist (10 Mandatory Dimensions)

All 40 physical cells below are explicitly **`NOT TESTED`** until executed by a QA engineer on physical hardware.

| # | Mandatory Verification Scenario | Desktop Chrome | macOS Safari | iOS Mobile Safari | Android Mobile Chrome | Expected Pass Criteria |
| :-: | :--- | :---: | :---: | :---: | :---: | :--- |
| 1 | **AudioContext user-gesture unlock** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | First tap/click transitions `AudioContext.state` from `suspended` -> `running`; audio audible immediately (check iOS hardware silent switch!). |
| 2 | **Transport: Play, Pause, Resume, Stop, Seek** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | Smooth start, instant mute on pause without clicks, exact tick resume without drift, clean seek 50% with zero hung voices, stop resets to tick 0. |
| 3 | **Sustain Pedal (MIDI CC64)** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | Piece #9 holds notes past `noteOff` while `CC64=127` and releases cleanly without clicks when `CC64=0`. |
| 4 | **Repeated notes & Polyphony (16/32/64)** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | Piece #4 & #6 play without clipping, crackles, or stuck notes; HUD confirms `activeVoices <= cap` and `totalVoicesStolen` increments cleanly when capped. |
| 5 | **Background / Foreground tab switching** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | Switching tabs/apps for 30s and returning causes zero runaway burst scheduling or frozen UI; `visibilitychange` logged cleanly. |
| 6 | **OS audio interruption (call / alarm / Siri)** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | Incoming call/alarm triggers `state === 'interrupted'` / `'suspended'`; after interruption ends, `Resume` cleanly restores audio via `WebAudioClockAdapter.resume()`. |
| 7 | **Device Sleep / Wake cycle** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | Closing lid / locking screen for 60s and waking does not produce audio bursts, dead `AudioContext`, or orphaned timers. |
| 8 | **Bluetooth audio routing (connect/disconnect)** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | Connecting/disconnecting AirPods or Bluetooth headphones mid-playback re-routes cleanly without permanent silence or crash. |
| 9 | **Memory pressure & LRU cache eviction** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | Loading 88-key Piece #1 under `24 MiB` / `32 MiB` preset keeps HUD `cacheMiB <= cap`, triggers `lruEvictions > 0`, and causes zero tab reload / OOM crash on iOS/Android. |
| 10 | **Real AAC / Opus `decodeAudioData()` & Cleanup** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | **NOT TESTED** | Chrome/Android select **OPUS**; macOS/iOS Safari select **AAC**; `Dispose` reports `AudioContext: closed`, `activeVoices: 0`, and `nodesCreated === nodesDisposed`. |

---

## 3. Step-by-Step Physical QA Execution Guide for Human Testers

1. **Ensure builds & real samples exist locally:**
   ```powershell
   pnpm --filter @mis/piano-playback run build
   node scripts/piano-samples/serve-qa-workbench.mjs --lan
   ```
   *(For iOS Safari / Android Chrome HTTPS testing over LAN or `CacheStorage` strict origin testing, expose port `4571` through an HTTPS reverse proxy / staging CDN origin.)*
2. **Run on each physical device:**
   - Open the workbench URL and record exact Device Model, OS Version, Browser Version, and Codec Badge (`OPUS` vs `AAC`).
   - Test with both **Desktop Cache (`128 MiB`)** on desktop and **Mobile Cache (`32 MiB` and `24 MiB`)** on iOS/Android.
   - Execute Scenarios #1–#10 in order, capturing HUD snapshots (confirming `nodesCreated === nodesDisposed` after `Dispose`) and recording `PASSED` or `FAILED` with defect notes in Section 2 above.
3. **Beta Scope Alternative:** If iOS Mobile Safari or Android Chrome QA cannot be completed before initial launch, Engineering + Product Leadership may explicitly sign off a **Desktop Chrome + macOS Safari Beta Scope** (gating mobile playback to `WebAudioPianoSynthesizer` until physical mobile QA passes).
