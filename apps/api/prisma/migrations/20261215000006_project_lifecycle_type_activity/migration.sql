-- =============================================================================
-- Migration 0006: Project Lifecycle, Extensible Project Type, Project Activity
-- Feed (RLS-Enforced + Composite Tenant FK), and Granular Project Permissions
-- Additive-only migration; preserves Migrations 0001-0005 intact.
-- =============================================================================

CREATE TYPE "ProjectStatus" AS ENUM ('ACTIVE', 'ARCHIVED', 'DELETED');

ALTER TABLE "projects"
  ADD COLUMN "project_type" VARCHAR(64) NOT NULL DEFAULT 'PIANO_TRANSCRIPTION',
  ADD COLUMN "status" "ProjectStatus" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "cover_image_url" TEXT,
  ADD COLUMN "updated_by_user_id" UUID,
  ADD COLUMN "retention_expires_at" TIMESTAMPTZ(6);

CREATE INDEX "projects_workspace_id_status_updated_at_idx"
  ON "projects" ("workspace_id", "status", "updated_at" DESC);

CREATE INDEX "projects_workspace_id_project_type_idx"
  ON "projects" ("workspace_id", "project_type");

-- Separate user-facing Project Activity Feed from security audit_logs
CREATE TABLE "project_activities" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "workspace_id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "actor_user_id" UUID,
  "activity_type" VARCHAR(64) NOT NULL,
  "summary" VARCHAR(300) NOT NULL,
  "metadata_json" JSONB,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "project_activities_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "project_activities_project_id_workspace_id_fkey"
    FOREIGN KEY ("project_id", "workspace_id")
    REFERENCES "projects"("id", "workspace_id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "project_activities_workspace_id_project_id_created_at_idx"
  ON "project_activities" ("workspace_id", "project_id", "created_at" DESC);

-- Enforce PostgreSQL FORCE ROW LEVEL SECURITY on project_activities
ALTER TABLE "project_activities" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "project_activities" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_policy ON "project_activities"
  USING (workspace_id = current_tenant_workspace_id())
  WITH CHECK (workspace_id = current_tenant_workspace_id());

-- Grant least-privilege append-only access on project_activities to mis_app
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mis_app') THEN
    GRANT SELECT, INSERT ON "project_activities" TO mis_app;
  END IF;
END
$$;

-- Seed granular Project RBAC permissions (reusing existing permissions table)
INSERT INTO "permissions" ("code", "resource", "action", "description") VALUES
  ('project.create', 'project', 'create', 'Create new projects in a workspace'),
  ('project.read', 'project', 'read', 'View project details and activity'),
  ('project.update', 'project', 'update', 'Update project metadata and settings'),
  ('project.archive', 'project', 'archive', 'Archive active projects'),
  ('project.restore', 'project', 'restore', 'Restore archived or soft-deleted projects'),
  ('project.delete', 'project', 'delete', 'Soft-delete projects'),
  ('project.manage_members', 'project', 'manage_members', 'Manage project collaborators and roles'),
  ('project.transfer_ownership', 'project', 'transfer_ownership', 'Transfer project ownership')
ON CONFLICT ("code") DO NOTHING;
