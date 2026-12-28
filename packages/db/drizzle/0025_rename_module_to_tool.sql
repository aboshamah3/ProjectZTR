-- Rename: Module -> Tool. Written by hand: drizzle-kit
-- would drop and recreate the tables. Renames only; every row, id and reference is kept. Stored
-- strings that name the old noun are rewritten so rows written before the rename read the same
-- after it: event types and outbox topics (`module.*`), payload keys (`moduleId`), the loader's
-- `module_incompatible` code, pending approvals (`modules.*`, `module_jobs.*`), tool system
-- principals (`module:<id>`), credential names (`module.<id>.<provider>`, also inside
-- `tool_install.settings` and unused secret links), the erasure step `module_purge`, and each
-- installed tool's Postgres schema (`mod_<id>` -> `tool_<id>`, its `ztr:schema_version=` comment
-- moves with it). The RLS event trigger now covers `tool_*` schemas.
--
-- Down / restore (run as ztr_owner, in one transaction, then remove journal entry 25):
--   ALTER TABLE "tool_install" RENAME TO "module_install";
--   ALTER TABLE "module_install" RENAME COLUMN "tool_id" TO "module_id";
--   ALTER TABLE "module_install" RENAME CONSTRAINT "tool_install_pkey" TO "module_install_pkey";
--   ALTER TABLE "module_install" RENAME CONSTRAINT "tool_install_ws_tool_uq" TO "module_install_ws_module_uq";
--   ALTER POLICY "tool_install_tenant" ON "module_install" RENAME TO "module_install_tenant";
--   ALTER TABLE "tool_job" RENAME TO "module_job";
--   ALTER TABLE "module_job" RENAME COLUMN "tool_id" TO "module_id";
--   ALTER TABLE "module_job" RENAME CONSTRAINT "tool_job_pkey" TO "module_job_pkey";
--   ALTER TABLE "module_job" RENAME CONSTRAINT "tool_job_ws_tool_idempotency_uq" TO "module_job_ws_module_idempotency_uq";
--   ALTER POLICY "tool_job_tenant" ON "module_job" RENAME TO "module_job_tenant";
--   ALTER TABLE "tool_kv" RENAME TO "module_kv";
--   ALTER TABLE "module_kv" RENAME COLUMN "tool_id" TO "module_id";
--   ALTER TABLE "module_kv" RENAME CONSTRAINT "tool_kv_workspace_id_tool_id_key_pk" TO "module_kv_workspace_id_module_id_key_pk";
--   ALTER POLICY "tool_kv_tenant" ON "module_kv" RENAME TO "module_kv_tenant";
--   ALTER TABLE "tool_risk_ack" RENAME TO "module_risk_ack";
--   ALTER TABLE "module_risk_ack" RENAME COLUMN "tool_id" TO "module_id";
--   ALTER TABLE "module_risk_ack" RENAME COLUMN "tool_version" TO "module_version";
--   ALTER TABLE "module_risk_ack" RENAME CONSTRAINT "tool_risk_ack_workspace_id_tool_id_provider_id_pk" TO "module_risk_ack_workspace_id_module_id_provider_id_pk";
--   ALTER POLICY "tool_risk_ack_tenant" ON "module_risk_ack" RENAME TO "module_risk_ack_tenant";
--   ALTER TABLE "source_record" RENAME COLUMN "tool_id" TO "module_id";
--   ALTER TABLE "usage_ledger" RENAME COLUMN "tool_id" TO "module_id";
--   ALTER TABLE "dispatch" RENAME COLUMN "sequencer_tool_id" TO "sequencer_module_id";
--   UPDATE "event" SET "type" = 'module.' || substr("type", 6) WHERE "type" LIKE 'tool.%';
--   UPDATE "outbox" SET "topic" = 'module.' || substr("topic", 6) WHERE "topic" LIKE 'tool.%';
--   UPDATE "event" / "outbox" SET "payload" = ("payload" - 'toolId') || jsonb_build_object('moduleId', "payload" -> 'toolId') WHERE ... "payload" ? 'toolId' AND NOT "payload" ? 'moduleId';
--   UPDATE "event" / "outbox" SET "payload" = jsonb_set("payload", '{code}', '"module_incompatible"') WHERE "payload" ->> 'code' = 'tool_incompatible';
--   UPDATE "approval" SET "action_id" = 'modules.' || substr("action_id", 7) WHERE "status" = 'pending' AND "action_id" LIKE 'tools.%';
--   UPDATE "approval" SET "action_id" = 'module_jobs.' || substr("action_id", 11) WHERE "status" = 'pending' AND "action_id" LIKE 'tool\_jobs.%';
--   For each principal column below: SET col = 'module:' || substr(col, 6) WHERE col LIKE 'tool:%';
--   UPDATE "credential" SET "name" = 'module.' || substr("name", 6) WHERE "name" LIKE 'tool.%';
--   UPDATE "secret_link" SET "credential_name" = 'module.' || substr("credential_name", 6) WHERE "used_at" IS NULL AND "credential_name" LIKE 'tool.%';
--   UPDATE "module_install" SET "settings" = jsonb_set("settings", '{credentialName}', to_jsonb('module.' || substr("settings" ->> 'credentialName', 6))) WHERE "settings" ->> 'credentialName' LIKE 'tool.%';
--   UPDATE "module_install" SET "reason" = 'module_incompatible' || substr("reason", 18) WHERE "reason" LIKE 'tool\_incompatible%';
--   UPDATE "module_install" SET "settings" = jsonb_set("settings", '{lastMessage}', to_jsonb('module_incompatible' || substr("settings" ->> 'lastMessage', 18))) WHERE "settings" ->> 'lastMessage' LIKE 'tool\_incompatible%';
--   UPDATE "erasure_job" SET "steps" = replace("steps"::text, '"tool_purge"', '"module_purge"')::jsonb WHERE "steps"::text LIKE '%"tool_purge"%';
--   For each schema "tool_<x>" with a "ztr:schema_version=" comment: ALTER SCHEMA "tool_<x>" RENAME TO "mod_<x>";
--   Re-create ztr_force_rls() from 0000_bootstrap.sql (LIKE 'mod\_%').
-- (Before the rename no stored string started with 'tool.', 'tools.', 'tool_jobs.' or 'tool:', and
-- no schema was named 'tool_*', so the inverse statements touch only what this migration or the
-- renamed code wrote.)

ALTER TABLE "module_install" RENAME TO "tool_install";--> statement-breakpoint
ALTER TABLE "tool_install" RENAME COLUMN "module_id" TO "tool_id";--> statement-breakpoint
ALTER TABLE "tool_install" RENAME CONSTRAINT "module_install_pkey" TO "tool_install_pkey";--> statement-breakpoint
ALTER TABLE "tool_install" RENAME CONSTRAINT "module_install_ws_module_uq" TO "tool_install_ws_tool_uq";--> statement-breakpoint
ALTER POLICY "module_install_tenant" ON "tool_install" RENAME TO "tool_install_tenant";--> statement-breakpoint
ALTER TABLE "module_job" RENAME TO "tool_job";--> statement-breakpoint
ALTER TABLE "tool_job" RENAME COLUMN "module_id" TO "tool_id";--> statement-breakpoint
ALTER TABLE "tool_job" RENAME CONSTRAINT "module_job_pkey" TO "tool_job_pkey";--> statement-breakpoint
ALTER TABLE "tool_job" RENAME CONSTRAINT "module_job_ws_module_idempotency_uq" TO "tool_job_ws_tool_idempotency_uq";--> statement-breakpoint
ALTER POLICY "module_job_tenant" ON "tool_job" RENAME TO "tool_job_tenant";--> statement-breakpoint
ALTER TABLE "module_kv" RENAME TO "tool_kv";--> statement-breakpoint
ALTER TABLE "tool_kv" RENAME COLUMN "module_id" TO "tool_id";--> statement-breakpoint
ALTER TABLE "tool_kv" RENAME CONSTRAINT "module_kv_workspace_id_module_id_key_pk" TO "tool_kv_workspace_id_tool_id_key_pk";--> statement-breakpoint
ALTER POLICY "module_kv_tenant" ON "tool_kv" RENAME TO "tool_kv_tenant";--> statement-breakpoint
ALTER TABLE "module_risk_ack" RENAME TO "tool_risk_ack";--> statement-breakpoint
ALTER TABLE "tool_risk_ack" RENAME COLUMN "module_id" TO "tool_id";--> statement-breakpoint
ALTER TABLE "tool_risk_ack" RENAME COLUMN "module_version" TO "tool_version";--> statement-breakpoint
ALTER TABLE "tool_risk_ack" RENAME CONSTRAINT "module_risk_ack_workspace_id_module_id_provider_id_pk" TO "tool_risk_ack_workspace_id_tool_id_provider_id_pk";--> statement-breakpoint
ALTER POLICY "module_risk_ack_tenant" ON "tool_risk_ack" RENAME TO "tool_risk_ack_tenant";--> statement-breakpoint
ALTER TABLE "source_record" RENAME COLUMN "module_id" TO "tool_id";--> statement-breakpoint
ALTER TABLE "usage_ledger" RENAME COLUMN "module_id" TO "tool_id";--> statement-breakpoint
ALTER TABLE "dispatch" RENAME COLUMN "sequencer_module_id" TO "sequencer_tool_id";--> statement-breakpoint
-- "event" is partitioned by month: the updates run on the parent and reach every partition.
UPDATE "event" SET "type" = 'tool.' || substr("type", 8) WHERE "type" LIKE 'module.%';--> statement-breakpoint
UPDATE "outbox" SET "topic" = 'tool.' || substr("topic", 8) WHERE "topic" LIKE 'module.%';--> statement-breakpoint
UPDATE "event" SET "payload" = ("payload" - 'moduleId') || jsonb_build_object('toolId', "payload" -> 'moduleId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'moduleId' AND NOT "payload" ? 'toolId';--> statement-breakpoint
UPDATE "outbox" SET "payload" = ("payload" - 'moduleId') || jsonb_build_object('toolId', "payload" -> 'moduleId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'moduleId' AND NOT "payload" ? 'toolId';--> statement-breakpoint
UPDATE "event" SET "payload" = jsonb_set("payload", '{code}', '"tool_incompatible"') WHERE jsonb_typeof("payload") = 'object' AND "payload" ->> 'code' = 'module_incompatible';--> statement-breakpoint
UPDATE "outbox" SET "payload" = jsonb_set("payload", '{code}', '"tool_incompatible"') WHERE jsonb_typeof("payload") = 'object' AND "payload" ->> 'code' = 'module_incompatible';--> statement-breakpoint
UPDATE "approval" SET "action_id" = 'tools.' || substr("action_id", 9) WHERE "status" = 'pending' AND "action_id" LIKE 'modules.%';--> statement-breakpoint
UPDATE "approval" SET "action_id" = 'tool_jobs.' || substr("action_id", 13) WHERE "status" = 'pending' AND "action_id" LIKE 'module\_jobs.%';--> statement-breakpoint
-- Tool system principals (`module:<id>` -> `tool:<id>`) wherever a principal id is stored.
UPDATE "event" SET "actor" = 'tool:' || substr("actor", 8) WHERE "actor" LIKE 'module:%';--> statement-breakpoint
UPDATE "approval" SET "requested_by" = 'tool:' || substr("requested_by", 8) WHERE "requested_by" LIKE 'module:%';--> statement-breakpoint
UPDATE "approval" SET "decided_by" = 'tool:' || substr("decided_by", 8) WHERE "decided_by" LIKE 'module:%';--> statement-breakpoint
UPDATE "idempotency_key" SET "principal_id" = 'tool:' || substr("principal_id", 8) WHERE "principal_id" LIKE 'module:%';--> statement-breakpoint
UPDATE "auto_send_limit" SET "opened_by" = 'tool:' || substr("opened_by", 8) WHERE "opened_by" LIKE 'module:%';--> statement-breakpoint
UPDATE "secret_link" SET "created_by" = 'tool:' || substr("created_by", 8) WHERE "created_by" LIKE 'module:%';--> statement-breakpoint
UPDATE "entity_redirect" SET "merged_by" = 'tool:' || substr("merged_by", 8) WHERE "merged_by" LIKE 'module:%';--> statement-breakpoint
UPDATE "source_record" SET "attested_by" = 'tool:' || substr("attested_by", 8) WHERE "attested_by" LIKE 'module:%';--> statement-breakpoint
-- Credential names (`module.<id>.<provider>` -> `tool.<id>.<provider>`). Values are sealed with the
-- workspace key, not the name, so a renamed row still opens.
UPDATE "credential" SET "name" = 'tool.' || substr("name", 8) WHERE "name" LIKE 'module.%';--> statement-breakpoint
UPDATE "secret_link" SET "credential_name" = 'tool.' || substr("credential_name", 8) WHERE "used_at" IS NULL AND "credential_name" LIKE 'module.%';--> statement-breakpoint
UPDATE "tool_install" SET "settings" = jsonb_set("settings", '{credentialName}', to_jsonb('tool.' || substr("settings" ->> 'credentialName', 8))) WHERE jsonb_typeof("settings") = 'object' AND "settings" ->> 'credentialName' LIKE 'module.%';--> statement-breakpoint
UPDATE "tool_install" SET "reason" = 'tool_incompatible' || substr("reason", 20) WHERE "reason" LIKE 'module\_incompatible%';--> statement-breakpoint
UPDATE "tool_install" SET "settings" = jsonb_set("settings", '{lastMessage}', to_jsonb('tool_incompatible' || substr("settings" ->> 'lastMessage', 20))) WHERE jsonb_typeof("settings") = 'object' AND "settings" ->> 'lastMessage' LIKE 'module\_incompatible%';--> statement-breakpoint
-- A resumable erasure records each finished step by name; keep a crashed job from repeating one.
UPDATE "erasure_job" SET "steps" = replace("steps"::text, '"module_purge"', '"tool_purge"')::jsonb WHERE "steps"::text LIKE '%"module_purge"%';--> statement-breakpoint
-- Each installed tool's schema: `mod_<id>` -> `tool_<id>`. ALTER SCHEMA ... RENAME keeps the
-- schema's comment (`ztr:schema_version=<n>`), its tables, rows, grants and RLS policies.
DO $$
DECLARE
  s record;
BEGIN
  FOR s IN SELECT nspname FROM pg_namespace WHERE nspname LIKE 'mod\_%' LOOP
    EXECUTE format('ALTER SCHEMA %I RENAME TO %I', s.nspname, 'tool_' || substr(s.nspname, 5));
  END LOOP;
END
$$;--> statement-breakpoint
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
      AND (ns.nspname = 'public' OR ns.nspname LIKE 'tool\_%')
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
