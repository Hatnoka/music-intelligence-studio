# Row-Level Security (RLS) & Multi-Tenant Isolation — Music Intelligence Studio

**Status:** Implemented & Verified via Live PostgreSQL Integration Tests

---

## 1. PostgreSQL Role Separation

| Role | Purpose | Superuser | `BYPASSRLS` | Owns Tables | Notes |
| :--- | :--- | :---: | :---: | :---: | :--- |
| `mis_postgres_admin` | Local Docker bootstrap only | Yes | Yes | No (`public` transferred) | Never used by application or CI migrations |
| `mis_migrator` | Runs Prisma schema & SQL migrations | **No** | **No** | **Yes** | Owns `public` schema & all tables |
| `mis_app` | NestJS API & worker runtime role | **No** | **No** | **No** | Subject to `FORCE ROW LEVEL SECURITY`; `UPDATE`/`DELETE` revoked on `credit_transactions`, `audit_logs`, `score_revisions`, `_prisma_migrations` |
| `mis_backup` | Dedicated backup & WAL archiving | **No** | **No** | **No** | `pg_read_all_data`, `pg_read_all_settings`, `pg_backup_start/stop` only |

---

## 2. Transaction-Local Tenant Context (`TenantContextService`)

Implemented in [tenant-context.service.ts](file:///d:/music/apps/api/src/infrastructure/database/tenant-context.service.ts):

1. **Server-Side Membership Validation First:** `runAsWorkspaceMember(actorUserId, workspaceId, allowedRoles, fn)` queries `workspace_members` for `(workspaceId, actorUserId)` and validates `workspace.deletedAt === null` and role authorization **before** setting any tenant context. Frontend-supplied workspace IDs are never trusted blindly.
2. **Strictly Transaction-Local Context:** Executes:
   ```sql
   SELECT set_config('app.current_workspace_id', $1, true);
   ```
   Because `is_local = true`, PostgreSQL automatically resets `app.current_workspace_id` upon `COMMIT` or `ROLLBACK`. Even with a single pooled connection (`maxPoolSize = 1`), tenant context **cannot leak** to subsequent requests.
3. **Fail-Closed Policy Function:**
   ```sql
   CREATE POLICY tenant_isolation_policy ON <table_name>
     USING (workspace_id = current_tenant_workspace_id())
     WITH CHECK (workspace_id = current_tenant_workspace_id());
   ```
   When `app.current_workspace_id` is unset or empty, `current_tenant_workspace_id()` returns `NULL`. Since `workspace_id = NULL` evaluates to `UNKNOWN` (false), all `SELECT` queries return 0 rows and all `INSERT`/`UPDATE`/`DELETE` operations fail closed.

---

## 3. Protected Tables (21 Tables with `FORCE ROW LEVEL SECURITY`)

`workspace_invitations`, `projects`, `project_members`, `media_assets`, `media_upload_sessions`, `project_sources`, `scores`, `score_revisions`, `score_metadata`, `tracks`, `measures`, `notes`, `transcription_jobs`, `transcription_inputs`, `transcription_outputs`, `job_events`, `subscriptions`, `credit_accounts`, `credit_transactions`, `credit_reservations`, `payment_transactions`.

In addition, **composite foreign keys `(parent_id, workspace_id)`** guarantee PostgreSQL rejects cross-tenant entity linking even outside RLS.

---

## 4. Privileged Operations & Intentional Non-RLS Tables

The following tables are intentionally **not** restricted by workspace RLS, with explicit justification and controls:

| Table / Operation | Reason | Control Mechanism |
| :--- | :--- | :--- |
| `users`, `user_profiles`, `sessions`, `oauth_accounts`, `roles`, `permissions`, `user_roles` | Identity exists above/across workspaces (a user can belong to multiple workspaces). | Scoped by authenticated `userId` and platform RBAC in `identity-access`. |
| `workspaces`, `workspace_members` | Required to validate membership *before* establishing `app.current_workspace_id`. | Queried strictly by `(workspace_id, user_id)` in `TenantContextService`. |
| `plans`, `ai_models`, `model_versions` | Global read-only catalog shared across all tenants. | Admin-only write access in Phase 03+. |
| `payment_webhook_events` | Inbound webhooks arrive before workspace resolution and must be deduplicated globally by `(provider, provider_event_id)`. | Signature verification + internal webhook processor only. |
| `outbox_events` | Outbox Relay polls unpublished events across all workspaces (`FOR UPDATE SKIP LOCKED`) to dispatch to BullMQ. | Internal infrastructure relay only; never directly exposed via user APIs. |
| `audit_logs` | Supports platform-wide security investigations (`workspace_id` nullable for global auth/admin events). | Append-only (`REVOKE UPDATE, DELETE` + trigger); read restricted to `SECURITY_AUDITOR` / `SUPER_ADMIN` or workspace owners scoped by `workspace_id`. |
| `mis_backup` role (`pg_read_all_data`) | Required for physical/logical backup of all tenant data. | Isolated credentials, read-only, never used by API runtime. |
