-- Custom migration: monthly partitions for the audit `event` table.
-- `event` itself is created by 0005_running_tables (PARTITION BY RANGE (occurred_at)).
-- Postgres does not apply a parent's policies to direct access on a child partition, so every
-- child gets RLS enabled and forced plus its own tenant policy for ztr_app.
--
-- SECURITY DEFINER: runs as the migration role (ztr_owner) so the runtime role can call it
-- (for example from a scheduled maintenance job) without CREATE on the schema. Children are
-- owned by ztr_owner, so the default privileges from 0000_bootstrap grant ztr_app access.
CREATE OR REPLACE FUNCTION ztr_ensure_event_partition(month date) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  lower_bound date := date_trunc('month', month)::date;
  upper_bound date := (date_trunc('month', month) + interval '1 month')::date;
  child text := format('event_%s', to_char(lower_bound, 'YYYY_MM'));
BEGIN
  IF to_regclass(format('public.%I', child)) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE public.%I PARTITION OF public.event FOR VALUES FROM (%L) TO (%L)',
      child, lower_bound::timestamptz, upper_bound::timestamptz
    );
  END IF;
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY', child);
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = child AND policyname = 'event_tenant'
  ) THEN
    EXECUTE format(
      'CREATE POLICY event_tenant ON public.%I AS PERMISSIVE FOR ALL TO ztr_app '
      'USING (workspace_id = nullif(current_setting(''app.workspace_id'', true), '''')) '
      'WITH CHECK (workspace_id = nullif(current_setting(''app.workspace_id'', true), ''''))',
      child
    );
  END IF;
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO ztr_app', child);
  RETURN child;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION ztr_ensure_event_partition(date) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ztr_ensure_event_partition(date) TO ztr_app;
--> statement-breakpoint
-- The current month and the next two; a scheduled job keeps creating months ahead.
SELECT ztr_ensure_event_partition((now() + make_interval(months => m))::date)
FROM generate_series(0, 2) AS m;
