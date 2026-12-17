# Project Structure — Music Intelligence Studio

This repository uses **PNPM Workspaces** and **Turborepo** to manage TypeScript applications and shared packages alongside an independent Python AI service and infrastructure definitions.

---

## Top-Level Directory Map

```text
music-intelligence-studio/
├── apps/
│   ├── web/                       # Customer Next.js App Router studio UI
│   │   ├── src/app/               # Routes, layouts, server components
│   │   ├── src/features/          # Studio (Verovio, Canvas Piano Roll, Tone.js), Projects, Billing
│   │   └── src/lib/               # API client, Zustand stores, TanStack Query setup
│   ├── admin/                     # Independent Next.js Admin Dashboard (MFA + Governance)
│   │   ├── src/app/               # Admin routes
│   │   └── src/features/          # Users, Workspaces, Jobs, Credits, Audit Logs
│   ├── studio/                    # Sanity Studio CMS (marketing, docs, changelog)
│   │   └── schemas/               # Sanity document & object schemas
│   └── api/                       # NestJS Modular Monolith Backend
│       ├── prisma/                # Prisma schema, RLS SQL policies, migrations (Phase 1+)
│       └── src/
│           ├── common/            # Shared guards, pipes, filters, decorators, error codes
│           ├── infrastructure/    # Technical adapters (never domain logic)
│           │   ├── database/      # Prisma client, tenant RLS context runner
│           │   ├── queue/         # BullMQ queue & worker registration
│           │   ├── outbox/        # Transactional Outbox publisher/relay
│           │   ├── storage/       # Private S3 presigned URL & verification client
│           │   └── observability/ # Structured logger, OpenTelemetry, Sentry
│           └── modules/           # 11 strict domain boundaries
│               ├── identity-access/
│               ├── workspace/
│               ├── project/
│               ├── media/
│               ├── music/
│               ├── transcription/
│               ├── ai-integration/
│               ├── billing-credits/
│               ├── subscription/
│               ├── notification/
│               └── audit-governance/
├── services/
│   └── ai-transcription/          # Independent Python 3.11 FastAPI AI Service
│       ├── app/
│       │   ├── api/               # Internal FastAPI routers & auth middleware
│       │   ├── audio/             # FFmpeg decoding & Librosa preprocessing
│       │   ├── providers/         # Extensible TranscriptionProvider interface (Basic Pitch, etc.)
│       │   └── ir/                # Raw model output -> Canonical Music IR serializer
│       ├── tests/                 # Pytest unit & contract tests
│       ├── Dockerfile             # Pinned python:3.11-slim + ffmpeg + non-root user
│       └── pyproject.toml         # Python packaging, Ruff, Mypy strict config
├── packages/
│   ├── music-ir/                  # @mis/music-ir — Canonical Music IR types & validators
│   ├── shared-types/              # @mis/shared-types — API DTOs, enums, error envelopes
│   ├── ui/                        # @mis/ui — Shared Tailwind + shadcn/ui primitives
│   ├── config-typescript/         # @mis/config-typescript — Strict tsconfig presets
│   └── config-eslint/             # @mis/config-eslint — Shared ESLint flat config
├── docs/
│   ├── requirements/              # PRODUCT_OVERVIEW.md, SRS.md
│   ├── architecture/              # SYSTEM_ARCHITECTURE.md, ADRs, PROJECT_STRUCTURE.md, DEV_STANDARDS.md
│   ├── database/                  # DATABASE_DESIGN.md
│   ├── security/                  # SECURITY_ARCHITECTURE.md
│   └── backup/                    # BACKUP_AND_DISASTER_RECOVERY.md
├── infra/
│   ├── terraform/                 # Infrastructure-as-Code definitions (Phase 1+)
│   └── backup-scripts/            # Backup verification & restore-drill runbooks/scripts
├── .github/
│   └── workflows/
│       └── ci.yml                 # CI pipeline (lint, typecheck, test, secret & dep scanning)
├── docker-compose.yml             # Local dev stack (PostgreSQL 17, Redis 8, MinIO)
├── pnpm-workspace.yaml            # PNPM workspace definition
├── turbo.json                     # Turborepo task pipeline
├── package.json                   # Root workspace scripts
└── README.md                      # Onboarding & repository guide
```

---

## Module Boundary Enforcement Rules

1. **No Cross-Module Database Queries:** `apps/api/src/modules/transcription` must NEVER query `credit_ledger_entries` directly; it must call `BillingCreditsService` (exported by `billing-credits`).
2. **No Business Logic in `infrastructure/`:** `infrastructure/` provides technical capabilities (Prisma, S3, BullMQ, Outbox, OTel) and must never import from `modules/`.
3. **No Runtime Coupling Between `apps/web` and `apps/api` Internals:** Frontend apps only import shared contracts from `@mis/shared-types` and `@mis/music-ir`, never NestJS modules or Prisma types.
4. **Python Service Isolation:** `services/ai-transcription` is intentionally excluded from `pnpm-workspace.yaml` and managed via `pyproject.toml` + Docker so Python 3.11 and ML dependencies stay isolated from the Node.js toolchain.
