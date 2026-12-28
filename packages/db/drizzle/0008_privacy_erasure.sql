ALTER TABLE "permission_event" ALTER COLUMN "person_id" DROP NOT NULL;
--> statement-breakpoint
-- Custom part: erasure keeps permission events but detaches them from the person.
-- The append-only trigger allows exactly one UPDATE transition: person_id and contact_point_id
-- set to null with every other column unchanged, performed inside ztr_detach_permission_events
-- (SECURITY DEFINER, so current_user is the function owner, never ztr_app). Everything else,
-- including DELETE, still raises.
CREATE OR REPLACE FUNCTION permission_event_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND current_setting('ztr.permission_detach', true) = 'on'
     AND current_user <> 'ztr_app'
     AND NEW.person_id IS NULL
     AND NEW.contact_point_id IS NULL
     AND (OLD.person_id IS NOT NULL OR OLD.contact_point_id IS NOT NULL)
     AND (to_jsonb(NEW) - 'person_id' - 'contact_point_id') = (to_jsonb(OLD) - 'person_id' - 'contact_point_id')
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'permission_event is append-only (% not allowed)', TG_OP
    USING ERRCODE = 'restrict_violation';
END
$$;
--> statement-breakpoint
-- The function owner (the migration role) is also subject to the forced RLS on permission_event;
-- this policy lets it see and update rows of the workspace in scope only.
CREATE POLICY "permission_event_detach" ON "permission_event" AS PERMISSIVE FOR ALL TO CURRENT_USER
  USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''))
  WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION ztr_detach_permission_events(p_person_ids uuid[], p_contact_point_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  ws text := nullif(current_setting('app.workspace_id', true), '');
  n integer;
BEGIN
  IF ws IS NULL THEN
    RAISE EXCEPTION 'ztr_detach_permission_events: no workspace in scope';
  END IF;
  PERFORM set_config('ztr.permission_detach', 'on', true);
  UPDATE permission_event
     SET person_id = NULL, contact_point_id = NULL
   WHERE workspace_id = ws
     AND (person_id = ANY (coalesce(p_person_ids, '{}'))
          OR contact_point_id = ANY (coalesce(p_contact_point_ids, '{}')));
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('ztr.permission_detach', 'off', true);
  RETURN n;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION ztr_detach_permission_events(uuid[], uuid[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ztr_detach_permission_events(uuid[], uuid[]) TO ztr_app;
