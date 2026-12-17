# Piano Acoustic Listening & Signal Evaluation Report — Salamander Grand Piano V3 (Phase 05.7.1)

**Sample Pack Audited:** Real Yamaha C5 **Salamander Grand Piano V3** (`CC-BY-3.0`, 48 kHz stereo, 3 velocity layers `v4`/`v10`/`v15`, Opus 96 kbps VBR & M4A/AAC 128 kbps)  
**Interactive A/B Audition Workbench:** [serve-qa-workbench.mjs](file:///d:/music/scripts/piano-samples/serve-qa-workbench.mjs) (`node scripts/piano-samples/serve-qa-workbench.mjs` -> `http://127.0.0.1:4571/`)  
**Automated Signal Verification Status:** **`PASSED`** (12/12 Opus + 12/12 AAC real 48 kHz stereo renders verified)  
**Human Listening Sign-Off Status:** **`PENDING HUMAN REVIEW`** *(NO human audition has been performed yet; zero perceptual conclusions fabricated.)*

---

## 1. Verified 24-File Reference Audio Inventory (12 Opus 96k + 12 AAC 128k Real Yamaha C5 Renders)

All 12 Opus WAVs (`.local-assets/salamander-grand-v3/listening-renders/`) and all 12 matching AAC WAVs (`.local-assets/salamander-grand-v3/listening-renders-aac/`) were rendered through real Chromium `OfflineAudioContext` (48 kHz stereo, 16-bit PCM) and verified for byte size, SHA-256 integrity, zero clipping, zero NaN/Inf, and 100% Web Audio node cleanup:

| # | Piece ID | WAV Size | Opus RMS / Peak (dBFS) | AAC RMS / Peak (dBFS) | Opus vs AAC Δ RMS | Opus WAV SHA-256 (prefix) | AAC WAV SHA-256 (prefix) | Signal Status | Human Review |
| :-: | :--- | ---: | :---: | :---: | :---: | :--- | :--- | :---: | :---: |
| 1 | `01_single_notes_88_keys` | 3.18 MB | `-29.32 / -14.41` | `-29.32 / -14.59` | `0.00 dB` | `886e4f10cfa472e2` | `f9e575a665c81f67` | **PASSED** | **PENDING HUMAN REVIEW** |
| 2 | `02_scales_slow_and_fast` | 2.57 MB | `-29.92 / -14.25` | `-29.94 / -14.31` | `0.02 dB` | `34c196df8fa9a2b0` | `7944886ea2c476c9` | **PASSED** | **PENDING HUMAN REVIEW** |
| 3 | `03_three_note_triads` | 1.13 MB | `-27.42 / -11.01` | `-27.44 / -11.01` | `0.02 dB` | `1adf403760e8c70e` | `21ae181454979176` | **PASSED** | **PENDING HUMAN REVIEW** |
| 4 | `04_dense_multi_note_chords` | 1.13 MB | `-23.32 / -5.89` | `-23.32 / -5.92` | `0.00 dB` | `5b6163f1f6734afbee` | `21e333d6b2945e71` | **PASSED** | **PENDING HUMAN REVIEW** |
| 5 | `05_arpeggios` | 1.42 MB | `-27.76 / -13.98` | `-27.78 / -14.05` | `0.02 dB` | `3b54526be40660ab` | `9e3fe87d654dcdae` | **PASSED** | **PENDING HUMAN REVIEW** |
| 6 | `06_repeated_notes` | 0.88 MB | `-28.14 / -13.26` | `-28.11 / -13.15` | `0.03 dB` | `d339c62cbc74f752` | `7bf12867fae0b330` | **PASSED** | **PENDING HUMAN REVIEW** |
| 7 | `07_soft_dynamics_pp` | 1.32 MB | `-39.25 / -23.36` | `-39.25 / -23.33` | `0.00 dB` | `fbca3cd912027d74` | `2483cf12a257fbdf` | **PASSED** | **PENDING HUMAN REVIEW** |
| 8 | `08_strong_dynamics_ff` | 0.78 MB | `-19.66 / -1.50` | `-19.67 / -1.49` | `0.01 dB` | `ae1fb139f1d0927b` | `b02678fe7e976fa6` | **PASSED** | **PENDING HUMAN REVIEW** |
| 9 | `09_sustain_pedal_cc64` | 0.94 MB | `-30.53 / -14.14` | `-30.55 / -14.23` | `0.02 dB` | `913995c637c90353` | `3a5d2e147c71b8ea` | **PASSED** | **PENDING HUMAN REVIEW** |
| 10 | `10_long_decay` | 1.23 MB | `-33.75 / -10.47` | `-33.76 / -10.61` | `0.01 dB` | `b294982e780d9e19` | `0ba37e184ae8dbb1` | **PASSED** | **PENDING HUMAN REVIEW** |
| 11 | `11_high_register_passage` | 1.08 MB | `-35.84 / -17.26` | `-35.90 / -17.47` | `0.06 dB` | `d8cb0fc168dc2212` | `087f673890bbbcbf` | **PASSED** | **PENDING HUMAN REVIEW** |
| 12 | `12_low_register_passage` | 1.35 MB | `-29.49 / -15.80` | `-29.47 / -15.73` | `0.02 dB` | `1a7ed7031296d638` | `9d1fe530226b79fa` | **PASSED** | **PENDING HUMAN REVIEW** |

*Additional Mobile A/B renders exported to `.local-assets/salamander-grand-v3/listening-renders/mobile-ab/` comparing `opus` (48k full) vs `candA-48k-stereo-taper6s` vs `candB-48k-mono-taper6s` vs `candC-24k-stereo-taper6s` on pieces #4, #10, and #11.*

---

## 2. Objective Signal & Codec Parity Findings (`PASSED`)

- **Zero Clipping & Zero NaN/Inf:** `0` clipped samples across all 24 renders (`12` Opus + `12` AAC); highest peak `-1.49 dBFS` on 6-voice `ff` chords.
- **Opus 96k vs AAC 128k Signal Parity:** RMS difference is `<= 0.06 dB` across all 12 pieces (`<= 0.02 dB` on 10 of 12 pieces), confirming consistent loudness calibration across Chromium/Firefox (Opus) and Safari/iOS (AAC).
- **Dynamic Range Fidelity:** `19.59 dB` measured separation between `07_soft_dynamics_pp` (`-39.25 dBFS`) and `08_strong_dynamics_ff` (`-19.66 dBFS`).
- **Known Acoustic Scope Limit (v1.0.0):** Sympathetic string resonance release layers and mechanical pedal/hammer noise layers are not yet triggered in v1.0.0 manifests; damper cutoff uses exponential Web Audio gain ramps (`releaseSeconds: 0.18`).

---

## 3. Repeatable Controlled Human Listening Protocol (**`PENDING HUMAN REVIEW`**)

### Session Metadata Record (To Be Completed by Human Reviewer)
| Field | Recorded Value |
| :--- | :--- |
| **Reviewer Name & Role** | *PENDING HUMAN REVIEW* |
| **Evaluation Date (ISO-8601)** | *PENDING HUMAN REVIEW* |
| **Primary Listening Device** | *PENDING HUMAN REVIEW (e.g., Studio Headphones — model, impedance, DAC/interface)* |
| **Secondary Listening Device** | *PENDING HUMAN REVIEW (e.g., Laptop speakers / Mobile phone speakers)* |
| **Listening Environment** | *PENDING HUMAN REVIEW (e.g., Quiet treated studio / Home office, playback SPL level)* |
| **Audition Method** | Run `node scripts/piano-samples/serve-qa-workbench.mjs`, open `http://127.0.0.1:4571/`, audition all 12 Opus & AAC pairs + `mobile-ab/` WAVs |

### Human Evaluation Scorecard (Scale: `1 = Unacceptable`, `2 = Poor`, `3 = Acceptable for Beta`, `4 = Good`, `5 = Commercial Reference`; Gate Requires `>= 3` on Every Row and `0` Blocking Artifacts)

| Evaluation Criterion | Pieces to Audition | Score (1–5) | Status | Reviewer Notes / Defect IDs |
| :--- | :--- | :---: | :---: | :--- |
| 1. Hammer attack realism & transient crispness | #2, #6, #8 | — | **PENDING HUMAN REVIEW** | *Not yet auditioned* |
| 2. Velocity transition smoothness (`v4 -> v10 -> v15`) | #6, #7, #8 | — | **PENDING HUMAN REVIEW** | *Check for audible timbral jump at velocity 52/53 and 96/97* |
| 3. Pitch continuity across `±1/±2` semitone zones | #1, #2, #5, #11, #12 | — | **PENDING HUMAN REVIEW** | *Listen for formant shift across minor-third zone boundaries* |
| 4. Natural decay smoothness & tail cleanliness | #10, #12 | — | **PENDING HUMAN REVIEW** | *Check for abrupt cutoff, loop artifacts, or noise floor* |
| 5. Note release envelope naturalness (no clicks/pops) | #2, #3, #6 | — | **PENDING HUMAN REVIEW** | *Check fast 16th-note staccato & repeated-note overlaps* |
| 6. Sustain pedal (CC64) phrase hold & clean lift | #9 | — | **PENDING HUMAN REVIEW** | *Verify clean chord clearing at phrase boundary* |
| 7. Chord blending & harmonic clarity (no muddiness) | #3, #4, #8, #12 | — | **PENDING HUMAN REVIEW** | *Check 10-voice chord balance and bass definition* |
| 8. Opus 96k vs AAC 128k codec transparency (A/B) | #1, #7, #10, #11 | — | **PENDING HUMAN REVIEW** | *Check for pre-echo, high-frequency smearing, or noise pumping* |
| 9. Mobile candidate A/B (`48k-full` vs `48k-taper6s` vs `mono` vs `24k`) | `mobile-ab/` (#4, #10, #11) | — | **PENDING HUMAN REVIEW** | *Required BEFORE considering any default mobile profile change* |

**Final Human Listening Sign-Off:** **`PENDING HUMAN REVIEW`** *(Blocking Beta Ready)*
