# =============================================================================
# Local PostgreSQL Encrypted Physical Backup Script (pgBackRest)
# NOTE: Local Docker volume storage does NOT provide production-grade WORM
# immutability. See docs/backup/BACKUP_AND_DISASTER_RECOVERY.md for cloud setup.
# =============================================================================
param(
  [string]$ContainerName = "mis-postgres",
  [ValidateSet("full", "diff", "incr")]
  [string]$BackupType = "full"
)

$ErrorActionPreference = "Stop"

Write-Host "=== 1. Ensuring pgBackRest stanza 'mis_main' exists ===" -ForegroundColor Cyan
docker exec -u postgres $ContainerName pgbackrest --stanza=mis_main stanza-create
if ($LASTEXITCODE -ne 0) { throw "pgBackRest stanza-create failed." }

Write-Host "`n=== 2. Verifying WAL archive pipeline ===" -ForegroundColor Cyan
docker exec -u postgres $ContainerName pgbackrest --stanza=mis_main check
if ($LASTEXITCODE -ne 0) { throw "pgBackRest check failed." }

Write-Host "`n=== 3. Executing encrypted ($BackupType) physical backup ===" -ForegroundColor Cyan
docker exec -u postgres $ContainerName pgbackrest --stanza=mis_main --type=$BackupType backup
if ($LASTEXITCODE -ne 0) { throw "pgBackRest backup failed." }

Write-Host "`n=== 4. Updated Backup Inventory ===" -ForegroundColor Cyan
docker exec -u postgres $ContainerName pgbackrest --stanza=mis_main info
Write-Host "`nEncrypted pgBackRest ($BackupType) backup completed." -ForegroundColor Green
