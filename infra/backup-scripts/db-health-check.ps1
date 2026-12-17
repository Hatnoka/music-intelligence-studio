# =============================================================================
# Database Health Check Script (Local Docker PostgreSQL + pgBackRest)
# =============================================================================
param(
  [string]$ContainerName = "mis-postgres",
  [string]$DatabaseName = "music_intelligence_studio",
  [string]$BackupUser = "mis_backup"
)

$ErrorActionPreference = "Stop"

Write-Host "=== 1. PostgreSQL Readiness ===" -ForegroundColor Cyan
docker exec $ContainerName pg_isready -U $BackupUser -d $DatabaseName
if ($LASTEXITCODE -ne 0) { throw "PostgreSQL is not ready." }

Write-Host "`n=== 2. WAL Archiving, Role Security & RLS Posture ===" -ForegroundColor Cyan
$sql = @"
SELECT current_setting('server_version') AS pg_version,
       current_setting('wal_level') AS wal_level,
       current_setting('archive_mode') AS archive_mode,
       current_setting('archive_timeout') AS archive_timeout;

SELECT rolname, rolsuper, rolbypassrls
FROM pg_roles
WHERE rolname IN ('mis_migrator', 'mis_app', 'mis_backup')
ORDER BY rolname;

SELECT COUNT(*) AS rls_forced_tables
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity = true AND c.relforcerowsecurity = true;
"@
docker exec $ContainerName psql -U $BackupUser -d $DatabaseName -c $sql
if ($LASTEXITCODE -ne 0) { throw "Health SQL check failed." }

Write-Host "`n=== 3. pgBackRest Repository Status ===" -ForegroundColor Cyan
docker exec -u postgres $ContainerName pgbackrest --stanza=mis_main info
Write-Host "`nHealth check completed." -ForegroundColor Green
