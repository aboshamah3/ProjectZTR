-- An assistant connected over MCP may now save API keys itself (owner decision): the default of
-- "secret_entry" becomes 'direct'. No screen ever set this column, so every stored 'secure_link' is the old
-- default, not a person's choice, and is moved too. A person can switch back in Settings, Safety and approvals.
-- down: ALTER TABLE "workspace_settings" ALTER COLUMN "secret_entry" SET DEFAULT 'secure_link'; then remove journal entry 34.
ALTER TABLE "workspace_settings" ALTER COLUMN "secret_entry" SET DEFAULT 'direct';--> statement-breakpoint
UPDATE "workspace_settings" SET "secret_entry" = 'direct' WHERE "secret_entry" = 'secure_link';
