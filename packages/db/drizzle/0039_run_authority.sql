-- Run authority: the maximum a started run may spend, written by core when a paid start
-- action opens the run, and what its job ticks and manual refreshes have spent so far. Every priced call of
-- the run claims money here before it is made, so the cumulative maximum holds across refreshes, ticks and
-- retries. Additive only.
-- down: DROP TABLE "run_authority"; then remove journal entry 39.
CREATE TABLE "run_authority" (
	"workspace_id" text NOT NULL,
	"tool_id" text NOT NULL,
	"run_id" text NOT NULL,
	"max_micros" bigint NOT NULL,
	"spent_micros" bigint DEFAULT 0 NOT NULL,
	"started_by" text NOT NULL,
	"authorized_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_authority_pk" PRIMARY KEY("workspace_id","tool_id","run_id"),
	CONSTRAINT "run_authority_authorized_by_check" CHECK ("run_authority"."authorized_by" in ('person', 'chat', 'limits')),
	CONSTRAINT "run_authority_micros_check" CHECK ("run_authority"."max_micros" >= 0 and "run_authority"."spent_micros" >= 0)
);
--> statement-breakpoint
ALTER TABLE "run_authority" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "run_authority_tenant" ON "run_authority" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));
