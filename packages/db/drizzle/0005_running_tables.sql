CREATE TABLE "approval" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"requested_by" text NOT NULL,
	"decided_by" text,
	"action_id" text,
	"input" jsonb,
	"binding_hash" text NOT NULL,
	"preview" jsonb,
	"expires_at" timestamp with time zone,
	"decided_at" timestamp with time zone,
	"result" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "approval" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "credential" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"nonce" "bytea" NOT NULL,
	"key_version" integer NOT NULL,
	"meta" jsonb,
	"status" text DEFAULT 'unchecked' NOT NULL,
	"checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credential_ws_name_uq" UNIQUE("workspace_id","name")
);
--> statement-breakpoint
ALTER TABLE "credential" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "dispatch" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"operation_id" text NOT NULL,
	"state" text DEFAULT 'pending_approval' NOT NULL,
	"person_id" uuid,
	"contact_point_id" uuid,
	"channel_account_id" uuid,
	"enrollment_id" uuid,
	"purpose" text NOT NULL,
	"provider" text NOT NULL,
	"content_hash" text,
	"rendered" jsonb,
	"max_cost_micros" bigint,
	"approval_id" uuid,
	"lease_until" timestamp with time zone,
	"lease_owner" text,
	"idempotency_key" text,
	"provider_ref" text,
	"hold_reason" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dispatch_ws_operation_uq" UNIQUE("workspace_id","operation_id")
);
--> statement-breakpoint
ALTER TABLE "dispatch" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "envelope" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"journey_id" uuid,
	"journey_version" integer,
	"template_hash" text,
	"segment_id" uuid,
	"channel_account_id" uuid,
	"max_per_day" integer,
	"max_total" integer,
	"max_cost_micros" bigint,
	"opened_by" text NOT NULL,
	"expires_at" timestamp with time zone,
	"used_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "envelope" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "erasure_job" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"person_id" uuid NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"steps" jsonb,
	"receipt" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "erasure_job" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "event" (
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"type" text NOT NULL,
	"actor" text NOT NULL,
	"entity_type" text,
	"entity_id" text,
	"payload" jsonb,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "event_pkey" PRIMARY KEY("id","occurred_at")
) PARTITION BY RANGE ("occurred_at");
--> statement-breakpoint
ALTER TABLE "event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "idempotency_key" (
	"workspace_id" text NOT NULL,
	"key" text NOT NULL,
	"action_id" text NOT NULL,
	"principal_id" text NOT NULL,
	"input_hash" text NOT NULL,
	"response" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_key_pkey" PRIMARY KEY("workspace_id","action_id","principal_id","key")
);
--> statement-breakpoint
ALTER TABLE "idempotency_key" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "import_job" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"source_record_id" uuid,
	"total" integer DEFAULT 0 NOT NULL,
	"created" integer DEFAULT 0 NOT NULL,
	"updated" integer DEFAULT 0 NOT NULL,
	"skipped" integer DEFAULT 0 NOT NULL,
	"errors" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "import_job" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "module_install" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"module_id" text NOT NULL,
	"version" text NOT NULL,
	"schema_version" integer DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'installed' NOT NULL,
	"provider_id" text,
	"mode" text DEFAULT 'code' NOT NULL,
	"settings" jsonb,
	"reason" text,
	"trust" text DEFAULT 'first_party' NOT NULL,
	"checksum" text,
	"health_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "module_install_ws_module_uq" UNIQUE("workspace_id","module_id")
);
--> statement-breakpoint
ALTER TABLE "module_install" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "module_job" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"module_id" text NOT NULL,
	"provider_id" text,
	"capability" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"external_id" text,
	"state" text DEFAULT 'queued' NOT NULL,
	"cost_micros" bigint,
	"next_offset" text,
	"result_ref" text,
	"error" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "module_job_ws_module_idempotency_uq" UNIQUE("workspace_id","module_id","idempotency_key")
);
--> statement-breakpoint
ALTER TABLE "module_job" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"event_id" uuid NOT NULL,
	"topic" text NOT NULL,
	"payload" jsonb,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "outbox" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "secret_link" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"credential_name" text NOT NULL,
	"kind" text NOT NULL,
	"schema" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "secret_link" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "usage_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"module_id" text,
	"provider" text,
	"units" jsonb,
	"cost_micros" bigint DEFAULT 0 NOT NULL,
	"run_id" text,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "usage_ledger" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "webhook_receipt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"slug" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"headers" jsonb,
	"body" "bytea",
	"status" text DEFAULT 'stored' NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_receipt_ws_slug_dedupe_uq" UNIQUE("workspace_id","slug","dedupe_key")
);
--> statement-breakpoint
ALTER TABLE "webhook_receipt" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "workspace_settings" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"regions" text[] DEFAULT '{}' NOT NULL,
	"motion" text,
	"quiet_hours" jsonb,
	"frequency_cap" jsonb,
	"agent_may_approve_outbound" boolean DEFAULT false NOT NULL,
	"secret_entry" text DEFAULT 'secure_link' NOT NULL,
	"ai_budget" jsonb,
	"wizard" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workspace_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "dispatch" ADD CONSTRAINT "dispatch_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispatch" ADD CONSTRAINT "dispatch_contact_point_id_contact_point_id_fk" FOREIGN KEY ("contact_point_id") REFERENCES "public"."contact_point"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispatch" ADD CONSTRAINT "dispatch_channel_account_id_channel_account_id_fk" FOREIGN KEY ("channel_account_id") REFERENCES "public"."channel_account"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispatch" ADD CONSTRAINT "dispatch_enrollment_id_enrollment_id_fk" FOREIGN KEY ("enrollment_id") REFERENCES "public"."enrollment"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispatch" ADD CONSTRAINT "dispatch_approval_id_approval_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."approval"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "envelope" ADD CONSTRAINT "envelope_journey_id_journey_id_fk" FOREIGN KEY ("journey_id") REFERENCES "public"."journey"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "envelope" ADD CONSTRAINT "envelope_segment_id_segment_id_fk" FOREIGN KEY ("segment_id") REFERENCES "public"."segment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "envelope" ADD CONSTRAINT "envelope_channel_account_id_channel_account_id_fk" FOREIGN KEY ("channel_account_id") REFERENCES "public"."channel_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_job" ADD CONSTRAINT "import_job_source_record_id_source_record_id_fk" FOREIGN KEY ("source_record_id") REFERENCES "public"."source_record"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_workspace_id_organization_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approval_ws_status_idx" ON "approval" USING btree ("workspace_id","status","created_at");--> statement-breakpoint
CREATE INDEX "dispatch_ws_state_idx" ON "dispatch" USING btree ("workspace_id","state");--> statement-breakpoint
CREATE INDEX "event_ws_entity_idx" ON "event" USING btree ("workspace_id","entity_type","entity_id","occurred_at");--> statement-breakpoint
CREATE INDEX "event_ws_type_idx" ON "event" USING btree ("workspace_id","type","occurred_at");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("created_at") WHERE "outbox"."published_at" is null;--> statement-breakpoint
CREATE INDEX "secret_link_ws_token_idx" ON "secret_link" USING btree ("workspace_id","token_hash");--> statement-breakpoint
CREATE INDEX "usage_ledger_ws_occurred_idx" ON "usage_ledger" USING btree ("workspace_id","occurred_at");--> statement-breakpoint
CREATE POLICY "approval_tenant" ON "approval" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "credential_tenant" ON "credential" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "dispatch_tenant" ON "dispatch" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "envelope_tenant" ON "envelope" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "erasure_job_tenant" ON "erasure_job" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "event_tenant" ON "event" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "idempotency_key_tenant" ON "idempotency_key" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "import_job_tenant" ON "import_job" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "module_install_tenant" ON "module_install" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "module_job_tenant" ON "module_job" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "outbox_tenant" ON "outbox" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "secret_link_tenant" ON "secret_link" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "usage_ledger_tenant" ON "usage_ledger" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "webhook_receipt_tenant" ON "webhook_receipt" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "workspace_settings_tenant" ON "workspace_settings" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));