-- Approval mode and limits on workspace_settings. Additive only, no data rewrite.
-- `agent_may_approve_outbound` stays as a column but is no longer read (replaced by `chat_approvals`);
-- where it was true nothing else changes. The per-day and per-month caps stay in `ai_budget`
-- (`perDayMicros`, `perMonthMicros`); `launch_limits` holds `{ "maxRecipients": n }` (default 200 when null).
-- `limits_confirmed_at` is null until the owner confirmed the limits once.
-- The table's tenant policy (workspace_settings_tenant) already covers the new columns.
-- down: ALTER TABLE "workspace_settings" DROP COLUMN "approval_mode", DROP COLUMN "chat_approvals",
--   DROP COLUMN "launch_limits", DROP COLUMN "limits_confirmed_at"; then remove journal entry 37.
ALTER TABLE "workspace_settings" ADD COLUMN "approval_mode" text DEFAULT 'ask_launches' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_approval_mode_check" CHECK ("approval_mode" IN ('ask_every', 'ask_launches', 'within_limits'));--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "chat_approvals" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "launch_limits" jsonb;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "limits_confirmed_at" timestamp with time zone;
