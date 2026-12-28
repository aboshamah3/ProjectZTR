CREATE INDEX "contact_point_value_trgm_idx" ON "contact_point" USING gin ("value_canonical" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "person_ws_created_idx" ON "person" USING btree ("workspace_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "person_display_name_trgm_idx" ON "person" USING gin ("display_name" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "approval_ws_decided_idx" ON "approval" USING btree ("workspace_id","decided_by","decided_at");--> statement-breakpoint
CREATE INDEX "dispatch_ws_person_state_idx" ON "dispatch" USING btree ("workspace_id","person_id","state");--> statement-breakpoint
CREATE INDEX "dispatch_ws_account_state_updated_idx" ON "dispatch" USING btree ("workspace_id","channel_account_id","state","updated_at");