-- Budget notices: one row per spend cap and UTC day on which a reservation was refused,
-- so `budget.exhausted` is emitted at most once per cap per day. Written by `reserve` on its own committed
-- connection. Additive only.
-- down: DROP TABLE "budget_notice"; then remove journal entry 40.
CREATE TABLE "budget_notice" (
	"workspace_id" text NOT NULL,
	"cap" text NOT NULL,
	"day" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budget_notice_pk" PRIMARY KEY("workspace_id","cap","day"),
	CONSTRAINT "budget_notice_cap_check" CHECK ("budget_notice"."cap" in ('per_hour', 'per_day', 'per_month'))
);
--> statement-breakpoint
ALTER TABLE "budget_notice" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "budget_notice_tenant" ON "budget_notice" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));
