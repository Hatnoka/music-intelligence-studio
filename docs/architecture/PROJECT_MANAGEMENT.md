# Project Management Architecture — Music Intelligence Studio

**Status:** Phase 04.2 Implemented & Verified on Live PostgreSQL 17  
**Migration:** `20261215000006_project_lifecycle_type_activity`

---

## 1. Project Lifecycle Diagram

```mermaid
stateDiagram-v2
    [*] --> ACTIVE: POST /workspaces/:id/projects (FOR UPDATE workspace quota + creator OWNER)
    ACTIVE --> ACTIVE: PATCH /:projectId (FOR UPDATE project row)
    ACTIVE --> ARCHIVED: POST /:projectId/archive (edits blocked)
    ARCHIVED --> ACTIVE: POST /:projectId/restore
    ACTIVE --> DELETED: DELETE /:projectId (Soft delete + 30-day retention_expires_at)
    ARCHIVED --> DELETED: DELETE /:projectId (Soft delete + 30-day retention_expires_at)
    DELETED --> ACTIVE: POST /:projectId/restore (within retention window)
```

---

## 2. Updated ERD (Project Domain + Future Attachment Points)

```mermaid
erDiagram
    WORKSPACES ||--o{ PROJECTS : "owns (FORCE RLS)"
    PROJECTS ||--o{ PROJECT_MEMBERS : "collaborators (composite FK + FORCE RLS)"
    PROJECTS ||--o{ PROJECT_ACTIVITIES : "user-facing activity feed (composite FK + FORCE RLS)"
    PROJECTS ||--o{ PROJECT_SOURCES : "future media sources (composite FK)"
    PROJECTS ||--o{ SCORES : "future Music IR scores (composite FK)"
    PROJECTS ||--o{ TRANSCRIPTION_JOBS : "future AI jobs (composite FK)"
```

---

## 3. Project RBAC Matrix (Workspace Role Ceiling + Project Role)

Effective permissions are always `WorkspaceRoleCeiling ∩ ProjectMembershipRole`:

| Permission | WS OWNER | WS ADMIN | WS EDITOR (Project OWNER) | WS EDITOR (Non-Member) | WS MEMBER (Project EDITOR) | WS VIEWER (Any) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `project.create` | Yes | Yes | Yes | Yes | No | No |
| `project.read` | Yes | Yes | Yes | Yes | Yes | Yes |
| `project.update` | Yes | Yes | Yes | **No** | Yes | **No** |
| `project.archive` / `restore` | Yes | Yes | Yes | No | **No** | **No** |
| `project.delete` | Yes | Yes | Yes | No | **No** | **No** |
| `project.manage_members` | Yes | Yes | Yes | No | **No** | **No** |
| `project.transfer_ownership` | Yes | Only if Project OWNER | Yes | No | **No** | **No** |

- Assigning a Workspace `VIEWER` as Project `EDITOR` or `OWNER`, or a Workspace `MEMBER` as Project `OWNER`, is rejected with `403 PROJECT_ROLE_EXCEEDS_WORKSPACE_CEILING`.
- Removing a user from a Workspace atomically deletes their `project_members` rows in that Workspace and immediately revokes all Project access on their next request via `TenantContextService`.

---

## 4. API Specification (v1)

- `POST /api/v1/workspaces/:workspaceId/projects` — Create project (quota locked, creator becomes Project `OWNER`)
- `GET /api/v1/workspaces/:workspaceId/projects` — Paginated, searchable, filterable (`status`, `projectType`), sortable (`updatedAt`, `createdAt`, `title`) list
- `GET /api/v1/workspaces/:workspaceId/projects/:projectId` — Project detail + recent `project_activities` + caller's effective `permissions[]`
- `PATCH /api/v1/workspaces/:workspaceId/projects/:projectId` — Update active project metadata
- `POST /api/v1/workspaces/:workspaceId/projects/:projectId/archive` — Archive active project
- `POST /api/v1/workspaces/:workspaceId/projects/:projectId/restore` — Restore archived or soft-deleted (within retention) project
- `DELETE /api/v1/workspaces/:workspaceId/projects/:projectId` — Soft-delete with 30-day retention (no destructive cascade on future media/Music IR)
- `GET / POST / PATCH / DELETE /api/v1/workspaces/:workspaceId/projects/:projectId/members[/:memberId]` — Project collaborator management (workspace members only)
- `POST /api/v1/workspaces/:workspaceId/projects/:projectId/transfer-ownership` — Concurrency-safe (`FOR UPDATE`) atomic project ownership transfer
