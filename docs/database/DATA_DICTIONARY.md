# Data Dictionary — Music Intelligence Studio

All primary keys are PostgreSQL `UUID` (`gen_random_uuid()` default). All timestamps are `TIMESTAMPTZ(6)`. All monetary fields use `NUMERIC(19, 4)`.

---

## 1. Identity Domain

| Table | Purpose | Key Constraints & Deletion Policy |
| :--- | :--- | :--- |
| `users` | Core user identity, Argon2id password hash, MFA flag, status | `UNIQUE(email)`; soft-delete via `deleted_at` |
| `user_profiles` | Display name, avatar URL, locale, timezone | `PK = user_id`; `ON DELETE CASCADE` from `users` |
| `roles` | Platform RBAC roles (`SUPER_ADMIN`, `SUPPORT_ADMIN`, etc.) | `UNIQUE(code)` |
| `permissions` | Fine-grained `resource:action` capabilities | `UNIQUE(code)`, `UNIQUE(resource, action)` |
| `role_permissions` | Relational mapping between roles and permissions | Composite `PK(role_id, permission_id)`; `CASCADE` |
| `user_roles` | Platform role assignments per user | `UNIQUE(user_id, role_id)`; `RESTRICT` on role delete |
| `sessions` | Rotating refresh token sessions & token family tracking | `UNIQUE(refresh_token_hash)`; `CASCADE` from `users` |
| `oauth_accounts` | External OAuth/OIDC provider links | `UNIQUE(provider, provider_account_id)`; `CASCADE` |

## 2. Workspace & Project Domains

| Table | Purpose | Key Constraints & Deletion Policy |
| :--- | :--- | :--- |
| `workspaces` | Personal and team tenant roots | `UNIQUE(slug)`; `RESTRICT` on owner delete; soft-delete `deleted_at` |
| `workspace_members` | Server-verified workspace membership & RBAC role | `UNIQUE(workspace_id, user_id)`; `CASCADE` |
| `workspace_invitations` | Pending hashed workspace invite tokens *(RLS)* | `UNIQUE(token_hash)`; `CASCADE` from workspace |
| `projects` | Workspace-scoped musical projects *(RLS)* | `UNIQUE(id, workspace_id)` for composite tenant FKs |
| `project_members` | Fine-grained per-project member roles *(RLS)* | Composite FK `(project_id, workspace_id) -> projects(id, workspace_id)` |

## 3. Media Domain

| Table | Purpose | Key Constraints & Deletion Policy |
| :--- | :--- | :--- |
| `media_assets` | Private S3 audio objects + durability verification state *(RLS)* | `UNIQUE(storage_key)`, `UNIQUE(id, workspace_id)`, `CHECK(byte_size >= 0)` |
| `media_upload_sessions` | Presigned PUT upload session tracking & SHA-256 verification *(RLS)* | Composite FK to `media_assets(id, workspace_id)` |
| `project_sources` | Associates verified media assets with projects *(RLS)* | Composite FKs to both `projects` and `media_assets` (prevents cross-tenant links) |

## 4. Music Domain

| Table | Purpose | Key Constraints & Deletion Policy |
| :--- | :--- | :--- |
| `scores` | Musical score entity within a project *(RLS)* | `UNIQUE(id, workspace_id)`, composite FK to `projects` |
| `score_revisions` | Immutable versioned Music IR revisions (hybrid storage) *(RLS)* | `UNIQUE(score_id, revision_number)`, `CHECK` hybrid storage, **immutable trigger + REVOKE UPDATE/DELETE** |
| `score_metadata` | Normalized tempo (`NUMERIC(7,3)`), key, time signature, PPQ *(RLS)* | 1:1 composite FK to `score_revisions(id, workspace_id)` |
| `tracks` | Normalized instrument/grand-staff tracks per revision *(RLS)* | `UNIQUE(score_revision_id, track_index)` |
| `measures` | Normalized bar timeline & meter/key changes *(RLS)* | `UNIQUE(score_revision_id, measure_number)`, `CHECK(duration_ticks > 0)` |
| `notes` | Normalized MIDI notes (`0..127`), velocity (`1..127`), staff/voice *(RLS)* | Composite FKs to `score_revisions`, `tracks`, `measures`; strict range CHECKs |

## 5. Transcription Domain

| Table | Purpose | Key Constraints & Deletion Policy |
| :--- | :--- | :--- |
| `ai_models` | Extensible AI model catalog (e.g., `basic_pitch`) | `UNIQUE(code)` |
| `model_versions` | Versioned model runtimes (e.g., `python3.11-onnx`) | `UNIQUE(ai_model_id, version_tag)` |
| `transcription_jobs` | Durable PostgreSQL state machine for AI jobs *(RLS)* | `UNIQUE(id, workspace_id)`, `CHECK(progress_pct BETWEEN 0 AND 100)` |
| `transcription_inputs` | Verified audio inputs + tempo/key hints for a job *(RLS)* | Composite FKs to `transcription_jobs` and `media_assets` |
| `transcription_outputs` | Raw AI output artifacts stored in private S3 *(RLS)* | `UNIQUE(storage_key)`, composite FK to `transcription_jobs` |
| `job_events` | Immutable audit trail of job status transitions *(RLS)* | Composite FK to `transcription_jobs` |

## 6. Billing & Governance Domains

| Table | Purpose | Key Constraints & Deletion Policy |
| :--- | :--- | :--- |
| `plans` | Commercial SaaS subscription tiers | `UNIQUE(code)`, `price_monthly/yearly NUMERIC(19,4) >= 0` |
| `subscriptions` | Workspace active/historical subscriptions *(RLS)* | `UNIQUE(provider_subscription_id)` |
| `credit_accounts` | Balance projection (`posted_balance`, `reserved_balance`) *(RLS)* | `UNIQUE(workspace_id)`, `CHECK(posted_balance - reserved_balance >= 0)`, **direct balance update blocked by trigger** |
| `credit_transactions` | Append-only double-entry credit ledger *(RLS)* | `UNIQUE(idempotency_key, account_side)`, `CHECK(amount > 0)`, **balanced journal trigger + append-only trigger + REVOKE** |
| `credit_reservations` | Pending credit holds (`RESERVED -> CAPTURED\|RELEASED\|EXPIRED`) *(RLS)* | `UNIQUE(idempotency_key)`, state transition trigger |
| `payment_transactions` | Monetary payment records (`NUMERIC(19,4)`) *(RLS)* | `UNIQUE(provider, provider_transaction_id)`, `UNIQUE(idempotency_key)` |
| `payment_webhook_events` | Deduplicated signed webhook inbox | `UNIQUE(provider, provider_event_id)` |
| `audit_logs` | Append-only security & governance audit log | **Append-only trigger + REVOKE UPDATE/DELETE** |
| `outbox_events` | Transactional Outbox for reliable async dispatch | Partial index on `status = 'UNPUBLISHED'` for `FOR UPDATE SKIP LOCKED` |
| `notifications` | User/workspace notifications | Indexed on `(user_id, status, created_at DESC)` |
