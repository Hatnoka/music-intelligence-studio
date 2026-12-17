# Product Overview — Music Intelligence Studio

**Status:** Draft — Foundation Baseline  
**Target Market:** Commercial SaaS (Individual Musicians, Educators, Arrangers, Music Studios)  
**Primary Launch Capability:** High-Accuracy Piano Audio Transcription & Interactive Score Editing

---

## 1. Executive Vision

**Music Intelligence Studio** is a commercial, AI-powered music transcription, notation, and editing SaaS platform. It combines the streamlined, high-precision audio-to-sheet-music experience of **Songscription.ai** with the structured, revisioned, content-first workspace philosophy of **Sanity.io**.

Rather than treating sheet music as a static, one-off export from an AI model, Music Intelligence Studio treats every musical piece as a **structured, versioned digital asset** backed by a canonical **Music Intermediate Representation (Music IR)**. This enables seamless synchronized views across sheet music (Verovio), interactive piano roll (HTML5 Canvas), and low-latency audio playback (Tone.js), with full revision history and multi-format export (MIDI, MusicXML, PDF).

---

## 2. Target User Personas

| Persona | Primary Goals | Key Needs |
| :--- | :--- | :--- |
| **Solo Pianist / Hobbyist** | Transcribe piano recordings into playable sheet music quickly. | Accurate note/rhythm transcription, hand separation (left/right staff), synchronized playback, PDF export. |
| **Music Educator & Transcriber** | Prepare clean, pedagogical arrangements for students. | Fast post-transcription editing (pitch, duration, key/time signature, fingering), revision history, printable PDFs. |
| **Composer / Producer** | Capture improvisations and move them into a DAW. | High-precision MIDI export (with velocity & sustain pedal), interactive piano roll, fast iteration. |
| **Music Studio / Team** | Collaborate on shared catalogs of transcriptions and arrangements. | Multi-user team workspaces, role-based permissions, shared credit pools, audit trail. |
| **Platform Administrator** | Operate the commercial SaaS reliably and securely. | Independent Admin Dashboard, job queue visibility, billing/credit support, abuse/security monitoring. |

---

## 3. Product Scope & Phased Roadmap

### Phase 1 — Core Piano Transcription MVP (Launch Priority)
- User registration, secure authentication, personal workspaces.
- Private, verified audio upload (WAV, MP3, FLAC, M4A) with duration/size limits.
- Asynchronous AI piano transcription pipeline (Spotify Basic Pitch initial provider, extensible provider abstraction).
- Canonical Music IR generation and persistence.
- Interactive studio view: Verovio sheet music rendering + custom Canvas piano roll + Tone.js synchronized playback.
- Core editing operations (note pitch/onset/duration, tempo, key/time signature, undo/redo, revision snapshots).
- Export to MIDI, MusicXML, and PDF.
- Subscription plans, credit metering, and payment integration.
- Sanity CMS for marketing pages, docs, and release notes.

### Phase 2 — Collaboration & Studio Scale
- Team workspaces with RBAC (Owner, Admin, Editor, Viewer).
- Project sharing, commenting, and revision diffing/restore.
- Independent Admin Dashboard (user/workspace support, credit adjustments, job retry, audit logs, security monitoring).
- Enhanced piano transcription models (e.g., dedicated piano-specialized neural models for pedaling, hand separation, and quantization).

### Phase 3 — AI Music Assistant & Multi-Instrument Expansion
- Context-aware AI Music Assistant (chord symbol analysis, difficulty simplification, fingering suggestions, transposition, practice loops).
- Multi-instrument / stem-separated transcription workflows.
- Public API / webhooks for enterprise and educational integrations.

---

## 4. Core Product Principles

1. **Piano Quality First:** Optimize transcription accuracy, onset/offset precision, polyphony handling, and grand-staff engraving for solo piano before broadening instrument scope.
2. **Structured Music as Source of Truth:** All views (sheet music, piano roll, audio playback, exports) derive from one canonical, versioned **Music IR**, eliminating drift between visual and audio representations.
3. **Commercial Reliability:** Financial transactions (subscriptions, credit deductions/refunds) are idempotent and auditable; uploaded audio and user scores are durably protected against data loss.
4. **Tenant Isolation & Privacy:** User audio recordings and unpublished arrangements are strictly private by default, isolated per workspace, and never exposed via public storage buckets.
5. **Editorial Agility:** Marketing, pricing copy, help documentation, and announcements live in Sanity CMS so non-engineering teams can publish independently of application deployments.

---

## 5. Success Metrics (Initial Targets)

- **Transcription Pipeline Reliability:** >= 99.5% job completion rate for valid audio files.
- **Data Durability:** Zero acknowledged-upload data loss; RPO <= 5 min (business data), RPO <= 1 min (billing ledger).
- **Studio Responsiveness:** Piano roll interaction at 60 FPS for typical 5-minute solo piano pieces (~2,000–5,000 notes).
- **Security Posture:** OWASP ASVS Level 2 alignment for customer flows; Level 3 controls (mandatory MFA, strict RBAC, immutable audit logs) for privileged admin operations.
