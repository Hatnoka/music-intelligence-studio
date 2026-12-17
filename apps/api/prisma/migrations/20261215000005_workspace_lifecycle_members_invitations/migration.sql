-- =============================================================================
-- Migration 0005: Workspace Lifecycle, Member Status, Invitation Lifecycle,
-- Active Workspace Session Tracking, Partial Unique Pending Invite Index & RLS
-- Additive-only migration; preserves Migrations 0001-0004 intact.
-- =============================================================================

-- 1. Lifecycle Enums
CREATE TYPE "WorkspaceStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'ARCHIVED');
CREATE TYPE "WorkspaceMemberStatus" AS ENUM ('ACTIVE', 'SUSPENDED');
CREATE TYPE "WorkspaceInvitationStatus" AS ENUM ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'REVOKED');

-- 2. Workspaces Lifecycle & Metadata Columns
ALTER TABLE "workspaces"
  ADD COLUMN "description" TEXT,
  ADD COLUMN "logo_url" TEXT,
  ADD COLUMN "status" "WorkspaceStatus" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "archived_at" TIMESTAMPTZ(6),
  ADD COLUMN "suspended_at" TIMESTAMPTZ(6);

CREATE INDEX "workspaces_status_idx" ON "workspaces" ("status");

-- 3. Workspace Members Status Column
ALTER TABLE "workspace_members"
  ADD COLUMN "status" "WorkspaceMemberStatus" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "suspended_at" TIMESTAMPTZ(6);

CREATE INDEX "workspace_members_workspace_id_status_idx"
  ON "workspace_members" ("workspace_id", "status");

-- 4. Workspace Invitations Lifecycle Columns & Duplicate Pending Guard
ALTER TABLE "workspace_invitations"
  ADD COLUMN "status" "WorkspaceInvitationStatus" NOT NULL DEFAULT 'PENDING',
  ADD COLUMN "declined_at" TIMESTAMPTZ(6),
  ADD COLUMN "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX "workspace_invitations_workspace_id_status_idx"
  ON "workspace_invitations" ("workspace_id", "status");

-- Prevent duplicate PENDING invitations for the same (workspace_id, normalized email)
CREATE UNIQUE INDEX "idx_workspace_invitations_unique_pending"
  ON "workspace_invitations" ("workspace_id", LOWER("email"))
  WHERE "status" = 'PENDING';

-- 5. Active Workspace Tracking on Sessions
ALTER TABLE "sessions"
  ADD COLUMN "active_workspace_id" UUID;

-- 6. Refined RLS Policy on workspace_invitations:
-- Allows workspace members (via app.current_workspace_id) OR exact invitee token lookup
-- (via transaction-local app.current_invitation_token_hash) without bypassing RLS.
DROP POLICY IF EXISTS tenant_isolation_policy ON workspace_invitations;
CREATE POLICY tenant_isolation_policy ON workspace_invitations
  USING (
    workspace_id = current_tenant_workspace_id()
    OR token_hash = NULLIF(current_setting('app.current_invitation_token_hash', true), '')
  )
  WITH CHECK (
    workspace_id = current_tenant_workspace_id()
    OR token_hash = NULLIF(current_setting('app.current_invitation_token_hash', true), '')
  );

-- 7. Seed Granular Workspace RBAC Permissions (reusing existing permissions table)
INSERT INTO "permissions" ("code", "resource", "action", "description") VALUES
  ('workspace.read', 'workspace', 'read', 'View workspace details'),
  ('workspace.update', 'workspace', 'update', 'Update workspace settings'),
  ('workspace.archive', 'workspace', 'archive', 'Archive workspace'),
  ('workspace.restore', 'workspace', 'restore', 'Restore archived workspace'),
  ('workspace.suspend', 'workspace', 'suspend', 'Suspend or reactivate workspace'),
  ('workspace.transfer_ownership', 'workspace', 'transfer_ownership', 'Transfer workspace ownership'),
  ('workspace.members.read', 'workspace.members', 'read', 'List and view workspace members'),
  ('workspace.members.manage', 'workspace.members', 'manage', 'Update roles and remove workspace members'),
  ('workspace.invitations.read', 'workspace.invitations', 'read', 'List workspace invitations'),
  ('workspace.invitations.manage', 'workspace.invitations', 'manage', 'Create, resend, and revoke invitations')
ON CONFLICT ("code") DO NOTHING;
