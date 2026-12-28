-- Custom migration: extensions, runtime role, default privileges and forced RLS.
-- Runs as ztr_owner (the migration role). No secrets here: the ztr_app password
-- is set out of band (see packages/db/src/migrate.ts syncAppRolePassword).

CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pgcrypto;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ztr_app') THEN
    CREATE ROLE ztr_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  ELSE
    ALTER ROLE ztr_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO ztr_app;
--> statement-breakpoint
-- No IN SCHEMA clause: applies to tables ztr_owner creates in any schema (public and mod_*).
ALTER DEFAULT PRIVILEGES GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ztr_app;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES GRANT USAGE, SELECT ON SEQUENCES TO ztr_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION ztr_force_rls() RETURNS event_trigger
LANGUAGE plpgsql
AS $$
DECLARE
  cmd record;
BEGIN
  FOR cmd IN
    SELECT c.objid, c.object_identity
    FROM pg_event_trigger_ddl_commands() AS c
    JOIN pg_class AS rel ON rel.oid = c.objid
    JOIN pg_namespace AS ns ON ns.oid = rel.relnamespace
    WHERE c.object_type IN ('table')
      AND rel.relkind IN ('r', 'p')
      AND (ns.nspname = 'public' OR ns.nspname LIKE 'mod\_%')
      AND NOT (rel.relrowsecurity AND rel.relforcerowsecurity)
      AND EXISTS (
        SELECT 1 FROM pg_attribute AS a
        WHERE a.attrelid = rel.oid AND a.attname = 'workspace_id' AND NOT a.attisdropped
      )
  LOOP
    -- The guard above (NOT already enabled+forced) stops this ALTER from re-triggering work.
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY', cmd.object_identity);
  END LOOP;
END
$$;
--> statement-breakpoint
DROP EVENT TRIGGER IF EXISTS ztr_force_rls;
--> statement-breakpoint
CREATE EVENT TRIGGER ztr_force_rls ON ddl_command_end
  WHEN TAG IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO', 'ALTER TABLE')
  EXECUTE FUNCTION ztr_force_rls();
