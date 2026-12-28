-- Masked display hint for a stored credential (first/last characters only, computed by the broker at store time).
-- Additive only; existing rows keep a null hint. down: ALTER TABLE "credential" DROP COLUMN "hint"; then remove journal entry 33.
ALTER TABLE "credential" ADD COLUMN "hint" jsonb;
