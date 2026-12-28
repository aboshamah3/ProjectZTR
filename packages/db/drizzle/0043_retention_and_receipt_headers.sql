-- Webhook receipts no longer keep secret-bearing headers (Telegram's
-- X-Telegram-Bot-Api-Secret-Token and any header named like a secret, token, password, key or auth); the ones
-- already stored are removed here. The outbox prune of published rows gets its own partial index, so the relay's
-- delete is an index range scan instead of a table scan every second. Additive only (the scrub cannot be undone).
-- down: DROP INDEX "outbox_published_created_idx"; then remove journal entry 43.
UPDATE "webhook_receipt" SET "headers" = (
	SELECT coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
	FROM jsonb_each("webhook_receipt"."headers") AS e
	WHERE e.key !~* '(secret|token|password|api-key|apikey|auth|cookie)' AND lower(e.key) <> 'x-api-key'
)
WHERE "headers" IS NOT NULL AND jsonb_typeof("headers") = 'object'
	AND EXISTS (SELECT 1 FROM jsonb_object_keys("webhook_receipt"."headers") AS k WHERE k ~* '(secret|token|password|api-key|apikey|auth|cookie)');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outbox_published_created_idx" ON "outbox" USING btree ("created_at") WHERE "outbox"."published_at" is not null;
