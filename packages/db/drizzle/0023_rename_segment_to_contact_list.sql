-- Rename: Segment -> List. Written by hand: drizzle-kit would drop and recreate
-- the tables. Renames only; every list, snapshot version and `person_ids` array is kept, and so
-- is every auto-send limit's list. Stored strings that name the old noun (event types and entity
-- types, outbox topics, pending approvals of `segments.*` and `verification.verify_segment`, the
-- verification module's `verification.segment_checked` events, journey goal events) are rewritten
-- so rows written before the rename read the same after it.
--
-- Down / restore (run as ztr_owner, in one transaction, then remove journal entry 23):
--   ALTER TABLE "contact_list" RENAME TO "segment";
--   ALTER TABLE "contact_list_snapshot" RENAME TO "segment_snapshot";
--   ALTER TABLE "segment_snapshot" RENAME COLUMN "list_id" TO "segment_id";
--   ALTER TABLE "auto_send_limit" RENAME COLUMN "list_id" TO "segment_id";
--   ALTER TABLE "segment" RENAME CONSTRAINT "contact_list_pkey" TO "segment_pkey";
--   ALTER TABLE "segment_snapshot" RENAME CONSTRAINT "contact_list_snapshot_pkey" TO "segment_snapshot_pkey";
--   ALTER TABLE "segment_snapshot" RENAME CONSTRAINT "contact_list_snapshot_list_id_contact_list_id_fk" TO "segment_snapshot_segment_id_segment_id_fk";
--   ALTER TABLE "segment_snapshot" RENAME CONSTRAINT "contact_list_snapshot_ws_list_version_uq" TO "segment_snapshot_ws_segment_version_uq";
--   ALTER TABLE "auto_send_limit" RENAME CONSTRAINT "auto_send_limit_list_id_contact_list_id_fk" TO "auto_send_limit_segment_id_segment_id_fk";
--   ALTER POLICY "contact_list_tenant" ON "segment" RENAME TO "segment_tenant";
--   ALTER POLICY "contact_list_snapshot_tenant" ON "segment_snapshot" RENAME TO "segment_snapshot_tenant";
--   UPDATE "event" SET "type" = replace("type", 'contact_list.', 'segment.') WHERE "type" LIKE 'contact\_list.%';
--   UPDATE "event" SET "type" = 'verification.segment_checked' WHERE "type" = 'verification.list_checked';
--   UPDATE "event" SET "entity_type" = 'segment' WHERE "entity_type" = 'contact_list';
--   UPDATE "outbox" SET "topic" = replace("topic", 'contact_list.', 'segment.') WHERE "topic" LIKE 'contact\_list.%';
--   UPDATE "outbox" SET "topic" = 'verification.segment_checked' WHERE "topic" = 'verification.list_checked';
--   UPDATE "approval" SET "action_id" = replace("action_id", 'lists.', 'segments.') WHERE "status" = 'pending' AND "action_id" LIKE 'lists.%';
--   UPDATE "approval" SET "action_id" = 'verification.verify_segment' WHERE "status" = 'pending' AND "action_id" = 'verification.verify_list';
--   UPDATE "journey" SET "goal_event" = replace("goal_event", 'contact_list.', 'segment.') WHERE "goal_event" LIKE 'contact\_list.%';
--   UPDATE "event" SET "payload" = ("payload" - 'listId') || jsonb_build_object('segmentId', "payload" -> 'listId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'listId' AND NOT "payload" ? 'segmentId';
--   UPDATE "outbox" SET "payload" = ("payload" - 'listId') || jsonb_build_object('segmentId', "payload" -> 'listId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'listId' AND NOT "payload" ? 'segmentId';
-- (Before the rename no stored string started with 'contact_list.' or 'lists.', and the
-- verification strings did not exist, so the inverse updates touch only rows this migration or
-- the renamed code wrote.)

ALTER TABLE "segment" RENAME TO "contact_list";--> statement-breakpoint
ALTER TABLE "segment_snapshot" RENAME TO "contact_list_snapshot";--> statement-breakpoint
ALTER TABLE "contact_list_snapshot" RENAME COLUMN "segment_id" TO "list_id";--> statement-breakpoint
ALTER TABLE "auto_send_limit" RENAME COLUMN "segment_id" TO "list_id";--> statement-breakpoint
ALTER TABLE "contact_list" RENAME CONSTRAINT "segment_pkey" TO "contact_list_pkey";--> statement-breakpoint
ALTER TABLE "contact_list_snapshot" RENAME CONSTRAINT "segment_snapshot_pkey" TO "contact_list_snapshot_pkey";--> statement-breakpoint
ALTER TABLE "contact_list_snapshot" RENAME CONSTRAINT "segment_snapshot_segment_id_segment_id_fk" TO "contact_list_snapshot_list_id_contact_list_id_fk";--> statement-breakpoint
ALTER TABLE "contact_list_snapshot" RENAME CONSTRAINT "segment_snapshot_ws_segment_version_uq" TO "contact_list_snapshot_ws_list_version_uq";--> statement-breakpoint
ALTER TABLE "auto_send_limit" RENAME CONSTRAINT "auto_send_limit_segment_id_segment_id_fk" TO "auto_send_limit_list_id_contact_list_id_fk";--> statement-breakpoint
ALTER POLICY "segment_tenant" ON "contact_list" RENAME TO "contact_list_tenant";--> statement-breakpoint
ALTER POLICY "segment_snapshot_tenant" ON "contact_list_snapshot" RENAME TO "contact_list_snapshot_tenant";--> statement-breakpoint
-- "event" is partitioned by month: the updates run on the parent and reach every partition.
UPDATE "event" SET "type" = replace("type", 'segment.', 'contact_list.') WHERE "type" LIKE 'segment.%';--> statement-breakpoint
UPDATE "event" SET "type" = 'verification.list_checked' WHERE "type" = 'verification.segment_checked';--> statement-breakpoint
UPDATE "event" SET "entity_type" = 'contact_list' WHERE "entity_type" = 'segment';--> statement-breakpoint
UPDATE "outbox" SET "topic" = replace("topic", 'segment.', 'contact_list.') WHERE "topic" LIKE 'segment.%';--> statement-breakpoint
UPDATE "outbox" SET "topic" = 'verification.list_checked' WHERE "topic" = 'verification.segment_checked';--> statement-breakpoint
UPDATE "approval" SET "action_id" = replace("action_id", 'segments.', 'lists.') WHERE "status" = 'pending' AND "action_id" LIKE 'segments.%';--> statement-breakpoint
UPDATE "approval" SET "action_id" = 'verification.verify_list' WHERE "status" = 'pending' AND "action_id" = 'verification.verify_segment';--> statement-breakpoint
UPDATE "journey" SET "goal_event" = replace("goal_event", 'segment.', 'contact_list.') WHERE "goal_event" LIKE 'segment.%';--> statement-breakpoint
-- Stored payloads keep their keys otherwise: rename them too (event history and undelivered outbox rows).
UPDATE "event" SET "payload" = ("payload" - 'segmentId') || jsonb_build_object('listId', "payload" -> 'segmentId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'segmentId' AND NOT "payload" ? 'listId';--> statement-breakpoint
UPDATE "outbox" SET "payload" = ("payload" - 'segmentId') || jsonb_build_object('listId', "payload" -> 'segmentId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'segmentId' AND NOT "payload" ? 'listId';
