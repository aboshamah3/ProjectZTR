-- Rename: Envelope -> Auto-send limit. Written by hand: drizzle-kit would drop
-- and recreate the table. Renames only; every row, id, `used_count` and `template_hash` is kept.
-- Stored strings that name the old noun (event types and entity types, outbox topics, pending
-- approvals, and the `decided_by` of approvals a limit granted, which its daily count reads) are
-- rewritten so rows written before the rename read the same after it.
--
-- Down / restore (run as ztr_owner, in one transaction, then remove journal entry 22):
--   ALTER TABLE "auto_send_limit" RENAME TO "envelope";
--   ALTER TABLE "envelope" RENAME CONSTRAINT "auto_send_limit_pkey" TO "envelope_pkey";
--   ALTER TABLE "envelope" RENAME CONSTRAINT "auto_send_limit_journey_id_journey_id_fk" TO "envelope_journey_id_journey_id_fk";
--   ALTER TABLE "envelope" RENAME CONSTRAINT "auto_send_limit_segment_id_segment_id_fk" TO "envelope_segment_id_segment_id_fk";
--   ALTER TABLE "envelope" RENAME CONSTRAINT "auto_send_limit_channel_account_id_channel_account_id_fk" TO "envelope_channel_account_id_channel_account_id_fk";
--   ALTER POLICY "auto_send_limit_tenant" ON "envelope" RENAME TO "envelope_tenant";
--   UPDATE "event" SET "type" = replace("type", 'auto_send_limit.', 'envelope.') WHERE "type" LIKE 'auto\_send\_limit.%';
--   UPDATE "event" SET "entity_type" = 'envelope' WHERE "entity_type" = 'auto_send_limit';
--   UPDATE "outbox" SET "topic" = replace("topic", 'auto_send_limit.', 'envelope.') WHERE "topic" LIKE 'auto\_send\_limit.%';
--   UPDATE "approval" SET "action_id" = replace("action_id", 'auto_send_limits.', 'envelopes.') WHERE "status" = 'pending' AND "action_id" LIKE 'auto\_send\_limits.%';
--   UPDATE "approval" SET "decided_by" = 'envelope:' || substr("decided_by", 17) WHERE "decided_by" LIKE 'auto\_send\_limit:%';
--   UPDATE "event" SET "payload" = ("payload" - 'autoSendLimitId') || jsonb_build_object('envelopeId', "payload" -> 'autoSendLimitId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'autoSendLimitId' AND NOT "payload" ? 'envelopeId';
--   UPDATE "outbox" SET "payload" = ("payload" - 'autoSendLimitId') || jsonb_build_object('envelopeId', "payload" -> 'autoSendLimitId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'autoSendLimitId' AND NOT "payload" ? 'envelopeId';
--   UPDATE "event" SET "payload" = ("payload" - 'limitHash') || jsonb_build_object('envelopeHash', "payload" -> 'limitHash') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'limitHash' AND NOT "payload" ? 'envelopeHash';
--   UPDATE "outbox" SET "payload" = ("payload" - 'limitHash') || jsonb_build_object('envelopeHash', "payload" -> 'limitHash') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'limitHash' AND NOT "payload" ? 'envelopeHash';
-- (Before the rename no stored string started with 'auto_send_limit', so the inverse updates
-- touch only rows this migration or the renamed code wrote.)

ALTER TABLE "envelope" RENAME TO "auto_send_limit";--> statement-breakpoint
ALTER TABLE "auto_send_limit" RENAME CONSTRAINT "envelope_pkey" TO "auto_send_limit_pkey";--> statement-breakpoint
ALTER TABLE "auto_send_limit" RENAME CONSTRAINT "envelope_journey_id_journey_id_fk" TO "auto_send_limit_journey_id_journey_id_fk";--> statement-breakpoint
ALTER TABLE "auto_send_limit" RENAME CONSTRAINT "envelope_segment_id_segment_id_fk" TO "auto_send_limit_segment_id_segment_id_fk";--> statement-breakpoint
ALTER TABLE "auto_send_limit" RENAME CONSTRAINT "envelope_channel_account_id_channel_account_id_fk" TO "auto_send_limit_channel_account_id_channel_account_id_fk";--> statement-breakpoint
ALTER POLICY "envelope_tenant" ON "auto_send_limit" RENAME TO "auto_send_limit_tenant";--> statement-breakpoint
-- "event" is partitioned by month: the update runs on the parent and reaches every partition.
UPDATE "event" SET "type" = replace("type", 'envelope.', 'auto_send_limit.') WHERE "type" LIKE 'envelope.%';--> statement-breakpoint
UPDATE "event" SET "entity_type" = 'auto_send_limit' WHERE "entity_type" = 'envelope';--> statement-breakpoint
UPDATE "outbox" SET "topic" = replace("topic", 'envelope.', 'auto_send_limit.') WHERE "topic" LIKE 'envelope.%';--> statement-breakpoint
UPDATE "approval" SET "action_id" = replace("action_id", 'envelopes.', 'auto_send_limits.') WHERE "status" = 'pending' AND "action_id" LIKE 'envelopes.%';--> statement-breakpoint
UPDATE "approval" SET "decided_by" = 'auto_send_limit:' || substr("decided_by", 10) WHERE "decided_by" LIKE 'envelope:%';--> statement-breakpoint
-- Stored payloads keep their keys otherwise: rename them too (event history and undelivered outbox rows).
UPDATE "event" SET "payload" = ("payload" - 'envelopeId') || jsonb_build_object('autoSendLimitId', "payload" -> 'envelopeId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'envelopeId' AND NOT "payload" ? 'autoSendLimitId';--> statement-breakpoint
UPDATE "outbox" SET "payload" = ("payload" - 'envelopeId') || jsonb_build_object('autoSendLimitId', "payload" -> 'envelopeId') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'envelopeId' AND NOT "payload" ? 'autoSendLimitId';--> statement-breakpoint
UPDATE "event" SET "payload" = ("payload" - 'envelopeHash') || jsonb_build_object('limitHash', "payload" -> 'envelopeHash') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'envelopeHash' AND NOT "payload" ? 'limitHash';--> statement-breakpoint
UPDATE "outbox" SET "payload" = ("payload" - 'envelopeHash') || jsonb_build_object('limitHash', "payload" -> 'envelopeHash') WHERE jsonb_typeof("payload") = 'object' AND "payload" ? 'envelopeHash' AND NOT "payload" ? 'limitHash';
