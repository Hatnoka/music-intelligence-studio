# `@mis/api` — NestJS Modular Monolith

Core transactional API and orchestration engine for Music Intelligence Studio.

## Domain Module Boundaries (`src/modules/`)

1. `identity-access/` — Authentication, sessions, MFA, RBAC
2. `workspace/` — Personal & team workspaces, memberships, tenant isolation
3. `project/` — Musical projects, metadata, sharing
4. `media/` — Private S3 uploads, media validation, verification state machine
5. `music/` — Canonical Music IR persistence, revisions, exports (MIDI/MusicXML/PDF)
6. `transcription/` — Transcription job lifecycle, transactional outbox dispatch
7. `ai-integration/` — HTTP/queue adapter to Python AI service & provider registry
8. `billing-credits/` — Double-entry credit ledger, usage metering, idempotent transactions
9. `subscription/` — Plans, entitlements, payment webhooks
10. `notification/` — Email, in-app, and webhook notifications
11. `audit-governance/` — Immutable security & compliance audit logs

Shared technical layers live in `src/infrastructure/` (Prisma, BullMQ, Outbox Relay, S3, OpenTelemetry/Sentry) and `src/common/`.
