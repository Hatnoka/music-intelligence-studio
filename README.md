# Music Intelligence Studio

**Music Intelligence Studio** is a commercial, AI-powered music transcription and structured score editing SaaS platform. Launch priority is high-accuracy **piano audio transcription** backed by a canonical **Music Intermediate Representation (Music IR)**, Verovio sheet music rendering, an interactive HTML5 Canvas piano roll, and Tone.js synchronized playback.

> **Current Stage:** Engineering Foundation Complete (Architecture, Security, Database, Backup/DR documentation, and Monorepo workspace skeleton). Business features (auth, payments, AI inference, production DB migrations) will begin in Phase 1 following architectural review.

---

## Architecture at a Glance

- **Monorepo:** PNPM Workspaces + Turborepo
- **Customer Web App (`apps/web`):** Next.js, React, TypeScript, Tailwind CSS, shadcn/ui, Zustand, TanStack Query, Verovio, Tone.js, Custom Canvas Piano Roll
- **Admin Dashboard (`apps/admin`):** Independent Next.js app with mandatory MFA & governance controls
- **Editorial CMS (`apps/studio`):** Sanity Studio (marketing, docs, changelog)
- **Core Backend (`apps/api`):** NestJS Modular Monolith (11 domain modules), Prisma, PostgreSQL (with RLS), Redis + BullMQ, Transactional Outbox
- **AI Service (`services/ai-transcription`):** Independent Python 3.11 FastAPI service, FFmpeg, Librosa, extensible model provider interface (initial candidate: Spotify Basic Pitch)
- **Shared Packages (`packages/*`):** `@mis/music-ir`, `@mis/shared-types`, `@mis/ui`, `@mis/config-typescript`, `@mis/config-eslint`

---

## Documentation Index

| Category | Document | Description |
| :--- | :--- | :--- |
| **Requirements** | [PRODUCT_OVERVIEW.md](docs/requirements/PRODUCT_OVERVIEW.md) | Vision, personas, phased roadmap, product principles |
| **Requirements** | [SRS.md](docs/requirements/SRS.md) | Functional & non-functional requirements |
| **Architecture** | [SYSTEM_ARCHITECTURE.md](docs/architecture/SYSTEM_ARCHITECTURE.md) | System topology, modular monolith domains, upload & outbox flows |
| **Architecture** | [ARCHITECTURE_DECISIONS.md](docs/architecture/ARCHITECTURE_DECISIONS.md) | ADRs, verified package compatibility, open decisions & trade-offs |
| **Architecture** | [PROJECT_STRUCTURE.md](docs/architecture/PROJECT_STRUCTURE.md) | Repository layout & module boundary rules |
| **Standards** | [DEVELOPMENT_STANDARDS.md](docs/architecture/DEVELOPMENT_STANDARDS.md) | Strict TS/Python, API errors, testing, CI & Git gates |
| **Database** | [DATABASE_DESIGN.md](docs/database/DATABASE_DESIGN.md) | ER diagram, table specs, double-entry ledger, PostgreSQL RLS |
| **Security** | [SECURITY_ARCHITECTURE.md](docs/security/SECURITY_ARCHITECTURE.md) | Auth, Argon2id, MFA, RBAC, private S3, webhooks, OWASP ASVS |
| **Resilience** | [BACKUP_AND_DISASTER_RECOVERY.md](docs/backup/BACKUP_AND_DISASTER_RECOVERY.md) | PITR, WAL archiving, RPO/RTO targets, immutable backups, restore drills |

---

## Local Prerequisites

- **Node.js:** `>= 22.0.0`
- **PNPM:** `>= 10.0.0` (configured with `pnpm@12.6.0`)
- **Docker & Docker Compose:** For local PostgreSQL 17, Redis 8, and MinIO (S3-compatible private storage)
- **Python:** `3.11` (for `services/ai-transcription`; containerized in `services/ai-transcription/Dockerfile`)

---

## Getting Started (Foundation Phase)

1. **Configure local environment variables** (never commit `.env`):
   ```bash
   cp .env.example .env
   cp services/ai-transcription/.env.example services/ai-transcription/.env
   ```
2. **Start local infrastructure (PostgreSQL, Redis, MinIO):**
   ```bash
   pnpm infra:up
   ```
3. **Stop local infrastructure:**
   ```bash
   pnpm infra:down
   ```

> **Note:** Full runtime dependencies (`next`, `nestjs`, `prisma`, `verovio`, `tone`, `basic-pitch`, etc.) are intentionally not installed during the foundation phase and will be added in Phase 1 after architectural approval.
