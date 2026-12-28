-- Who authorised a launch, and a single message, to send. Additive only, no data rewrite.
-- `campaign_launch.authorization`: { by: 'person' | 'chat' | 'limits', principalId, at, recipients, contentHash },
-- written when the launch is approved or started; the channel sender accepts a launch whose authorization's
-- contentHash equals the launch's. Null on launches approved before this migration (their approval row decides).
-- `dispatch.authorization`: { by: 'limits', principalId, at } on a single message an owner assistant sent
-- under the approval mode (no per-message ticket); null otherwise.
-- Both tables' tenant policies (campaign_launch_tenant, dispatch_tenant) already cover the new columns.
-- down: ALTER TABLE "campaign_launch" DROP COLUMN "authorization"; ALTER TABLE "dispatch" DROP COLUMN "authorization";
--   then remove journal entry 38.
ALTER TABLE "campaign_launch" ADD COLUMN "authorization" jsonb;--> statement-breakpoint
ALTER TABLE "dispatch" ADD COLUMN "authorization" jsonb;
