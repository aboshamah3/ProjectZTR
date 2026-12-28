-- Route suggestions a user dismissed: `{ [userId]: { [suggestionId]: dismissedAtIso } }`.
-- Additive only. down: ALTER TABLE "workspace_settings" DROP COLUMN "route_dismissals"; then remove journal entry 32.
ALTER TABLE "workspace_settings" ADD COLUMN "route_dismissals" jsonb;
