-- Several connected providers per tool (multi-provider connections, task 1.1): one row per (workspace, tool, provider).
-- `tool_install.provider_id` stays and means the default provider. Additive only, plus a backfill of one connection
-- per existing install that has a provider. The backfill is idempotent (ON CONFLICT DO NOTHING).
-- down: DROP TABLE "tool_connection"; then remove journal entry 35.
CREATE TABLE "tool_connection" (
	"workspace_id" text NOT NULL,
	"tool_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"state" text DEFAULT 'needs_key' NOT NULL,
	"credential_name" text,
	"settings" jsonb,
	"last_check" text DEFAULT 'never' NOT NULL,
	"last_message" text,
	"failed_checks" integer DEFAULT 0 NOT NULL,
	"health_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tool_connection_pk" PRIMARY KEY("workspace_id","tool_id","provider_id")
);
--> statement-breakpoint
ALTER TABLE "tool_connection" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "tool_connection" ADD CONSTRAINT "tool_connection_install_fk" FOREIGN KEY ("workspace_id","tool_id") REFERENCES "public"."tool_install"("workspace_id","tool_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tool_connection_tenant" ON "tool_connection" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
-- Backfill (tool_connection_backfill). Install state -> connection state:
--   active -> active; needs_key -> needs_key;
--   paused by a failed check (not by a person, re-approval or an incompatible bundle) -> failed; other paused -> paused;
--   installed (key present, check never passed) -> failed.
-- The credential name is `tool.<tool>.<provider>` when the install references a credential, else null (keyless
-- provider). `settings` is the provider part of the install's settings (`settings.values`).
INSERT INTO "tool_connection" (
	"workspace_id", "tool_id", "provider_id", "state", "credential_name", "settings",
	"last_check", "last_message", "failed_checks", "health_checked_at", "created_at", "updated_at"
)
SELECT
	i."workspace_id",
	i."tool_id",
	i."provider_id",
	CASE
		WHEN i."state" = 'active' THEN 'active'
		WHEN i."state" = 'needs_key' THEN 'needs_key'
		WHEN i."state" = 'paused'
			AND i."settings"->>'lastCheck' = 'failed'
			AND coalesce(i."settings"->>'pausedByUser', 'false') <> 'true'
			AND coalesce(i."settings"->>'reapproval', 'false') <> 'true'
			AND coalesce(i."settings"->>'incompatible', 'false') <> 'true' THEN 'failed'
		WHEN i."state" = 'paused' THEN 'paused'
		ELSE 'failed'
	END,
	CASE WHEN jsonb_typeof(i."settings"->'credentialName') = 'string'
		THEN 'tool.' || i."tool_id" || '.' || i."provider_id" END,
	nullif(i."settings"->'values', 'null'::jsonb),
	CASE WHEN i."settings"->>'lastCheck' IN ('ok', 'failed', 'never') THEN i."settings"->>'lastCheck' ELSE 'never' END,
	coalesce(i."settings"->>'lastMessage', CASE WHEN i."state" <> 'active' THEN i."reason" END),
	CASE WHEN jsonb_typeof(i."settings"->'failedChecks') = 'number'
		THEN greatest(0, (i."settings"->>'failedChecks')::numeric::int) ELSE 0 END,
	i."health_checked_at",
	i."created_at",
	i."updated_at"
FROM "tool_install" i
WHERE i."provider_id" IS NOT NULL
ON CONFLICT ("workspace_id", "tool_id", "provider_id") DO NOTHING;
