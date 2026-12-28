CREATE TABLE "module_risk_ack" (
	"workspace_id" text NOT NULL,
	"module_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"module_version" text NOT NULL,
	"acknowledged_by" text NOT NULL,
	"acknowledged_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "module_risk_ack_workspace_id_module_id_provider_id_pk" PRIMARY KEY("workspace_id","module_id","provider_id")
);
--> statement-breakpoint
ALTER TABLE "module_risk_ack" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "module_risk_ack_tenant" ON "module_risk_ack" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));