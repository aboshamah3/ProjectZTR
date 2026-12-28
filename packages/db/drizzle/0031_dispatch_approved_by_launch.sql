-- Campaign runner sends every step kind. A non-email dispatch of a reviewed launch
-- may be approved by that launch: `approved_by_launch_id` names it, set only when the launch is
-- approved/running, its approval was decided by a person and the message equals the stored `ready`
-- row. Null (every existing row): the dispatch needs its own approval, as before. Additive only.
--
-- down / restore (nothing existing is rewritten):
--   ALTER TABLE "dispatch" DROP CONSTRAINT "dispatch_approved_by_launch_id_campaign_launch_id_fk";
--   ALTER TABLE "dispatch" DROP COLUMN "approved_by_launch_id";
ALTER TABLE "dispatch" ADD COLUMN "approved_by_launch_id" uuid;--> statement-breakpoint
ALTER TABLE "dispatch" ADD CONSTRAINT "dispatch_approved_by_launch_id_campaign_launch_id_fk" FOREIGN KEY ("approved_by_launch_id") REFERENCES "public"."campaign_launch"("id") ON DELETE set null ON UPDATE no action;