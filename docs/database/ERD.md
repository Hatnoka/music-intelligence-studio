# Entity-Relationship Diagram (ERD) — Music Intelligence Studio

## 1. Identity, Workspace & Project Domains

```mermaid
erDiagram
    USERS ||--o| USER_PROFILES : "has profile"
    USERS ||--o{ USER_ROLES : "assigned"
    ROLES ||--o{ USER_ROLES : "granted to"
    ROLES ||--o{ ROLE_PERMISSIONS : "includes"
    PERMISSIONS ||--o{ ROLE_PERMISSIONS : "belongs to"
    USERS ||--o{ SESSIONS : "authenticates"
    USERS ||--o{ OAUTH_ACCOUNTS : "links"

    USERS ||--o{ WORKSPACES : "owns"
    WORKSPACES ||--o{ WORKSPACE_MEMBERS : "has members"
    USERS ||--o{ WORKSPACE_MEMBERS : "belongs to"
    WORKSPACES ||--o{ WORKSPACE_INVITATIONS : "invites"

    WORKSPACES ||--o{ PROJECTS : "owns (RLS)"
    PROJECTS ||--o{ PROJECT_MEMBERS : "collaborators (composite FK)"
    USERS ||--o{ PROJECT_MEMBERS : "member"
```

## 2. Media, Music & Transcription Domains

```mermaid
erDiagram
    WORKSPACES ||--o{ MEDIA_ASSETS : "stores (RLS)"
    MEDIA_ASSETS ||--o{ MEDIA_UPLOAD_SESSIONS : "upload tracking"
    PROJECTS ||--o{ PROJECT_SOURCES : "attaches"
    MEDIA_ASSETS ||--o{ PROJECT_SOURCES : "source audio"

    PROJECTS ||--o{ SCORES : "contains"
    SCORES ||--o{ SCORE_REVISIONS : "immutable versions"
    SCORE_REVISIONS ||--o| SCORE_REVISIONS : "parent_revision_id"
    SCORE_REVISIONS ||--o| SCORE_METADATA : "tempo/key/time"
    SCORE_REVISIONS ||--o{ TRACKS : "instruments/staves"
    SCORE_REVISIONS ||--o{ MEASURES : "bars"
    TRACKS ||--o{ NOTES : "midi notes"
    MEASURES ||--o{ NOTES : "grouped in"

    AI_MODELS ||--o{ MODEL_VERSIONS : "releases"
    PROJECTS ||--o{ TRANSCRIPTION_JOBS : "runs"
    MODEL_VERSIONS ||--o{ TRANSCRIPTION_JOBS : "executes"
    TRANSCRIPTION_JOBS ||--o{ TRANSCRIPTION_INPUTS : "reads"
    MEDIA_ASSETS ||--o{ TRANSCRIPTION_INPUTS : "verified audio"
    TRANSCRIPTION_JOBS ||--o{ TRANSCRIPTION_OUTPUTS : "produces artifacts"
    TRANSCRIPTION_JOBS ||--o{ JOB_EVENTS : "state transitions"
    TRANSCRIPTION_JOBS ||--o{ SCORE_REVISIONS : "source_transcription_job_id"
```

## 3. Billing, Double-Entry Ledger & Governance Domains

```mermaid
erDiagram
    PLANS ||--o{ SUBSCRIPTIONS : "defines"
    WORKSPACES ||--o{ SUBSCRIPTIONS : "subscribes (RLS)"
    WORKSPACES ||--|| CREDIT_ACCOUNTS : "balance projection (RLS)"
    CREDIT_ACCOUNTS ||--o{ CREDIT_TRANSACTIONS : "append-only double-entry"
    CREDIT_ACCOUNTS ||--o{ CREDIT_RESERVATIONS : "holds"
    WORKSPACES ||--o{ PAYMENT_TRANSACTIONS : "monetary NUMERIC(19,4)"
    PAYMENT_WEBHOOK_EVENTS {
        uuid id PK
        varchar provider UK
        varchar provider_event_id UK
        boolean signature_verified
        enum status
    }

    WORKSPACES ||--o{ AUDIT_LOGS : "append-only governance"
    WORKSPACES ||--o{ NOTIFICATIONS : "user notices"
    OUTBOX_EVENTS {
        uuid id PK
        uuid workspace_id
        uuid aggregate_id
        varchar aggregate_type
        varchar event_type
        enum status
        int retry_count
    }
```
