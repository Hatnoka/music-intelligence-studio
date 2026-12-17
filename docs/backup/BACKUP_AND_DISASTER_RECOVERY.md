# Backup and Disaster Recovery — Music Intelligence Studio

**Status:** Phase 04.3 Updated (PostgreSQL pgBackRest + Private S3/RustFS Media Versioning & Reconciliation); Cloud WORM Infrastructure Pending Cloud Provisioning

---

## 1. Recovery Objectives (Engineering Targets)

| Data Tier | RPO Target | RTO Target | Primary Mechanism |
| :--- | :--- | :--- | :--- |
| **PostgreSQL — Critical Billing & Credit Ledger** | **<= 1 minute** | **<= 2 hours** | Continuous WAL archiving (`archive_timeout = 60s`) + managed PITR / streaming replication |
| **PostgreSQL — Core Business Data** | **<= 5 minutes** | **<= 2 hours** | Daily physical base backups + continuous WAL archiving (PITR) |
| **Private S3 — Verified Audio, Revisions & Exports** | **~0 (Durable on Ack)** | **<= 2 hours** | S3 Versioning + Cross-Region Replication (CRR) + Upload Verification Gate |
| **Redis (BullMQ / Cache)** | **Not Authoritative** | **<= 15 minutes** | Ephemeral rebuild; pending jobs re-dispatched from PostgreSQL `outbox_events` & `transcription_jobs` |

---

## 2. Local Development Backup Infrastructure (Implemented & Tested)

Local development uses a custom PostgreSQL 17 container ([Dockerfile](file:///d:/music/infra/docker/postgres/Dockerfile)) with **pgBackRest 2.60.1**, `wal_level=replica`, `archive_mode=on`, `archive_timeout=60`, `zst` compression, and `aes-256-cbc` repository encryption ([pgbackrest.conf](file:///d:/music/infra/docker/postgres/pgbackrest.conf)), authenticated via the dedicated **`mis_backup`** role (separate credentials, least-privilege read/backup permissions).

### Local Scripts (`infra/backup-scripts/`)
- [db-backup.ps1](file:///d:/music/infra/backup-scripts/db-backup.ps1): Creates/verifies `mis_main` stanza, validates WAL archiving, executes encrypted full/diff physical backup.
- [db-verify-backup.ps1](file:///d:/music/infra/backup-scripts/db-verify-backup.ps1): Runs `pgbackrest verify` (decrypts and checksum-verifies every backup file and archived WAL segment) and `pgbackrest check`.
- [db-restore-isolated.ps1](file:///d:/music/infra/backup-scripts/db-restore-isolated.ps1): **Non-destructive** restore drill—mounts the backup volume read-only (`:ro`) into a brand-new ephemeral container, restores the encrypted backup, promotes PostgreSQL on isolated port `55432`, asserts table count, migration count, forced RLS table count, and zero unbalanced credit ledger journals, then destroys the ephemeral container.
- [db-health-check.ps1](file:///d:/music/infra/backup-scripts/db-health-check.ps1): Verifies DB readiness, WAL settings, role security (`rolsuper=false`, `rolbypassrls=false`), forced RLS table count, and pgBackRest inventory.

---

## 3. Local vs. Production Cloud Gap (Honest Boundaries)

> **CRITICAL:** Local Docker volume storage (`mis_pgbackrest_repo`) does **NOT** provide production-grade immutable backups, geographic redundancy, or cloud KMS key isolation.

| Capability | Local Development | Production Cloud Requirement |
| :--- | :--- | :--- |
| **WAL Archiving & Base Backups** | Implemented (`pgBackRest` + `archive_timeout=60s`) | Managed cloud PITR or `pgBackRest` -> cross-account S3 |
| **Backup Encryption** | `aes-256-cbc` with local dev cipher key | Cloud KMS (isolated backup KMS key) + TLS 1.3 in transit |
| **Immutable WORM Retention** | **Not available locally** | **S3 Object Lock (Compliance Mode)** or GCS Bucket Lock |
| **Credential / Account Isolation** | Separate `mis_backup` DB role | Separate AWS/GCP backup account + write-only (`PutObject`) IAM policy (no `DeleteObject`) |
| **Cross-Region Replication** | **Not available locally** | Cross-region replication for both DB backups and private S3 media/revisions |
| **RPO/RTO Validation** | Verified restore speed on dev dataset | Monthly automated staging restore drills measuring real RPO/RTO under production data size |

---

## 4. Transactional Outbox & Redis Recovery

Redis is **never** the sole source of truth. If Redis is lost or flushed:
1. Restart or provision a clean Redis instance.
2. The `OutboxService` relay claims `outbox_events` where `status = 'UNPUBLISHED'` using `FOR UPDATE SKIP LOCKED` and re-dispatches them to BullMQ using deterministic `jobId = aggregate_id` deduplication.
3. Any `transcription_jobs` stuck in `QUEUED`/`PREPROCESSING` beyond their lease timeout are reconciled from PostgreSQL without double-charging credits (protected by `credit_reservations.idempotency_key`).

---

## 5. PostgreSQL vs. Private Object Storage Backup & Recovery (Phase 04.3)

PostgreSQL and Object Storage hold complementary state and **must not** be backed up or restored with the same mechanism:

| Dimension | PostgreSQL (`mis_main`) | Private Object Storage (`mis-media-private-*`) |
| :--- | :--- | :--- |
| **Data Stored** | Relational metadata (`media_assets`, `media_upload_sessions`, `project_sources`, `workspace_storage_quotas`, SHA-256 checksums, RBAC, ledger, audit logs) | Immutable binary audio (`original/`, `derived/`, `preview/`, `waveform/`), temporary uploads (`tmp/`), quarantined payloads (`quarantine/`) |
| **Backup Mechanism** | Physical base backups + continuous WAL archiving (`pgBackRest`) with PITR | **Bucket Versioning** + Cross-Region Replication (CRR) + S3 Object Lock (Governance/Compliance) in production |
| **Durability Gate** | ACID commit + `FOR UPDATE` quota reservation | Audio is **never** marked `UPLOADED`/`READY` until `headObject` succeeds and streaming SHA-256 + `ffprobe` pass |
| **Soft-Delete & Retention** | `media_assets.deleted_at` + 30-day retention window (`status = 'DELETED'`) | Non-current object versions retained via bucket lifecycle policy; hard purge only after retention window |
| **Corruption Detection** | `pgbackrest verify` + PostgreSQL checksums | Authoritative server-computed SHA-256 stored in `media_assets.sha256_checksum` |

### Object Storage Lifecycle & Versioning Policy
- **Versioning**: Enabled on private media buckets (`S3ObjectStorageAdapter.ensureBucketExists` enables versioning on initialization when supported). Accidental overwrites or deletes create delete markers rather than destroying prior object versions.
- **Incomplete Multipart Uploads**: Aborted on explicit client cancel (`POST /upload-sessions/:id/abort`) and during workspace reconciliation for expired sessions (`expires_at < NOW()`); production S3 buckets additionally enforce a 24-hour `AbortIncompleteMultipartUpload` lifecycle rule.
- **Temporary & Quarantine Prefixes**: `workspaces/*/tmp/*` and `workspaces/*/quarantine/*` are isolated from `workspaces/*/original/*` and subject to short lifecycle expiration (e.g., 7 days).

### Cross-Store Reconciliation & Object Restore Procedure
Because PostgreSQL and S3 do not share a two-phase commit protocol, `MediaService.runWorkspaceReconciliation` continuously reconciles divergence:
1. **DB record exists (`READY`), S3 object missing**: Flagged in reconciliation output and `audit_logs` (`media.reconciliation.missing_object`). Operator restores the specific object version from S3 Version History / Cross-Region Replica and re-verifies `sha256_checksum` before clearing the incident.
2. **S3 object exists, DB record missing (Orphan Object)**: Flagged in reconciliation output and `audit_logs` (`media.reconciliation.orphan_object`). **Never automatically deleted** without operator verification against PITR/audit trails to prevent data loss during restore windows.
3. **Point-in-Time Restore Alignment**: When restoring PostgreSQL to timestamp $T$, S3 objects written after $T$ appear as orphan objects (preserved safely), while any objects deleted after $T$ are recovered by removing S3 delete markers created after $T$ and verifying every restored object's SHA-256 against `media_assets.sha256_checksum`.

### Local RustFS vs. Cloud S3 Verification Boundaries (Phase 04.3.1)
- **Verified Locally on RustFS (`localhost:9000`)**: Private bucket creation, presigned PUT/GET/multipart, `headObject`, object deletion, absence verification, object restore + SHA-256 integrity verification, and bounded reconciliation (`missingObjects`, `orphanObjects`, `quotaDriftBytes`).
- **Requires Production Cloud S3 (Not Verified Locally)**: S3 Object Lock (Compliance Mode / WORM immutability), Cross-Region Replication (CRR), bucket lifecycle policies for automatic non-current version expiration & 24h `AbortIncompleteMultipartUpload`, and KMS CMK encryption with separated IAM write-only backup accounts.
