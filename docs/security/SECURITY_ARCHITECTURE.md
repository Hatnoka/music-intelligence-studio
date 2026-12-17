# Security Architecture — Music Intelligence Studio

**Compliance Alignment:** OWASP ASVS (Level 2 Customer / Level 3 Admin & Financial Flows)  
**Security Posture:** Defense-in-Depth, Zero Public Storage Exposure, Least Privilege

---

## 1. Threat Model Summary (High-Priority Risks)

| Threat Area | Key Risks | Primary Mitigations |
| :--- | :--- | :--- |
| **Account Takeover** | Credential stuffing, token theft, admin compromise | Argon2id hashing, short-lived JWTs, rotating refresh tokens with reuse detection, mandatory Admin MFA, rate limiting. |
| **Cross-Tenant Data Leak** | IDOR, missing `workspace_id` filter in queries | Workspace-scoped guards + resource ownership checks + **PostgreSQL RLS (`FORCE ROW LEVEL SECURITY`)**. |
| **Malicious File Uploads** | Polyglot files, FFmpeg/parser exploits, storage exhaustion, public bucket leaks | Private S3 buckets only, presigned PUT with size/checksum bounds, magic-byte & `ffprobe` validation in isolated Python container, non-root execution. |
| **Financial / Credit Abuse** | Replay attacks, race conditions, forged payment webhooks | Cryptographic webhook signature verification, DB-enforced idempotency keys, append-only double-entry ledger, row-level locking. |
| **Secret / Credential Leakage** | Secrets in git, logs, or container images | Cloud Secrets Manager/KMS, `.gitignore` + Gitleaks CI gate, automated log PII/token redaction. |

---

## 2. Authentication & Session Security

- **Password Hashing:** **Argon2id** (OWASP recommended parameters: memory >= 19 MiB–64 MiB, iterations >= 2–3, parallelism = 1, unique 16-byte cryptographic salt per password).
- **Access Tokens:** Short-lived JWTs (**10–15 minutes TTL**), signed with asymmetric keys (`EdDSA` or `RS256`) rotated via JWKS; never stored in `localStorage` (use `HttpOnly`, `Secure`, `SameSite=Lax` cookies for web apps).
- **Refresh Token Rotation:** Opaque, high-entropy refresh tokens stored hashed (SHA-256) in PostgreSQL. Every refresh issues a new token and revokes the previous one. **Reuse detection:** presenting an already-rotated token immediately revokes the entire `token_family_id` session chain and logs a high-severity security event.
- **Multi-Factor Authentication (MFA):**
  - **Mandatory** for all `apps/admin` users (`SUPER_ADMIN`, `SUPPORT_ADMIN`, `SECURITY_AUDITOR`) via TOTP or WebAuthn/Passkeys.
  - Optional (recommended) for customer workspace owners.
  - Sensitive actions (changing password, removing MFA, billing owner transfer) require recent step-up authentication.

---

## 3. Authorization & Multi-Tenant Isolation

1. **RBAC:**
   - **Workspace Roles:** `OWNER`, `ADMIN`, `EDITOR`, `VIEWER`.
   - **Platform Roles:** `USER`, `SUPPORT_ADMIN`, `SECURITY_AUDITOR`, `SUPER_ADMIN`.
2. **Resource-Level Authorization:** Every endpoint validates both the caller's role in the target workspace AND that the requested resource (`projectId`, `mediaId`, `scoreId`, `jobId`) belongs to that workspace.
3. **Database-Level Enforcement:** PostgreSQL RLS (`app.current_workspace_id`) guarantees that even a bug in an ORM query cannot return another tenant's rows.
4. **Admin Isolation:** `apps/admin` runs on a separate origin/subdomain, enforces stricter session lifetimes (e.g., 8-hour absolute max, 30-min idle timeout), and can be additionally gated behind VPN/Zero-Trust/IP allowlists.

---

## 4. Secure File Upload & Private Object Storage

- **Zero Public Buckets:** Block all public ACLs and public bucket policies at the cloud account level (`BlockPublicAcls`, `IgnorePublicAcls`, `BlockPublicPolicy`, `RestrictPublicBuckets`).
- **Presigned URLs Only:**
  - Uploads use short-lived presigned `PUT` URLs (TTL <= 15 minutes) bound to exact `Content-Length`, `Content-Type`, and `ChecksumSHA256`.
  - Downloads (audio playback, exported MIDI/MusicXML/PDF) use short-lived presigned `GET` URLs (TTL <= 5–15 minutes) issued only after RBAC + tenant authorization succeeds.
- **Verification Gate:** Objects remain `PENDING_UPLOAD` until the backend confirms existence, byte size, and SHA-256/ETag in S3.
- **Safe Audio Processing:** `services/ai-transcription` runs as a non-root container user with read-only root filesystem (except bounded `/tmp` scratch), strict FFmpeg timeout/memory limits, and validates actual decoded audio stream headers via `ffprobe` (rejecting mismatched MIME types, excessive durations, or malformed containers).

---

## 5. API Security, Validation & Rate Limiting

- **Input Validation:** Global NestJS `ValidationPipe` (`whitelist: true`, `forbidNonWhitelisted: true`, `transform: true`) and Pydantic v2 strict models in FastAPI.
- **Rate Limiting (Redis-backed sliding window):**
  - Strict IP + account limits on `/v1/auth/login`, `/v1/auth/register`, `/v1/auth/forgot-password`, and MFA verification.
  - Per-workspace quotas on upload intent creation and transcription job submission.
- **Security Headers & CORS:** Strict explicit CORS origin allowlists (`WEB_APP_URL`, `ADMIN_APP_URL`—never `*` with credentials), HSTS, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and strict Content Security Policy (CSP) configured for Verovio WASM + Canvas + Tone.js AudioWorklets.
- **Internal Service Authentication:** `apps/api` <-> `services/ai-transcription` traffic runs exclusively on a private VPC/network with mTLS or short-lived signed internal service tokens (never exposed to the public internet).

---

## 6. Financial & Webhook Security

- **Webhook Verification:** Payment provider webhooks must verify the raw request body against the provider's HMAC/asymmetric signature and timestamp tolerance window before parsing or enqueuing.
- **Idempotency:**
  - Incoming webhook events deduplicated via `UNIQUE(provider, provider_event_id)` in `webhook_events`.
  - Credit mutations deduplicated via `UNIQUE(idempotency_key)` in `credit_ledger_entries`.
  - Client-initiated billing/transcription mutations accept an `Idempotency-Key` header.

---

## 7. Encryption, Secrets Management & Audit Logging

- **Encryption in Transit:** TLS 1.2+ (prefer TLS 1.3) enforced for all external traffic and internal service-to-database/Redis/S3 connections.
- **Encryption at Rest:** AES-256 server-side encryption (SSE-KMS / managed KMS keys) for PostgreSQL volumes, S3 buckets, and independent backup repositories.
- **Secrets Management:**
  - Production secrets stored exclusively in a dedicated cloud Secrets Manager (e.g., AWS Secrets Manager / GCP Secret Manager / HashiCorp Vault) and injected at runtime.
  - Separate IAM credentials for runtime application, database migrations, AI service S3 reads, and backup operations.
  - Zero credentials committed to git (enforced by `.gitignore` and Gitleaks CI).
- **Immutable Audit Logs:** All authentication anomalies, role changes, admin actions, credit adjustments, and export downloads write to `audit_logs` (append-only DB permissions; shipped to external SIEM/log archive).

---

- **Step-Up Authentication & Admin MFA Bootstrap:** Destructive admin actions (such as `POST /api/v1/admin/users/:userId/lock`) require fresh step-up TOTP verification (`stepUpTotpCode` validated under `SELECT ... FOR UPDATE`). Unenrolled admins receive a restricted `ADMIN_MFA_BOOTSTRAP` challenge and never obtain an Admin session until TOTP verification succeeds.
- **Channel-Isolated Cookies & Signed CSRF:** Web (`mis_web_access`, `mis_web_refresh`) and Admin (`mis_admin_access`, `mis_admin_refresh`) cookies are strictly isolated by name, refresh path, and `AuthGuard` channel binding. State-changing requests require an HMAC-SHA256 signed `mis_csrf` cookie matching `x-csrf-token` plus strict `Origin` allowlist validation (resisting subdomain cookie injection).
- **OWASP ASVS Verification Checklist (Phase 03.1 Verified):**
- [ ] V2 Authentication: Argon2id, rotation + reuse detection, MFA for admins, brute-force lockouts.
- [ ] V3 Session Management: `HttpOnly`/`Secure` cookies, server-side revocation, idle & absolute timeouts.
- [ ] V4 Access Control: Integration tests proving Tenant A cannot read/modify Tenant B resources even if app query filters are bypassed (RLS test).
- [ ] V5 Validation & Sanitization: Strict DTO whitelisting, `ffprobe` media validation, SQL injection prevented via parameterized Prisma queries.
- [ ] V12 Files & Resources: Private S3 buckets, presigned URLs, bounded audio decode timeouts.
- [ ] V14 Configuration: Automated dependency scanning (`pnpm audit`, `pip-audit`), secret scanning (Gitleaks), non-root Dockerfiles.
