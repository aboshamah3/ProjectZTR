-- Rules per sending tool and the spending limit's switch. `sending_rule` holds, per workspace and sending tool, when
-- messages go out (`hours`: `{ "start": 0-23, "end": 1-24 }` or the string "any"; end before start means over
-- midnight), how many one person gets (`messages_per_person`: `{ "max": n, "days": n }`), the tool's time zone and, for
-- `email`, the address under the unsubscribe line. Every value is optional; null is the default.
-- `spending_limit_enabled` is on only where the owner confirmed the limits before. `billing` says whether a cost was
-- money or a plan's credits; every row so far is money. `notification_destination.quiet_hours` are the hours that hold
-- messages back (start = end: never). The old columns on `workspace_settings` stay for one more release. Additive
-- only; the copies at the end are idempotent and take only values somebody stored.
-- down: DROP TABLE "sending_rule"; ALTER TABLE "workspace_settings" DROP COLUMN "spending_limit_enabled"; ALTER TABLE "usage_ledger" DROP COLUMN "billing"; ALTER TABLE "spend_reservation" DROP COLUMN "billing"; ALTER TABLE "notification_destination" DROP COLUMN "quiet_hours"; then remove journal entry 45.
CREATE TABLE "sending_rule" (
	"workspace_id" text NOT NULL,
	"tool_id" text NOT NULL,
	"timezone" text,
	"hours" jsonb,
	"messages_per_person" jsonb,
	"postal_address" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sending_rule_pk" PRIMARY KEY("workspace_id","tool_id")
);
--> statement-breakpoint
ALTER TABLE "sending_rule" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "sending_rule_tenant" ON "sending_rule" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "spending_limit_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "usage_ledger" ADD COLUMN "billing" text DEFAULT 'money' NOT NULL;--> statement-breakpoint
ALTER TABLE "usage_ledger" ADD CONSTRAINT "usage_ledger_billing_check" CHECK ("usage_ledger"."billing" in ('money', 'credits'));--> statement-breakpoint
ALTER TABLE "spend_reservation" ADD COLUMN "billing" text DEFAULT 'money' NOT NULL;--> statement-breakpoint
ALTER TABLE "spend_reservation" ADD CONSTRAINT "spend_reservation_billing_check" CHECK ("spend_reservation"."billing" in ('money', 'credits'));--> statement-breakpoint
ALTER TABLE "notification_destination" ADD COLUMN "quiet_hours" jsonb;--> statement-breakpoint
-- The limits an owner confirmed keep holding.
UPDATE "workspace_settings" SET "spending_limit_enabled" = true
WHERE "limits_confirmed_at" IS NOT NULL AND NOT "spending_limit_enabled";--> statement-breakpoint
-- The workspace's quiet hours, `{ "start", "end" }` or the older `[start, end]`, for each destination it has now.
UPDATE "notification_destination" d SET "quiet_hours" = jsonb_build_object('start', q."qs", 'end', q."qe")
FROM (
	SELECT s."workspace_id", coalesce(s."quiet_hours"->'start', s."quiet_hours"->0) AS "qs", coalesce(s."quiet_hours"->'end', s."quiet_hours"->1) AS "qe"
	FROM "workspace_settings" s
) q
WHERE q."workspace_id" = d."workspace_id" AND d."quiet_hours" IS NULL
	AND q."qs"::text ~ '^([0-9]|1[0-9]|2[0-3])$' AND q."qe"::text ~ '^([0-9]|1[0-9]|2[0-3])$';--> statement-breakpoint
-- One rule for `email` and one for each installed sending tool, where there is a stored value to copy.
--   hours: quiet from a to b means messages go out from b to a (a = 0 is written as 24, a = b as "any").
--   voyciv and sequencers send in one daily range: they were handed the hours outside quiet hours that cross midnight,
--   else 09:00 to 17:00, and keep that.
--   VoyCiv's own window (its settings, HH:MM, a missing end is 09:00 or 17:00) wins for VoyCiv. It is rounded inwards to
--   whole hours, outwards when nothing is left. One that ends before it starts was refused, so it is not copied.
--   messages_per_person: a missing half is the old default (3 messages, 7 days).
INSERT INTO "sending_rule" ("workspace_id", "tool_id", "hours", "messages_per_person", "postal_address")
WITH "stored" AS (
	SELECT s."workspace_id",
		CASE WHEN q."qs"::text ~ '^([0-9]|1[0-9]|2[0-3])$' AND q."qe"::text ~ '^([0-9]|1[0-9]|2[0-3])$' THEN q."qs"::text::int END AS "qs",
		CASE WHEN q."qs"::text ~ '^([0-9]|1[0-9]|2[0-3])$' AND q."qe"::text ~ '^([0-9]|1[0-9]|2[0-3])$' THEN q."qe"::text::int END AS "qe",
		CASE WHEN (s."frequency_cap"->'max')::text ~ '^[0-9]+$' THEN s."frequency_cap"->'max' END AS "max",
		CASE WHEN (s."frequency_cap"->'days')::text ~ '^[1-9][0-9]*$' THEN s."frequency_cap"->'days' END AS "days",
		CASE WHEN s."postal_address" ~ '[^[:space:]]' THEN s."postal_address" END AS "postal_address"
	FROM "workspace_settings" s
	CROSS JOIN LATERAL (
		SELECT coalesce(s."quiet_hours"->'start', s."quiet_hours"->0) AS "qs", coalesce(s."quiet_hours"->'end', s."quiet_hours"->1) AS "qe"
	) q
), "own_text" AS (
	SELECT i."workspace_id",
		CASE WHEN v."from" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN v."from" END AS "from",
		CASE WHEN v."until" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN v."until" END AS "until"
	FROM "tool_install" i
	CROSS JOIN LATERAL (
		SELECT i."settings"->'values'->>'sendingWindowStart' AS "from", i."settings"->'values'->>'sendingWindowEnd' AS "until"
	) v
	WHERE i."tool_id" = 'voyciv'
), "own_minutes" AS (
	SELECT "workspace_id",
		extract(epoch FROM coalesce("from", '09:00')::time)::int / 60 AS "from",
		extract(epoch FROM coalesce("until", '17:00')::time)::int / 60 AS "until"
	FROM "own_text"
	WHERE "from" IS NOT NULL OR "until" IS NOT NULL
), "own" AS (
	SELECT "workspace_id",
		CASE WHEN ("from" + 59) / 60 < "until" / 60
			THEN jsonb_build_object('start', ("from" + 59) / 60, 'end', "until" / 60)
			ELSE jsonb_build_object('start', "from" / 60, 'end', ("until" + 59) / 60)
		END AS "hours"
	FROM "own_minutes"
	WHERE "from" < "until"
), "target" AS (
	SELECT "workspace_id", 'email' AS "tool_id" FROM "workspace_settings"
	UNION
	SELECT "workspace_id", "tool_id" FROM "tool_install"
	WHERE "tool_id" IN ('voyciv', 'sequencers', 'whatsapp', 'telegram', 'voice', 'linkedin-outreach')
), "rule" AS (
	SELECT t."workspace_id", t."tool_id",
		CASE
			WHEN t."tool_id" = 'voyciv' AND o."hours" IS NOT NULL THEN o."hours"
			WHEN s."qs" IS NULL THEN NULL
			WHEN t."tool_id" IN ('voyciv', 'sequencers') AND s."qe" >= s."qs" THEN jsonb_build_object('start', 9, 'end', 17)
			WHEN s."qs" = s."qe" THEN '"any"'::jsonb
			ELSE jsonb_build_object('start', s."qe", 'end', CASE WHEN s."qs" = 0 THEN 24 ELSE s."qs" END)
		END AS "hours",
		CASE WHEN s."max" IS NOT NULL OR s."days" IS NOT NULL
			THEN jsonb_build_object('max', coalesce(s."max", '3'::jsonb), 'days', coalesce(s."days", '7'::jsonb))
		END AS "messages_per_person",
		CASE WHEN t."tool_id" = 'email' THEN s."postal_address" END AS "postal_address"
	FROM "target" t
	LEFT JOIN "stored" s ON s."workspace_id" = t."workspace_id"
	LEFT JOIN "own" o ON o."workspace_id" = t."workspace_id"
)
SELECT "workspace_id", "tool_id", "hours", "messages_per_person", "postal_address"
FROM "rule"
WHERE "hours" IS NOT NULL OR "messages_per_person" IS NOT NULL OR "postal_address" IS NOT NULL
ON CONFLICT ("workspace_id", "tool_id") DO NOTHING;
