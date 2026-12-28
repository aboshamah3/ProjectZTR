-- Rename: Journey -> Campaign. Written by hand: drizzle-kit would drop and
-- recreate the tables. Renames only; every campaign, its steps, every enrollment (the table keeps
-- its name) and every auto-send limit keep their rows. Stored strings that name the old noun
-- (event types and entity types, outbox topics, pending approvals of `journeys.*`, and the setup
-- wizard's `prepare.journeyId` in workspace_settings) are rewritten so rows written before the
-- rename read the same after it.
--
-- Down / restore (run as ztr_owner, in one transaction, then remove journal entry 24):
--   ALTER TABLE "campaign" RENAME TO "journey";
--   ALTER TABLE "campaign_step" RENAME TO "journey_step";
--   ALTER TABLE "journey_step" RENAME COLUMN "campaign_id" TO "journey_id";
--   ALTER TABLE "journey_step" RENAME COLUMN "campaign_version" TO "journey_version";
--   ALTER TABLE "enrollment" RENAME COLUMN "campaign_id" TO "journey_id";
--   ALTER TABLE "enrollment" RENAME COLUMN "campaign_version" TO "journey_version";
--   ALTER TABLE "auto_send_limit" RENAME COLUMN "campaign_id" TO "journey_id";
--   ALTER TABLE "auto_send_limit" RENAME COLUMN "campaign_version" TO "journey_version";
--   ALTER TABLE "journey" RENAME CONSTRAINT "campaign_pkey" TO "journey_pkey";
--   ALTER TABLE "journey_step" RENAME CONSTRAINT "campaign_step_pkey" TO "journey_step_pkey";
--   ALTER TABLE "journey_step" RENAME CONSTRAINT "campaign_step_campaign_id_campaign_id_fk" TO "journey_step_journey_id_journey_id_fk";
--   ALTER TABLE "journey_step" RENAME CONSTRAINT "campaign_step_ws_campaign_version_position_uq" TO "journey_step_ws_journey_version_position_uq";
--   ALTER TABLE "enrollment" RENAME CONSTRAINT "enrollment_campaign_id_campaign_id_fk" TO "enrollment_journey_id_journey_id_fk";
--   ALTER TABLE "auto_send_limit" RENAME CONSTRAINT "auto_send_limit_campaign_id_campaign_id_fk" TO "auto_send_limit_journey_id_journey_id_fk";
--   ALTER INDEX "enrollment_ws_person_campaign_live_uq" RENAME TO "enrollment_ws_person_journey_live_uq";
--   ALTER POLICY "campaign_tenant" ON "journey" RENAME TO "journey_tenant";
--   ALTER POLICY "campaign_step_tenant" ON "journey_step" RENAME TO "journey_step_tenant";
--   UPDATE "event" SET "type" = replace("type", 'campaign.', 'journey.') WHERE "type" LIKE 'campaign.%';
--   UPDATE "event" SET "entity_type" = 'journey' WHERE "entity_type" = 'campaign';
--   UPDATE "outbox" SET "topic" = replace("topic", 'campaign.', 'journey.') WHERE "topic" LIKE 'campaign.%';
--   UPDATE "approval" SET "action_id" = replace("action_id", 'campaigns.', 'journeys.') WHERE "status" = 'pending' AND "action_id" LIKE 'campaigns.%';
--   UPDATE "workspace_settings" SET "wizard" = jsonb_set("wizard" #- '{prepare,campaignId}', '{prepare,journeyId}', "wizard" #> '{prepare,campaignId}') WHERE "wizard" #> '{prepare,campaignId}' IS NOT NULL;
--   UPDATE "event" SET "payload" = ("payload" - 'coreCampaignId') || jsonb_build_object('journeyId', "payload" -> 'coreCampaignId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'coreCampaignId' AND NOT "payload" ? 'journeyId';
--   UPDATE "event" SET "payload" = ("payload" - 'campaignId') || jsonb_build_object('journeyId', "payload" -> 'campaignId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'campaignId' AND NOT "payload" ? 'journeyId' AND "type" NOT LIKE 'voyciv.%';
--   UPDATE "event" SET "payload" = ("payload" - 'campaignVersion') || jsonb_build_object('journeyVersion', "payload" -> 'campaignVersion') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'campaignVersion' AND NOT "payload" ? 'journeyVersion';
--   UPDATE "event" SET "payload" = jsonb_set("payload", '{reason}', '"journey_version_changed"') WHERE jsonb_typeof("payload") = 'object' AND "payload" ->> 'reason' = 'campaign_version_changed';
--   UPDATE "outbox" SET "payload" = ("payload" - 'coreCampaignId') || jsonb_build_object('journeyId', "payload" -> 'coreCampaignId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'coreCampaignId' AND NOT "payload" ? 'journeyId';
--   UPDATE "outbox" SET "payload" = ("payload" - 'campaignId') || jsonb_build_object('journeyId', "payload" -> 'campaignId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'campaignId' AND NOT "payload" ? 'journeyId' AND "topic" NOT LIKE 'voyciv.%';
--   UPDATE "outbox" SET "payload" = ("payload" - 'campaignVersion') || jsonb_build_object('journeyVersion', "payload" -> 'campaignVersion') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'campaignVersion' AND NOT "payload" ? 'journeyVersion';
--   UPDATE "outbox" SET "payload" = jsonb_set("payload", '{reason}', '"journey_version_changed"') WHERE jsonb_typeof("payload") = 'object' AND "payload" ->> 'reason' = 'campaign_version_changed';
--   (VoyCiv's own events name the VoyCiv campaign `campaignId` before and after the rename: the
--   inverse leaves them alone.)
-- (Before the rename no stored string started with 'campaign.' or 'campaigns.' — VoyCiv's own
-- event is 'voyciv.campaign.launched' and its actions 'voyciv.campaigns.*', which none of these
-- patterns match — so the inverse updates touch only rows this migration or the renamed code wrote.)

ALTER TABLE "journey" RENAME TO "campaign";--> statement-breakpoint
ALTER TABLE "journey_step" RENAME TO "campaign_step";--> statement-breakpoint
ALTER TABLE "campaign_step" RENAME COLUMN "journey_id" TO "campaign_id";--> statement-breakpoint
ALTER TABLE "campaign_step" RENAME COLUMN "journey_version" TO "campaign_version";--> statement-breakpoint
ALTER TABLE "enrollment" RENAME COLUMN "journey_id" TO "campaign_id";--> statement-breakpoint
ALTER TABLE "enrollment" RENAME COLUMN "journey_version" TO "campaign_version";--> statement-breakpoint
ALTER TABLE "auto_send_limit" RENAME COLUMN "journey_id" TO "campaign_id";--> statement-breakpoint
ALTER TABLE "auto_send_limit" RENAME COLUMN "journey_version" TO "campaign_version";--> statement-breakpoint
ALTER TABLE "campaign" RENAME CONSTRAINT "journey_pkey" TO "campaign_pkey";--> statement-breakpoint
ALTER TABLE "campaign_step" RENAME CONSTRAINT "journey_step_pkey" TO "campaign_step_pkey";--> statement-breakpoint
ALTER TABLE "campaign_step" RENAME CONSTRAINT "journey_step_journey_id_journey_id_fk" TO "campaign_step_campaign_id_campaign_id_fk";--> statement-breakpoint
ALTER TABLE "campaign_step" RENAME CONSTRAINT "journey_step_ws_journey_version_position_uq" TO "campaign_step_ws_campaign_version_position_uq";--> statement-breakpoint
ALTER TABLE "enrollment" RENAME CONSTRAINT "enrollment_journey_id_journey_id_fk" TO "enrollment_campaign_id_campaign_id_fk";--> statement-breakpoint
ALTER TABLE "auto_send_limit" RENAME CONSTRAINT "auto_send_limit_journey_id_journey_id_fk" TO "auto_send_limit_campaign_id_campaign_id_fk";--> statement-breakpoint
ALTER INDEX "enrollment_ws_person_journey_live_uq" RENAME TO "enrollment_ws_person_campaign_live_uq";--> statement-breakpoint
ALTER POLICY "journey_tenant" ON "campaign" RENAME TO "campaign_tenant";--> statement-breakpoint
ALTER POLICY "journey_step_tenant" ON "campaign_step" RENAME TO "campaign_step_tenant";--> statement-breakpoint
-- "event" is partitioned by month: the updates run on the parent and reach every partition.
UPDATE "event" SET "type" = replace("type", 'journey.', 'campaign.') WHERE "type" LIKE 'journey.%';--> statement-breakpoint
UPDATE "event" SET "entity_type" = 'campaign' WHERE "entity_type" = 'journey';--> statement-breakpoint
UPDATE "outbox" SET "topic" = replace("topic", 'journey.', 'campaign.') WHERE "topic" LIKE 'journey.%';--> statement-breakpoint
UPDATE "approval" SET "action_id" = replace("action_id", 'journeys.', 'campaigns.') WHERE "status" = 'pending' AND "action_id" LIKE 'journeys.%';--> statement-breakpoint
UPDATE "workspace_settings" SET "wizard" = jsonb_set("wizard" #- '{prepare,journeyId}', '{prepare,campaignId}', "wizard" #> '{prepare,journeyId}') WHERE "wizard" #> '{prepare,journeyId}' IS NOT NULL;--> statement-breakpoint
-- Stored payloads keep their keys otherwise: rename them too (event history and undelivered outbox rows),
-- so readers of the current key (analytics by campaign, VoyCiv's `campaign.paused` subscriber, rules) see them.
-- A payload that already had `campaignId` (VoyCiv's `voyciv.campaign.launched`, where it is the VoyCiv
-- campaign) gets the core campaign as `coreCampaignId`, the name the renamed code writes there.
UPDATE "event" SET "payload" = ("payload" - 'journeyId') || jsonb_build_object('coreCampaignId', "payload" -> 'journeyId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'journeyId' AND "payload" ? 'campaignId' AND NOT "payload" ? 'coreCampaignId';--> statement-breakpoint
UPDATE "event" SET "payload" = ("payload" - 'journeyId') || jsonb_build_object('campaignId', "payload" -> 'journeyId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'journeyId' AND NOT "payload" ? 'campaignId';--> statement-breakpoint
UPDATE "event" SET "payload" = ("payload" - 'journeyVersion') || jsonb_build_object('campaignVersion', "payload" -> 'journeyVersion') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'journeyVersion' AND NOT "payload" ? 'campaignVersion';--> statement-breakpoint
UPDATE "event" SET "payload" = jsonb_set("payload", '{reason}', '"campaign_version_changed"') WHERE jsonb_typeof("payload") = 'object' AND "payload" ->> 'reason' = 'journey_version_changed';--> statement-breakpoint
UPDATE "outbox" SET "payload" = ("payload" - 'journeyId') || jsonb_build_object('coreCampaignId', "payload" -> 'journeyId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'journeyId' AND "payload" ? 'campaignId' AND NOT "payload" ? 'coreCampaignId';--> statement-breakpoint
UPDATE "outbox" SET "payload" = ("payload" - 'journeyId') || jsonb_build_object('campaignId', "payload" -> 'journeyId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'journeyId' AND NOT "payload" ? 'campaignId';--> statement-breakpoint
UPDATE "outbox" SET "payload" = ("payload" - 'journeyVersion') || jsonb_build_object('campaignVersion', "payload" -> 'journeyVersion') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'journeyVersion' AND NOT "payload" ? 'campaignVersion';--> statement-breakpoint
UPDATE "outbox" SET "payload" = jsonb_set("payload", '{reason}', '"campaign_version_changed"') WHERE jsonb_typeof("payload") = 'object' AND "payload" ->> 'reason' = 'journey_version_changed';
