# =============================================================================
# Local pgBackRest Backup & WAL Checksum Integrity Verification Script
# =============================================================================
param(
  [string]$ContainerName = "mis-postgres"
)

$ErrorActionPreference = "Stop"

Write-Host "=== 1. Verifying pgBackRest encrypted repository checksums & WAL segments ===" -ForegroundColor Cyan
docker exec -u postgres $ContainerName pgbackrest --stanza=mis_main verify
if ($LASTEXITCODE -ne 0) { throw "pgBackRest verify failed." }

Write-Host "`n=== 2. Checking stanza and archive health ===" -ForegroundColor Cyan
docker exec -u postgres $ContainerName pgbackrest --stanza=mis_main check
if ($LASTEXITCODE -ne 0) { throw "pgBackRest check failed." }

Write-Host "`nBackup integrity verification PASSED." -ForegroundColor Green
