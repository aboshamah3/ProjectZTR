-- `system.next`: per principal, the newest event `since` already showed. The cursor is the
-- event's `occurred_at` in epoch microseconds; it only moves forward (`greatest`). Additive only.
-- down: DROP TABLE "next_seen"; then remove journal entry 41.
CREATE TABLE "next_seen" (
	"workspace_id" text NOT NULL,
	"principal_id" text NOT NULL,
	"event_cursor" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "next_seen_pk" PRIMARY KEY("workspace_id","principal_id")
);
--> statement-breakpoint
ALTER TABLE "next_seen" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "next_seen_tenant" ON "next_seen" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));
