# Workspace, Membership & Invitation Architecture — Music Intelligence Studio

**Status:** Phase 04.1 Implemented & Verified on Live PostgreSQL 17  
**Migration:** `20261215000005_workspace_lifecycle_members_invitations`

---

## 1. Workspace Lifecycle & Switching Flow

```mermaid
sequenceDiagram
    participant U as User (apps/web)
    participant API as WorkspacesController / WorkspaceService
    participant TC as TenantContextService
    participant PG as PostgreSQL (mis_app + FORCE RLS)

    U->>API: POST /api/v1/workspaces/:workspaceId/switch (mis_web_access + x-csrf-token)
    API->>TC: runAsWorkspaceMember(userId, workspaceId, ['workspace.read'])
    TC->>PG: BEGIN TX -> SELECT workspace_members (status='ACTIVE') JOIN workspaces (status='ACTIVE', deleted_at IS NULL)
    alt Valid active membership
        TC->>PG: SELECT set_config('app.current_workspace_id', workspaceId, true)
        API->>PG: UPDATE sessions SET active_workspace_id = workspaceId
        API->>PG: INSERT audit_logs (WORKSPACE_SWITCHED)
        API-->>U: 200 OK { activeWorkspace, role, permissions }
    else Not a member / Suspended / Archived
        TC-->>U: 403 Forbidden (Zero RLS context established)
    end
```

---

## 2. Invitation Lifecycle Diagram

```mermaid
stateDiagram-v2
    [*] --> PENDING: POST /workspaces/:id/invitations (SHA-256 token_hash stored, EmailDeliveryPort)
    PENDING --> PENDING: POST /resend (rotates token_hash & expires_at; old token invalidated)
    PENDING --> ACCEPTED: POST /invitations/:token/accept (FOR UPDATE lock + strict email match -> creates membership)
    PENDING --> DECLINED: POST /invitations/:token/decline (FOR UPDATE lock + strict email match)
    PENDING --> REVOKED: POST /invitations/:id/revoke (OWNER/ADMIN)
    PENDING --> EXPIRED: expires_at <= NOW()
    ACCEPTED --> [*]
    DECLINED --> [*]
    REVOKED --> [*]
    EXPIRED --> [*]
```

---

## 3. Workspace RBAC Matrix (Unified with Existing `permissions` Table)

| Permission / Action | OWNER | ADMIN | EDITOR | MEMBER | VIEWER |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `workspace.read` (View workspace / switch) | Yes | Yes | Yes | Yes | Yes |
| `workspace.update` (Name, slug, desc, logo) | Yes | Yes | No | No | No |
| `workspace.archive` / `workspace.restore` | Yes | No | No | No | No |
| `workspace.transfer_ownership` (Atomic `FOR UPDATE`) | Yes | No | No | No | No |
| `workspace.members.read` (List / view members) | Yes | Yes | Yes | Yes | Yes |
| `workspace.members.manage` (Role change / remove) | Yes (non-OWNER) | Yes (strictly `< ADMIN`) | No | No | No |
| `workspace.invitations.read` / `manage` | Yes (`< OWNER`) | Yes (`< ADMIN`) | No | No | No |
| Leave Workspace | Only if > 1 OWNER | Yes | Yes | Yes | Yes |

---

## 4. API Specification (v1)

- **Workspace:** `POST /api/v1/workspaces`, `GET /api/v1/workspaces`, `GET /api/v1/workspaces/:workspaceId`, `PATCH /api/v1/workspaces/:workspaceId`, `POST /api/v1/workspaces/:workspaceId/archive`, `POST /api/v1/workspaces/:workspaceId/restore`, `POST /api/v1/workspaces/:workspaceId/switch`
- **Members:** `GET /api/v1/workspaces/:workspaceId/members`, `GET /api/v1/workspaces/:workspaceId/members/:memberId`, `PATCH /api/v1/workspaces/:workspaceId/members/:memberId/role`, `DELETE /api/v1/workspaces/:workspaceId/members/:memberId`, `POST /api/v1/workspaces/:workspaceId/leave`, `POST /api/v1/workspaces/:workspaceId/transfer-ownership`
- **Invitations:** `GET /api/v1/workspaces/:workspaceId/invitations`, `POST /api/v1/workspaces/:workspaceId/invitations`, `POST /api/v1/workspaces/:workspaceId/invitations/:invitationId/revoke`, `POST /api/v1/workspaces/:workspaceId/invitations/:invitationId/resend`, `GET /api/v1/invitations/:token`, `POST /api/v1/invitations/:token/accept`, `POST /api/v1/invitations/:token/decline`
