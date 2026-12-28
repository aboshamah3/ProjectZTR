-- Beginner basics: `person.relationship` says how the workspace knows a person added by hand (`business_contact` or
-- `knows_me`), and `workspace_settings.postal_address` holds the sender's address for the line under the unsubscribe
-- link. Both are nullable with no default, so no existing row changes. Additive only.
-- down: ALTER TABLE "person" DROP COLUMN "relationship"; ALTER TABLE "workspace_settings" DROP COLUMN "postal_address"; then remove journal entry 44.
ALTER TABLE "person" ADD COLUMN "relationship" text;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "postal_address" text;
