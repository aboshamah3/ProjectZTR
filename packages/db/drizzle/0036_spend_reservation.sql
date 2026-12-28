-- Spend reservations: money held against the day and month caps before a billable attempt,
-- written on its own committed transaction and settled into usage_ledger afterwards. Additive only.
-- down: DROP TABLE "spend_reservation"; then remove journal entry 36.
CREATE TABLE "spend_reservation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"tool_id" text,
	"provider" text,
	"run_id" text,
	"micros" bigint NOT NULL,
	"state" text DEFAULT 'held' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "spend_reservation_kind_check" CHECK ("spend_reservation"."kind" in ('ai', 'provider', 'send')),
	CONSTRAINT "spend_reservation_state_check" CHECK ("spend_reservation"."state" in ('held', 'settled', 'released')),
	CONSTRAINT "spend_reservation_micros_check" CHECK ("spend_reservation"."micros" >= 0)
);
--> statement-breakpoint
ALTER TABLE "spend_reservation" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "spend_reservation_ws_held_idx" ON "spend_reservation" USING btree ("workspace_id","created_at") WHERE "spend_reservation"."state" = 'held';--> statement-breakpoint
CREATE POLICY "spend_reservation_tenant" ON "spend_reservation" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));