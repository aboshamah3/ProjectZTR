-- Where a saved contact came from: a tool's prospecting source, its run and the
-- result row. Additive only.
-- down: DROP INDEX "source_record_ws_tool_run_idx"; ALTER TABLE "source_record" DROP COLUMN "result_id", DROP COLUMN "run_id", DROP COLUMN "source_id"; then remove journal entry 26.
ALTER TABLE "source_record" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "source_record" ADD COLUMN "run_id" text;--> statement-breakpoint
ALTER TABLE "source_record" ADD COLUMN "result_id" text;--> statement-breakpoint
CREATE INDEX "source_record_ws_tool_run_idx" ON "source_record" USING btree ("workspace_id","tool_id","run_id");