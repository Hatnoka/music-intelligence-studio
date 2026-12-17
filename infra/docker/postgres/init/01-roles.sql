-- =============================================================================
-- Music Intelligence Studio — PostgreSQL Role Separation (Local Bootstrap)
-- Executed once on fresh database initialization as the bootstrap superuser.
-- =============================================================================

-- 1. Migration Role (owns schema & tables; runs Prisma migrations; NOT superuser)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mis_migrator') THEN
    CREATE ROLE mis_migrator
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION
      NOBYPASSRLS
      PASSWORD 'CHANGE_ME_MIGRATOR_LOCAL_DEV';
  END IF;
END
$$;

-- 2. Runtime Application Role (least privilege; NEVER superuser, NEVER bypasses RLS, NEVER owns tables)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mis_app') THEN
    CREATE ROLE mis_app
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION
      NOBYPASSRLS
      PASSWORD 'CHANGE_ME_APP_LOCAL_DEV';
  END IF;
END
$$;

-- 3. Dedicated Backup Role (separate credentials; read-only backup + WAL/checkpoint functions)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mis_backup') THEN
    CREATE ROLE mis_backup
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION
      NOBYPASSRLS
      PASSWORD 'CHANGE_ME_BACKUP_LOCAL_DEV';
  END IF;
END
$$;

GRANT pg_read_all_data TO mis_backup;
GRANT pg_read_all_settings TO mis_backup;
GRANT pg_read_all_stats TO mis_backup;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_backup_start(text, boolean) TO mis_backup;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_backup_stop(boolean) TO mis_backup;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_switch_wal() TO mis_backup;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_create_restore_point(text) TO mis_backup;

-- Allow mis_migrator to own and manage the public schema (and Prisma shadow/migration objects)
GRANT CONNECT ON DATABASE music_intelligence_studio TO mis_migrator, mis_app, mis_backup;
ALTER SCHEMA public OWNER TO mis_migrator;
GRANT USAGE, CREATE ON SCHEMA public TO mis_migrator;
GRANT USAGE ON SCHEMA public TO mis_app, mis_backup;

-- Restrict default PUBLIC schema privileges
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- Set default privileges for future tables created by mis_migrator
ALTER DEFAULT PRIVILEGES FOR ROLE mis_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO mis_app;

ALTER DEFAULT PRIVILEGES FOR ROLE mis_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO mis_app;
