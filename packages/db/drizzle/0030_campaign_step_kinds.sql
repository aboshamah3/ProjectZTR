-- Campaign step kinds from tools. `campaign_step.kind` is a plain text column
-- (no CHECK), so the four tool kinds (whatsapp_template, telegram_message, linkedin_task, call) need
-- no DDL; the schema's enum lists all six. A tool step keeps its settings in the new `config` column,
-- validated against the tool's config schema when the campaign is saved. Additive only: existing
-- email and wait steps keep `config` null and run as before.
--
-- down / restore (nothing existing is rewritten):
--   ALTER TABLE "campaign_step" DROP COLUMN "config";
ALTER TABLE "campaign_step" ADD COLUMN "config" jsonb;
