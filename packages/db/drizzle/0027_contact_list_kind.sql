-- A list is `live` (membership follows its filter) or `fixed` (membership is its latest snapshot,
-- changed by hand with lists.add_people / lists.remove_people). Additive only.
-- down: ALTER TABLE "contact_list" DROP COLUMN "kind"; then remove journal entry 27.
ALTER TABLE "contact_list" ADD COLUMN "kind" text DEFAULT 'live' NOT NULL;
