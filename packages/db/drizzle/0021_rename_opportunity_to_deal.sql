-- Rename: Opportunity -> Deal. Written by hand: drizzle-kit would drop and
-- recreate the table. Renames only; every row, id and reference is kept. Stored strings that
-- name the old noun (event types, outbox topics, pending approvals, journey goal events, event
-- entity types) are rewritten so rows written before the rename read the same after it.
--
-- Down / restore (run as ztr_owner, in one transaction, then remove journal entry 21):
--   ALTER TABLE "deal" RENAME TO "opportunity";
--   ALTER TABLE "opportunity" RENAME CONSTRAINT "deal_pkey" TO "opportunity_pkey";
--   ALTER TABLE "opportunity" RENAME CONSTRAINT "deal_person_id_person_id_fk" TO "opportunity_person_id_person_id_fk";
--   ALTER TABLE "opportunity" RENAME CONSTRAINT "deal_organization_id_organization_record_id_fk" TO "opportunity_organization_id_organization_record_id_fk";
--   ALTER TABLE "opportunity" RENAME CONSTRAINT "deal_stage_id_pipeline_stage_id_fk" TO "opportunity_stage_id_pipeline_stage_id_fk";
--   ALTER INDEX "deal_ws_stage_idx" RENAME TO "opportunity_ws_stage_idx";
--   ALTER INDEX "deal_ws_person_idx" RENAME TO "opportunity_ws_person_idx";
--   ALTER POLICY "deal_tenant" ON "opportunity" RENAME TO "opportunity_tenant";
--   UPDATE "event" SET "type" = replace("type", 'deal.', 'opportunity.') WHERE "type" LIKE 'deal.%';
--   UPDATE "event" SET "entity_type" = 'opportunity' WHERE "entity_type" = 'deal';
--   UPDATE "outbox" SET "topic" = replace("topic", 'deal.', 'opportunity.') WHERE "topic" LIKE 'deal.%';
--   UPDATE "approval" SET "action_id" = replace("action_id", 'deals.', 'opportunities.') WHERE "status" = 'pending' AND "action_id" LIKE 'deals.%';
--   UPDATE "journey" SET "goal_event" = 'opportunity.won' WHERE "goal_event" = 'deal.won';
--   UPDATE "event" SET "payload" = ("payload" - 'dealId') || jsonb_build_object('opportunityId', "payload" -> 'dealId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'dealId' AND NOT "payload" ? 'opportunityId';
--   UPDATE "outbox" SET "payload" = ("payload" - 'dealId') || jsonb_build_object('opportunityId', "payload" -> 'dealId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'dealId' AND NOT "payload" ? 'opportunityId';
--   UPDATE "event" SET "payload" = ("payload" - 'deals') || jsonb_build_object('opportunities', "payload" -> 'deals') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'deals' AND NOT "payload" ? 'opportunities' AND "type" = 'person.merged';
--   UPDATE "outbox" SET "payload" = ("payload" - 'deals') || jsonb_build_object('opportunities', "payload" -> 'deals') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'deals' AND NOT "payload" ? 'opportunities' AND "topic" = 'person.merged';
-- (Before the rename no stored string started with 'deal.' or 'deals.', so the inverse updates
-- touch only rows this migration or the renamed code wrote.)

ALTER TABLE "opportunity" RENAME TO "deal";--> statement-breakpoint
ALTER TABLE "deal" RENAME CONSTRAINT "opportunity_pkey" TO "deal_pkey";--> statement-breakpoint
ALTER TABLE "deal" RENAME CONSTRAINT "opportunity_person_id_person_id_fk" TO "deal_person_id_person_id_fk";--> statement-breakpoint
ALTER TABLE "deal" RENAME CONSTRAINT "opportunity_organization_id_organization_record_id_fk" TO "deal_organization_id_organization_record_id_fk";--> statement-breakpoint
ALTER TABLE "deal" RENAME CONSTRAINT "opportunity_stage_id_pipeline_stage_id_fk" TO "deal_stage_id_pipeline_stage_id_fk";--> statement-breakpoint
ALTER INDEX "opportunity_ws_stage_idx" RENAME TO "deal_ws_stage_idx";--> statement-breakpoint
ALTER INDEX "opportunity_ws_person_idx" RENAME TO "deal_ws_person_idx";--> statement-breakpoint
ALTER POLICY "opportunity_tenant" ON "deal" RENAME TO "deal_tenant";--> statement-breakpoint
-- "event" is partitioned by month: the update runs on the parent and reaches every partition.
UPDATE "event" SET "type" = replace("type", 'opportunity.', 'deal.') WHERE "type" LIKE 'opportunity.%';--> statement-breakpoint
UPDATE "event" SET "entity_type" = 'deal' WHERE "entity_type" = 'opportunity';--> statement-breakpoint
UPDATE "outbox" SET "topic" = replace("topic", 'opportunity.', 'deal.') WHERE "topic" LIKE 'opportunity.%';--> statement-breakpoint
UPDATE "approval" SET "action_id" = replace("action_id", 'opportunities.', 'deals.') WHERE "status" = 'pending' AND "action_id" LIKE 'opportunities.%';--> statement-breakpoint
UPDATE "journey" SET "goal_event" = 'deal.won' WHERE "goal_event" = 'opportunity.won';--> statement-breakpoint
-- Stored payloads keep their keys otherwise: rename them too (event history and undelivered outbox rows),
-- so readers of the current key (merge undo reads `deals`, subscribers and rules read `dealId`) see them.
UPDATE "event" SET "payload" = ("payload" - 'opportunityId') || jsonb_build_object('dealId', "payload" -> 'opportunityId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'opportunityId' AND NOT "payload" ? 'dealId';--> statement-breakpoint
UPDATE "outbox" SET "payload" = ("payload" - 'opportunityId') || jsonb_build_object('dealId', "payload" -> 'opportunityId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'opportunityId' AND NOT "payload" ? 'dealId';--> statement-breakpoint
UPDATE "event" SET "payload" = ("payload" - 'opportunities') || jsonb_build_object('deals', "payload" -> 'opportunities') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'opportunities' AND NOT "payload" ? 'deals' AND "type" = 'person.merged';--> statement-breakpoint
UPDATE "outbox" SET "payload" = ("payload" - 'opportunities') || jsonb_build_object('deals', "payload" -> 'opportunities') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'opportunities' AND NOT "payload" ? 'deals' AND "topic" = 'person.merged';
