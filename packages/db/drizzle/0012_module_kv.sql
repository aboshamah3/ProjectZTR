CREATE TABLE "module_kv" (
	"workspace_id" text NOT NULL,
	"module_id" text NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "module_kv_workspace_id_module_id_key_pk" PRIMARY KEY("workspace_id","module_id","key")
);
--> statement-breakpoint
ALTER TABLE "module_kv" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "module_kv_tenant" ON "module_kv" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));