# Database Design — Music Intelligence Studio

**Status:** Phase 02 Implemented & Verified  
**Primary Engine:** PostgreSQL 17.12 (Local Docker + pgBackRest 2.60.1; Target Managed Cloud PG 17/18)  
**ORM & Migrations:** Prisma `7.10.1` + `@prisma/adapter-pg` + Raw SQL Security/Trigger Migrations  
**Schema Source of Truth:** [schema.prisma](file:///d:/music/apps/api/prisma/schema.prisma)

---

## 1. Architectural Highlights

1. **Normalized 38-Table Relational Model:** Covers all 8 core SaaS domains (`Identity`, `Workspace`, `Project`, `Media`, `Music`, `Transcription`, `Billing & Credits`, `Governance & Outbox`) without stuffing relational entities into unstructured JSON blobs.
2. **Strict Data Types:**
   - **UUID** (`@db.Uuid`, `gen_random_uuid()` DB default) for all primary and foreign keys.
   - **`NUMERIC(19, 4)`** for all monetary amounts (`plans.price_monthly`, `plans.price_yearly`, `payment_transactions.amount`). Floating point is strictly prohibited for money.
   - **`BIGINT`** for integer credit units and byte sizes.
   - **`TIMESTAMPTZ(6)`** for all timestamps.
3. **Cross-Tenant Foreign Key Enforcement:** All child tenant tables reference parent tenant tables via **composite foreign keys `(parent_id, workspace_id)`** against parent `UNIQUE(id, workspace_id)`. PostgreSQL itself rejects cross-tenant links with error `23503`.
4. **Role Separation & RLS Defense-in-Depth:**
   - `mis_migrator`: Owns `public` schema and all tables; runs Prisma migrations; `NOSUPERUSER`.
   - `mis_app`: Runtime application role; `NOSUPERUSER`, `NOBYPASSRLS`, does NOT own protected tables; `UPDATE`/`DELETE` revoked on append-only/immutable tables (`credit_transactions`, `audit_logs`, `score_revisions`).
   - `mis_backup`: Dedicated read-only backup & WAL archiving role with separate credentials.
   - **21 workspace-owned tables** enforce `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` using transaction-local `set_config('app.current_workspace_id', ..., true)`.
5. **Double-Entry Credit Ledger & Transactional Outbox:** Enforced via PostgreSQL triggers, `DEFERRABLE INITIALLY DEFERRED` journal-balance constraint triggers, idempotency keys, and `FOR UPDATE SKIP LOCKED` outbox polling.

---

## 2. Domain Table Summary (38 Tables)

| Domain | Tables | RLS Enforced |
| :--- | :--- | :--- |
| **Identity** | `users`, `user_profiles`, `roles`, `permissions`, `role_permissions`, `user_roles`, `sessions`, `oauth_accounts` | Global / user-scoped |
| **Workspace** | `workspaces`, `workspace_members`, `workspace_invitations` | `workspace_invitations` |
| **Project** | `projects`, `project_members` | All (2) |
| **Media** | `media_assets`, `media_upload_sessions`, `project_sources` | All (3) |
| **Music** | `scores`, `score_revisions`, `score_metadata`, `tracks`, `measures`, `notes` | All (6) |
| **Transcription** | `ai_models`, `model_versions`, `transcription_jobs`, `transcription_inputs`, `transcription_outputs`, `job_events` | Tenant tables (4); `ai_models`/`model_versions` global |
| **Billing** | `plans`, `subscriptions`, `credit_accounts`, `credit_transactions`, `credit_reservations`, `payment_transactions`, `payment_webhook_events` | Tenant tables (5); `plans`/`payment_webhook_events` global |
| **Governance** | `audit_logs`, `outbox_events`, `notifications` | Append-only / relay-managed (documented in `ROW_LEVEL_SECURITY.md`) |

---

## 3. Related Database Documentation

- [ERD.md](file:///d:/music/docs/database/ERD.md) — Full Entity-Relationship Diagrams by domain.
- [DATA_DICTIONARY.md](file:///d:/music/docs/database/DATA_DICTIONARY.md) — Table-by-table column, key, constraint, and deletion policy catalog.
- [ROW_LEVEL_SECURITY.md](file:///d:/music/docs/database/ROW_LEVEL_SECURITY.md) — PostgreSQL roles, RLS policies, transaction context, and privileged bypass documentation.
- [CREDIT_LEDGER.md](file:///d:/music/docs/database/CREDIT_LEDGER.md) — Double-entry credit ledger, reservations, triggers, and reconciliation.
- [MUSIC_REVISION_STORAGE.md](file:///d:/music/docs/database/MUSIC_REVISION_STORAGE.md) — Immutable score revisions and hybrid PostgreSQL/Object Storage consistency strategy.
- [BACKUP_AND_DISASTER_RECOVERY.md](file:///d:/music/docs/backup/BACKUP_AND_DISASTER_RECOVERY.md) — Local pgBackRest workflow and production cloud WORM backup architecture.
