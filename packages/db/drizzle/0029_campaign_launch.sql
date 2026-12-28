-- Campaign launches. A launch owns the audience (a frozen list snapshot or the
-- picked people), the senders, the limits and the approval of one run of a campaign. Adds
-- `campaign_launch`, `campaign_launch_recipient`, `campaign_launch_message`, and a nullable
-- `launch_id` on `enrollment` and `auto_send_limit`.
--
-- Backfill (ztr_backfill_campaign_launch(), idempotent: it only fills rows whose launch_id is still
-- null and never inserts a launch twice):
--   1. one launch per `auto_send_limit` that names a campaign; status from the limit and the
--      campaign (open + campaign active -> running, open + campaign paused -> paused, open on a
--      draft campaign -> approved, closed or expired or archived -> finished); the limit gets its
--      launch_id. Senders: the limit's mailbox, or VoyCiv when a VoyCiv campaign runs under it.
--   2. when VoyCiv is installed (`tool_voyciv.voyciv_campaign` exists): a VoyCiv campaign whose
--      limit already has a launch sets that launch's status from its own state (running -> running,
--      paused -> paused, stopped -> cancelled, failed -> finished, draft -> approved) and its
--      senders to VoyCiv; one without such a launch gets a launch whose id is the VoyCiv campaign
--      id (VoyCiv's tool migration 0004_launch_link links it back). Delegated enrollments
--      (`voyciv_prospect.enrolment_id`) get that launch.
--   3. remaining enrollments get the newest `running` or `approved` launch of their campaign and
--      version (preferring one with their mailbox). Only those: the dispatcher claims an enrollment
--      of a launch only while the launch is running or approved, so linking an enrollment to a
--      backfilled `finished` (closed limit) or `paused` launch would stop it, and existing
--      enrollments keep running through this migration. Enrollments with no such launch keep
--      launch_id null and run on the pre-launch path, as before.
--
-- down / restore (nothing existing is rewritten except the new launch_id columns):
--   DROP FUNCTION IF EXISTS ztr_backfill_campaign_launch();
--   ALTER TABLE "auto_send_limit" DROP CONSTRAINT "auto_send_limit_launch_id_campaign_launch_id_fk", DROP COLUMN "launch_id";
--   DROP INDEX IF EXISTS "enrollment_ws_launch_idx";
--   ALTER TABLE "enrollment" DROP CONSTRAINT "enrollment_launch_id_campaign_launch_id_fk", DROP COLUMN "launch_id";
--   DROP TABLE "campaign_launch_message", "campaign_launch_recipient", "campaign_launch";
--   then remove journal entry 29. A restore is this migration again (or `SELECT ztr_backfill_campaign_launch();`
--   while the tables exist): every value it writes is derived from auto_send_limit, campaign,
--   enrollment and the VoyCiv tables.
CREATE TABLE "campaign_launch" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"campaign_id" uuid NOT NULL,
	"campaign_version" integer NOT NULL,
	"list_id" uuid,
	"list_snapshot_version" integer,
	"status" text DEFAULT 'draft' NOT NULL,
	"senders" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"max_per_day" integer,
	"max_total" integer,
	"max_cost_micros" bigint,
	"content_hash" text,
	"approval_id" uuid,
	"created_by" text NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "campaign_launch" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "campaign_launch_message" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"launch_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"step_position" integer NOT NULL,
	"channel" text NOT NULL,
	"sender_ref" text,
	"subject" text,
	"body" text,
	"payload" jsonb,
	"content_hash" text,
	"state" text DEFAULT 'ready' NOT NULL,
	"flag" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_launch_message_ws_launch_person_step_uq" UNIQUE("workspace_id","launch_id","person_id","step_position")
);
--> statement-breakpoint
ALTER TABLE "campaign_launch_message" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "campaign_launch_recipient" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"launch_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"state" text DEFAULT 'included' NOT NULL,
	"excluded_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_launch_recipient_ws_launch_person_uq" UNIQUE("workspace_id","launch_id","person_id")
);
--> statement-breakpoint
ALTER TABLE "campaign_launch_recipient" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "enrollment" ADD COLUMN "launch_id" uuid;--> statement-breakpoint
ALTER TABLE "auto_send_limit" ADD COLUMN "launch_id" uuid;--> statement-breakpoint
ALTER TABLE "campaign_launch" ADD CONSTRAINT "campaign_launch_campaign_id_campaign_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaign"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_launch" ADD CONSTRAINT "campaign_launch_list_id_contact_list_id_fk" FOREIGN KEY ("list_id") REFERENCES "public"."contact_list"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_launch_message" ADD CONSTRAINT "campaign_launch_message_launch_id_campaign_launch_id_fk" FOREIGN KEY ("launch_id") REFERENCES "public"."campaign_launch"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_launch_message" ADD CONSTRAINT "campaign_launch_message_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_launch_recipient" ADD CONSTRAINT "campaign_launch_recipient_launch_id_campaign_launch_id_fk" FOREIGN KEY ("launch_id") REFERENCES "public"."campaign_launch"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_launch_recipient" ADD CONSTRAINT "campaign_launch_recipient_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "campaign_launch_ws_campaign_idx" ON "campaign_launch" USING btree ("workspace_id","campaign_id","created_at");--> statement-breakpoint
ALTER TABLE "enrollment" ADD CONSTRAINT "enrollment_launch_id_campaign_launch_id_fk" FOREIGN KEY ("launch_id") REFERENCES "public"."campaign_launch"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auto_send_limit" ADD CONSTRAINT "auto_send_limit_launch_id_campaign_launch_id_fk" FOREIGN KEY ("launch_id") REFERENCES "public"."campaign_launch"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "enrollment_ws_launch_idx" ON "enrollment" USING btree ("workspace_id","launch_id");--> statement-breakpoint
CREATE POLICY "campaign_launch_tenant" ON "campaign_launch" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "campaign_launch_message_tenant" ON "campaign_launch_message" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));--> statement-breakpoint
CREATE POLICY "campaign_launch_recipient_tenant" ON "campaign_launch_recipient" AS PERMISSIVE FOR ALL TO "ztr_app" USING ("workspace_id" = nullif(current_setting('app.workspace_id', true), '')) WITH CHECK ("workspace_id" = nullif(current_setting('app.workspace_id', true), ''));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION ztr_backfill_campaign_launch() RETURNS bigint
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  n bigint;
  total bigint := 0;
  vc_campaign text;
  vc_limit text;
BEGIN
  -- 1. One launch per auto-send limit that names a campaign.
  WITH src AS MATERIALIZED (
    SELECT l.id AS limit_id, gen_random_uuid() AS launch_id, l.workspace_id, l.campaign_id,
           coalesce(l.campaign_version, c.version) AS campaign_version, l.list_id,
           (SELECT max(s.version) FROM contact_list_snapshot s WHERE s.list_id = l.list_id AND s.created_at <= l.created_at) AS snap,
           CASE
             WHEN l.status = 'closed' OR (l.expires_at IS NOT NULL AND l.expires_at <= now()) OR c.status = 'archived' THEN 'finished'
             WHEN c.status = 'paused' THEN 'paused'
             WHEN c.status = 'active' THEN 'running'
             ELSE 'approved'
           END AS status,
           CASE WHEN l.channel_account_id IS NOT NULL
             THEN jsonb_build_array(jsonb_build_object('channel', 'email', 'via', 'mailbox', 'accountIds', jsonb_build_array(l.channel_account_id::text)))
             ELSE '[]'::jsonb END AS senders,
           l.max_per_day, l.max_total, l.max_cost_micros, l.opened_by, l.created_at, l.updated_at
      FROM auto_send_limit l JOIN campaign c ON c.id = l.campaign_id
     WHERE l.launch_id IS NULL
  ), ins AS (
    INSERT INTO campaign_launch (id, workspace_id, campaign_id, campaign_version, list_id, list_snapshot_version, status, senders,
                                 max_per_day, max_total, max_cost_micros, created_by, started_at, finished_at, created_at, updated_at)
    SELECT launch_id, workspace_id, campaign_id, campaign_version, list_id, snap, status, senders,
           max_per_day, max_total, max_cost_micros, opened_by, created_at, CASE WHEN status = 'finished' THEN updated_at END, created_at, now()
      FROM src
    RETURNING id
  )
  UPDATE auto_send_limit a SET launch_id = src.launch_id FROM src WHERE a.id = src.limit_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  total := total + n;

  -- 2. VoyCiv campaigns, when the tool is installed. Its column names depend on the tool migrations
  -- applied (campaign_id after 0003, journey_id before; auto_send_limit_id after 0002, envelope_id before).
  IF to_regclass('tool_voyciv.voyciv_campaign') IS NOT NULL THEN
    SELECT CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'tool_voyciv' AND table_name = 'voyciv_campaign' AND column_name = 'campaign_id')
                THEN 'campaign_id' ELSE 'journey_id' END,
           CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'tool_voyciv' AND table_name = 'voyciv_campaign' AND column_name = 'auto_send_limit_id')
                THEN 'auto_send_limit_id' ELSE 'envelope_id' END
      INTO vc_campaign, vc_limit;

    -- A VoyCiv campaign under a limit that already has a launch: that launch is delegated to VoyCiv.
    EXECUTE format($q$
      UPDATE campaign_launch cl
         SET status = CASE v.state WHEN 'running' THEN 'running' WHEN 'paused' THEN 'paused' WHEN 'stopped' THEN 'cancelled'
                                   WHEN 'failed' THEN 'finished' ELSE 'approved' END,
             senders = jsonb_build_array(jsonb_build_object('channel', 'email', 'via', 'tool', 'toolId', 'voyciv', 'accountIds', to_jsonb(v.sender_ids))),
             max_per_day = coalesce(cl.max_per_day, v.daily_cap),
             updated_at = now()
        FROM tool_voyciv.voyciv_campaign v JOIN auto_send_limit l ON l.id = v.%1$I
       WHERE l.launch_id = cl.id
         AND NOT (cl.senders @> '[{"via": "tool", "toolId": "voyciv"}]'::jsonb)
    $q$, vc_limit);

    -- A VoyCiv campaign without a limit launch: its own launch, id = the VoyCiv campaign id.
    EXECUTE format($q$
      INSERT INTO campaign_launch (id, workspace_id, campaign_id, campaign_version, status, senders, max_per_day, created_by, started_at, created_at, updated_at)
      SELECT v.id, v.workspace_id, v.%1$I, c.version,
             CASE v.state WHEN 'running' THEN 'running' WHEN 'paused' THEN 'paused' WHEN 'stopped' THEN 'cancelled'
                          WHEN 'failed' THEN 'finished' ELSE 'draft' END,
             jsonb_build_array(jsonb_build_object('channel', 'email', 'via', 'tool', 'toolId', 'voyciv', 'accountIds', to_jsonb(v.sender_ids))),
             v.daily_cap, 'system:migration', CASE WHEN v.state <> 'draft' THEN v.created_at END, v.created_at, now()
        FROM tool_voyciv.voyciv_campaign v JOIN campaign c ON c.id = v.%1$I
       WHERE NOT EXISTS (SELECT 1 FROM auto_send_limit l WHERE l.id = v.%2$I AND l.launch_id IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM campaign_launch x WHERE x.id = v.id)
    $q$, vc_campaign, vc_limit);
    GET DIAGNOSTICS n = ROW_COUNT;
    total := total + n;

    -- Delegated enrollments take their VoyCiv campaign's launch.
    IF to_regclass('tool_voyciv.voyciv_prospect') IS NOT NULL THEN
      EXECUTE format($q$
        UPDATE enrollment e
           SET launch_id = coalesce(l.launch_id, x.id)
          FROM tool_voyciv.voyciv_prospect p
          JOIN tool_voyciv.voyciv_campaign v ON v.id = p.campaign_id
          LEFT JOIN auto_send_limit l ON l.id = v.%1$I
          LEFT JOIN campaign_launch x ON x.id = v.id
         WHERE p.enrolment_id = e.id AND e.launch_id IS NULL AND coalesce(l.launch_id, x.id) IS NOT NULL
      $q$, vc_limit);
      GET DIAGNOSTICS n = ROW_COUNT;
      total := total + n;
    END IF;
  END IF;

  -- 3. Other enrollments: the newest launch of their campaign and version, preferring their mailbox.
  UPDATE enrollment e
     SET launch_id = (
       SELECT cl.id FROM campaign_launch cl
        WHERE cl.campaign_id = e.campaign_id AND cl.campaign_version = e.campaign_version AND cl.status IN ('running', 'approved')
        ORDER BY (cl.senders @> jsonb_build_array(jsonb_build_object('accountIds', jsonb_build_array(e.channel_account_id::text)))) DESC,
                 cl.created_at DESC, cl.id
        LIMIT 1)
   WHERE e.launch_id IS NULL
     AND EXISTS (SELECT 1 FROM campaign_launch cl
                  WHERE cl.campaign_id = e.campaign_id AND cl.campaign_version = e.campaign_version AND cl.status IN ('running', 'approved'));
  GET DIAGNOSTICS n = ROW_COUNT;
  total := total + n;
  RETURN total;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION ztr_backfill_campaign_launch() FROM PUBLIC;
--> statement-breakpoint
SELECT ztr_backfill_campaign_launch();
