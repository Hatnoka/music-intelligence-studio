# Authentication & Identity Architecture — Music Intelligence Studio

**Status:** Phase 03 Implemented & Verified  
**Compliance Baseline:** OWASP ASVS 5.0 (Level 2 Customer / Level 3 Privileged Admin)

---

## 1. Authentication Architecture Diagram

```mermaid
flowchart TB
    Web["apps/web (Next.js :3000)\nHttpOnly Cookies + x-csrf-token"]
    Admin["apps/admin (Next.js :3001)\nDedicated ADMIN Channel + Mandatory MFA"]

    subgraph API["apps/api (NestJS :4000)"]
        Helmet["Helmet Headers + Strict CORS Allowlist"]
        CSRF["Double-Submit Cookie CSRF Middleware"]
        RL["Sliding-Window Rate Limiter & Lockout"]
        AuthC["AuthController / UsersController"]
        WSC["WorkspacesController (RBAC + RLS)"]
        AdminC["AdminSecurityController (Granular Permissions)"]
        AuthG["AuthGuard (JWT + Live PG Session Check)"]
        AdminG["AdminPermissionGuard (ADMIN + MFA + Perm)"]
        AuthS["AuthService + CryptoService (Argon2id / AES-256-GCM / TOTP)"]
        Tenant["TenantContextService (set_config is_local=true)"]
        Audit["AuditLogService (Append-Only)"]
    end

    PG[("PostgreSQL 17 (mis_app role)\nFORCE RLS + Append-Only audit_logs")]

    Web --> Helmet
    Admin --> Helmet
    Helmet --> CSRF --> RL
    RL --> AuthC & WSC & AdminC
    WSC --> AuthG --> Tenant --> PG
    AdminC --> AuthG --> AdminG --> PG
    AuthC --> AuthS --> PG
    AuthS --> Audit --> PG
```

---

## 2. Session Lifecycle Diagram

```mermaid
stateDiagram-v2
    [*] --> ChallengePending: Login (MFA Enabled)
    [*] --> ActiveSession: Login (No MFA, WEB only)
    ChallengePending --> ActiveSession: Valid TOTP (non-replayed) or Single-Use Recovery Code
    ActiveSession --> RotatedSession: POST /auth/refresh (Old revoked, replaced_by_session_id set)
    RotatedSession --> ActiveSession: New short-lived Access JWT + Opaque Refresh Cookie
    ActiveSession --> Revoked: Logout / Revoke Device / Password Reset / Admin Revoke
    RotatedSession --> FamilyCompromised: Reuse of already-rotated Refresh Token
    FamilyCompromised --> Revoked: ALL sessions in token_family_id revoked + Audit Log
    Revoked --> [*]
```

---

## 3. Refresh Token Rotation & Reuse Detection Flow

```mermaid
sequenceDiagram
    participant C as Client (HttpOnly Cookies)
    participant API as AuthService.refresh()
    participant PG as PostgreSQL (sessions)

    C->>API: POST /api/v1/auth/refresh (Cookie: mis_refresh + x-csrf-token)
    API->>PG: SELECT session BY sha256(mis_refresh)
    alt Session already revoked OR replaced_by_session_id IS NOT NULL
        API->>PG: UPDATE sessions SET revoked_at = NOW() WHERE token_family_id = ?
        API->>PG: INSERT audit_logs (REFRESH_TOKEN_REUSE_DETECTED)
        API-->>C: 401 REFRESH_TOKEN_REUSED (Clear auth cookies)
    else Active & unexpired
        API->>PG: TX: INSERT new session (same token_family_id) + UPDATE old (revoked_at, replaced_by_session_id)
        API-->>C: 200 OK (Set-Cookie: new mis_access HttpOnly, new mis_refresh HttpOnly)
    end
```

---

## 4. MFA Enrollment, Anti-Replay & Admin Recovery Flow

```mermaid
sequenceDiagram
    participant U as User / Admin
    participant API as AuthService (MFA)
    participant PG as PostgreSQL

    U->>API: POST /api/v1/auth/mfa/setup
    API->>PG: UPSERT mfa_totp_factors (AES-256-GCM secret_ciphertext)
    API-->>U: 200 { otpauthUri, manualSecret }
    U->>API: POST /api/v1/auth/mfa/verify { code }
    API->>PG: Verify TOTP -> set verified_at + last_used_time_step -> store 10 SHA-256 recovery codes -> users.mfa_enabled = true
    API-->>U: 200 { mfaEnabled: true, recoveryCodes (shown ONCE) }
```

### Safe Administrator Account Recovery Procedure
If a privileged administrator loses their TOTP device:
1. First attempt sign-in using one of their offline **single-use recovery codes** (`POST /api/v1/auth/mfa/complete-login`).
2. If all recovery codes are lost, recovery requires an out-of-band dual-control verification by another `SUPER_ADMIN` (never self-service email reset), revoking all active sessions, resetting MFA via a break-glass audited runbook, and requiring immediate re-enrollment of TOTP before regaining `ADMIN` channel access.

---

## 5. API Specification (v1)

| Method & Path | Auth / Guard | Purpose |
| :--- | :--- | :--- |
| `GET /api/v1/auth/csrf` | Public | Issues `mis_csrf` cookie + token for double-submit CSRF |
| `POST /api/v1/auth/register` | Public + CSRF + Rate Limit | Registers user (Argon2id), creates personal workspace + credit account, dispatches hashed email verify token |
| `POST /api/v1/auth/verify-email` | Public + CSRF + Rate Limit | Verifies one-time hashed email verification token |
| `POST /api/v1/auth/login` | Public + CSRF + Lockout | Web channel login (returns `MFA_REQUIRED` challenge or sets `HttpOnly` cookies) |
| `POST /api/v1/admin/auth/login` | Public + CSRF + Lockout | Dedicated Admin login (requires admin role + **mandatory MFA**) |
| `POST /api/v1/auth/mfa/complete-login` | Public + CSRF + Rate Limit | Completes MFA challenge via anti-replay TOTP or single-use recovery code |
| `POST /api/v1/auth/refresh` | `mis_refresh` Cookie + CSRF | Rotates opaque refresh token; revokes entire family on reuse |
| `POST /api/v1/auth/logout` | `AuthGuard` + CSRF | Revokes current session & clears auth cookies |
| `POST /api/v1/auth/forgot-password` | Public + CSRF + Rate Limit | Generic non-enumerating password reset request |
| `POST /api/v1/auth/reset-password` | Public + CSRF + Rate Limit | Resets password via one-time hashed token & revokes all old sessions |
| `GET /api/v1/auth/sessions` | `AuthGuard` | Lists active sessions/devices (minimal metadata, no hashes) |
| `DELETE /api/v1/auth/sessions/:id` | `AuthGuard` + CSRF | Revokes a single user-owned session |
| `DELETE /api/v1/auth/sessions` | `AuthGuard` + CSRF | Revokes all sessions for the user |
| `POST /api/v1/auth/mfa/setup` | `AuthGuard` + CSRF | Generates AES-256-GCM encrypted TOTP secret |
| `POST /api/v1/auth/mfa/verify` | `AuthGuard` + CSRF | Verifies TOTP & returns 10 single-use recovery codes (stored hashed) |
| `POST /api/v1/auth/mfa/disable` | `AuthGuard` + CSRF | Disables MFA after password re-auth (blocked for admin roles) |
| `GET /api/v1/auth/oauth/providers` | Public | Lists configured OAuth providers (empty unless real credentials set) |
| `GET /api/v1/users/me` | `AuthGuard` | Returns authenticated profile, platform roles, permissions, workspaces |
| `PATCH /api/v1/users/me` | `AuthGuard` + CSRF | Updates display name, locale, timezone |
| `GET /api/v1/workspaces/:workspaceId/members` | `AuthGuard` + `TenantContextService` | Server-verified workspace membership list |
| `POST /api/v1/workspaces/:workspaceId/members` | `AuthGuard` + `OWNER`/`ADMIN` | Adds/updates workspace member (audited) |
| `GET /api/v1/workspaces/:workspaceId/projects` | `AuthGuard` + RLS | Lists RLS-isolated workspace projects |
| `GET /api/v1/admin/audit-logs` | `AuthGuard` + `AdminPermissionGuard` (`admin.audit.read`) | Reads immutable security audit logs |
| `POST /api/v1/admin/users/:userId/revoke-sessions` | `AuthGuard` + `AdminPermissionGuard` (`admin.sessions.revoke`) | Revokes all active sessions for a target user |
---

## 6. Phase 03.1 Hardening Additions

### 6.1 Refresh Token Concurrency Strategy & Trade-Offs
- **Mechanism:** `AuthService.refresh()` executes inside a single PostgreSQL transaction using row-level locking (`SELECT ... FROM sessions WHERE refresh_token_hash = $1 FOR UPDATE`) followed by an atomic conditional update (`WHERE id = $1 AND revoked_at IS NULL AND replaced_by_session_id IS NULL`).
- **Guarantee:** Two concurrent refresh requests with the same token can **never** create two child sessions. The first acquires the row lock, creates the rotated child session, and marks the parent `replaced_by_session_id = child.id`. The second acquires the lock immediately afterward, observes `replaced_by_session_id IS NOT NULL`, revokes the **entire `token_family_id`**, writes `REFRESH_TOKEN_REUSE_DETECTED` to `audit_logs`, and returns `401 REFRESH_TOKEN_REUSED`.
- **Security Trade-Off (Strict Mode vs. Retry Grace Window):** We deliberately enforce **strict zero-grace-window reuse detection** (maximum security: a stolen token raced against a legitimate user immediately terminates both sessions and forces re-authentication). The trade-off is that if a browser suffers a network timeout *after* DB commit and retries the old token, or fires duplicate parallel refresh requests from multiple tabs without frontend single-flight locking, the session family is revoked and the user must sign in again. Frontend clients should coordinate single-flight refresh requests (e.g., `BroadcastChannel` / `navigator.locks`) rather than weakening server-side reuse detection.

### 6.2 MFA Enrollment Lifecycle & Admin MFA Bootstrap
- **Pending State & Expiration:** `setupMfa` requires `currentPassword` re-authentication and writes an encrypted secret (`AES-256-GCM`) with `pending_expires_at = NOW() + 15 minutes`. Expired pending secrets are automatically deleted and rejected (`MFA_PENDING_EXPIRED`). MFA is not active (`users.mfa_enabled = true`) until TOTP verification succeeds.
- **Transaction-Safe Anti-Replay:** Both `completeMfaLogin` and `verifyStepUpTotp` lock `mfa_totp_factors` via `SELECT ... FOR UPDATE` inside a transaction before checking `matchedStep <= last_used_time_step`, serializing concurrent TOTP attempts. Recovery codes use atomic `UPDATE ... WHERE used_at IS NULL`, guaranteeing at most one concurrent request succeeds.
- **Restricted Admin MFA Bootstrap:** An administrator without MFA logging into `POST /api/v1/admin/auth/login` receives a 10-minute `ADMIN_MFA_BOOTSTRAP` challenge (`status: 'ADMIN_MFA_BOOTSTRAP_REQUIRED'`) with **zero session cookies**. That token can ONLY invoke `POST /api/v1/admin/auth/mfa/bootstrap-setup` and `POST /api/v1/admin/auth/mfa/bootstrap-verify`. Only after TOTP verification succeeds is the first MFA-verified `ADMIN` session issued.

### 6.3 Cookie Isolation & Signed CSRF Threat Model
- **Channel Isolation:** Customer Web uses `mis_web_access` (Path `/api/v1`) and `mis_web_refresh` (Path `/api/v1/auth/refresh`). Independent Admin uses `mis_admin_access` (Path `/api/v1`) and `mis_admin_refresh` (Path `/api/v1/admin/auth/refresh`). `AuthGuard` strictly rejects `mis_web_access` on `/api/v1/admin/*` and `mis_admin_access` on customer Web routes. All cookies are **host-only** (no `Domain` attribute).
- **Subdomain Cookie Injection Resistance:** Instead of an unsigned double-submit cookie, `mis_csrf` contains an **HMAC-SHA256 signed token (`nonce.sig`)**. Even if an attacker on a sibling subdomain injects a known `mis_csrf` cookie, the server rejects it (`403 CSRF_TOKEN_INVALID`) because the attacker cannot forge a valid HMAC signature. Additionally, state-changing requests with a disallowed `Origin` header are rejected (`403 CSRF_ORIGIN_DENIED`).

### 6.4 Rate Limiter Deployment Strategy & Known Limitations
- `AuthService` depends strictly on the storage-agnostic `RateLimiterPort` (`RATE_LIMITER_TOKEN`). Local/single-node dev uses `RateLimiterService` (in-memory sliding window); multi-replica production swaps in a Redis Lua sliding-window adapter via `AppModule.register({ rateLimiter })` without modifying `AuthService`.
- **Known Limitations:** (1) Multi-replica Redis rate-limiter adapter and real SMTP/SES email adapter await production cloud credentials; (2) Production deployments should serve `apps/web` and `apps/admin` on separate HTTPS origins with `COOKIE_SECURE=true`; (3) Expired token cleanup cron job should be scheduled before production GA.

