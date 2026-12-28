ALTER TABLE "journey" ADD COLUMN "delivery" text DEFAULT 'native' NOT NULL;--> statement-breakpoint
ALTER TABLE "dispatch" ADD COLUMN "delegate_ref" text;--> statement-breakpoint
CREATE INDEX "dispatch_ws_enrollment_idx" ON "dispatch" USING btree ("workspace_id","enrollment_id");