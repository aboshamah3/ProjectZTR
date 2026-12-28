-- One timeline per person. Additive: a nullable `event.person_id`, its index
-- and a backfill of old rows. `event` is partitioned by month (0006_event_partitions), so the
-- column and the index are declared on the parent and Postgres adds them to every partition.
--
-- person_id is `payload.personId` when that is a UUID, else `entity_id` when `entity_type = 'person'`
-- (the same rule as emitEvent in apps/core/src/registry/events.ts).
--
-- The backfill is ztr_backfill_event_person(): one UPDATE statement per partition, so no single
-- statement walks the whole event log. It only fills rows whose person_id is still null.
--
-- down / restore:
--   DROP FUNCTION IF EXISTS ztr_backfill_event_person();
--   DROP INDEX IF EXISTS "event_ws_person_idx";
--   ALTER TABLE "event" DROP COLUMN IF EXISTS "person_id";
--   then remove journal entry 28. The data is derivable from payload/entity_id, so a restore is
--   this migration again, or `SELECT ztr_backfill_event_person();` when the column still exists.
ALTER TABLE "event" ADD COLUMN "person_id" uuid;--> statement-breakpoint
CREATE INDEX "event_ws_person_idx" ON "event" USING btree ("workspace_id","person_id","occurred_at");--> statement-breakpoint
CREATE OR REPLACE FUNCTION ztr_backfill_event_person() RETURNS bigint
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  part regclass;
  n bigint;
  total bigint := 0;
  uuid_re constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  FOR part IN
    SELECT i.inhrelid::regclass FROM pg_inherits AS i WHERE i.inhparent = 'public.event'::regclass ORDER BY 1
  LOOP
    EXECUTE format(
      'UPDATE %s SET person_id = CASE '
      'WHEN jsonb_typeof(payload) = ''object'' AND (payload ->> ''personId'') ~ %L THEN (payload ->> ''personId'')::uuid '
      'ELSE entity_id::uuid END '
      'WHERE person_id IS NULL AND ('
      '(jsonb_typeof(payload) = ''object'' AND (payload ->> ''personId'') ~ %L) '
      'OR (entity_type = ''person'' AND entity_id ~ %L))',
      part, uuid_re, uuid_re, uuid_re
    );
    GET DIAGNOSTICS n = ROW_COUNT;
    total := total + n;
  END LOOP;
  RETURN total;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION ztr_backfill_event_person() FROM PUBLIC;
--> statement-breakpoint
SELECT ztr_backfill_event_person();
