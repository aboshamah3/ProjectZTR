-- Notifications: where the owner is told about events (a Telegram chat with the owner's own
-- bot, an email address, a webhook) and one delivery row per destination and event, sent by the `notify-deliver`
-- worker with retries. `secret_ref` names an encrypted credential (never a value). `verify` holds a pending pairing or
-- email code as a hash with its expiry and tries. An email delivery's `channel_account_id` and `reserved_at` record the
-- mailbox it was reserved on, so it counts toward that mailbox's daily cap. Additive only.
-- down: DROP TABLE "notification_delivery"; DROP TABLE "notification_destination"; then remove journal entry 42.
CREATE TABLE "notification_destination" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"channel" text NOT NULL,
	"address" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secret_ref" text,
	"categories" text[] NOT NULL,
	"verify" jsonb,
	"verified_at" timestamp with time zone,
	"paused_at" timestamp with time zone,
	"failures" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_destination_channel_check" CHECK ("notification_destination"."channel" in ('telegram', 'email', 'webhook'))
);
--> statement-breakpoint
ALTER TABLE "notification_destination" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "notification_destination_tenant" ON "notification_destination" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE TABLE "notification_delivery" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"destination_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"kind" text DEFAULT 'event' NOT NULL,
	"category" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"held" boolean DEFAULT false NOT NULL,
	"sending_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"last_error" text,
	"channel_account_id" uuid,
	"reserved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_delivery_dest_event_uq" UNIQUE("workspace_id","destination_id","event_id"),
	CONSTRAINT "notification_delivery_state_check" CHECK ("notification_delivery"."state" in ('queued', 'sent', 'failed', 'uncertain')),
	CONSTRAINT "notification_delivery_kind_check" CHECK ("notification_delivery"."kind" in ('event', 'verify', 'test'))
);
--> statement-breakpoint
ALTER TABLE "notification_delivery" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "notification_delivery" ADD CONSTRAINT "notification_delivery_destination_fk" FOREIGN KEY ("destination_id") REFERENCES "public"."notification_destination"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_delivery" ADD CONSTRAINT "notification_delivery_channel_account_id_channel_account_id_fk" FOREIGN KEY ("channel_account_id") REFERENCES "public"."channel_account"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_delivery_dest_state_idx" ON "notification_delivery" USING btree ("workspace_id","destination_id","state");--> statement-breakpoint
CREATE POLICY "notification_delivery_tenant" ON "notification_delivery" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));
