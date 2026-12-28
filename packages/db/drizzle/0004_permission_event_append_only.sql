-- Custom migration: permission_event is an append-only ledger. The trigger fires for every
-- role (including the table owner), so UPDATE and DELETE are rejected everywhere.
CREATE OR REPLACE FUNCTION permission_event_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'permission_event is append-only (% not allowed)', TG_OP
    USING ERRCODE = 'restrict_violation';
END
$$;
--> statement-breakpoint
CREATE TRIGGER permission_event_append_only
  BEFORE UPDATE OR DELETE ON permission_event
  FOR EACH ROW EXECUTE FUNCTION permission_event_append_only();
