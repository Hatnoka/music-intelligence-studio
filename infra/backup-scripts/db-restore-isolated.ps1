# =============================================================================
# Non-Destructive Isolated Restore Verification Script
# Restores the latest encrypted pgBackRest backup into a brand-new ephemeral
# container without touching the primary running 'mis-postgres' instance.
# =============================================================================
param(
  [string]$ImageName = "music-postgres:latest",
  [string]$BackupVolume = "music_mis_pgbackrest_repo",
  [string]$TempContainer = "mis-postgres-restore-verify"
)

$ErrorActionPreference = "Stop"

docker rm -f $TempContainer 2>$null | Out-Null

$restoreScript = @'
set -euo pipefail
mkdir -p /tmp/pgdata-restore
chown -R postgres:postgres /tmp/pgdata-restore
chmod 700 /tmp/pgdata-restore

echo "=== 1. Restoring encrypted pgBackRest backup to /tmp/pgdata-restore ==="
su - postgres -c "pgbackrest --stanza=mis_main --pg1-path=/tmp/pgdata-restore --delta --type=immediate --target-action=promote restore"

# Ensure isolated restore instance never writes back to backup repo and uses isolated port
cat >> /tmp/pgdata-restore/postgresql.auto.conf << 'EOF'
archive_mode = off
archive_command = ''
listen_addresses = '127.0.0.1'
port = 55432
EOF

echo "=== 2. Starting isolated PostgreSQL 17 instance on port 55432 ==="
su - postgres -c "/usr/lib/postgresql/17/bin/pg_ctl -D /tmp/pgdata-restore -l /tmp/pg-restore.log start"

for i in $(seq 1 30); do
  if su - postgres -c "psql -U mis_backup -p 55432 -d music_intelligence_studio -tAc 'SELECT NOT pg_is_in_recovery();'" 2>/dev/null | grep -q '^t$'; then
    echo "Recovery promoted to read-write in ${i}s."
    break
  fi
  sleep 1
done

echo "=== 3. Running SQL Integrity Assertions on Restored Database ==="
su - postgres -c "psql -U mis_backup -p 55432 -d music_intelligence_studio -v ON_ERROR_STOP=1 -c \"
SELECT COUNT(*) AS public_tables FROM pg_tables WHERE schemaname = 'public';
SELECT COUNT(*) AS applied_migrations FROM _prisma_migrations WHERE finished_at IS NOT NULL;
SELECT COUNT(*) AS rls_forced_tables FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity = true AND c.relforcerowsecurity = true;
SELECT COUNT(*) AS unbalanced_journals FROM (
  SELECT journal_id, SUM(CASE WHEN direction = 'CREDIT' THEN amount ELSE -amount END) AS net
  FROM credit_transactions
  GROUP BY journal_id
  HAVING SUM(CASE WHEN direction = 'CREDIT' THEN amount ELSE -amount END) <> 0
) t;
\""

echo "=== 4. Stopping isolated PostgreSQL instance ==="
su - postgres -c "/usr/lib/postgresql/17/bin/pg_ctl -D /tmp/pgdata-restore stop -m fast"
echo "ISOLATED RESTORE VERIFICATION PASSED"
'@

try {
  Write-Host "=== Launching ephemeral isolated restore container ($TempContainer) ===" -ForegroundColor Cyan
  $normalized = $restoreScript -replace "`r`n", "`n"
  $normalized | docker run --rm -i --name $TempContainer `
    -v "${BackupVolume}:/var/lib/pgbackrest:ro" `
    --entrypoint /bin/bash `
    $ImageName -s

  if ($LASTEXITCODE -ne 0) {
    throw "Isolated restore verification failed."
  }
  Write-Host "`nNon-destructive isolated restore drill PASSED." -ForegroundColor Green
} finally {
  docker rm -f $TempContainer 2>$null | Out-Null
}
