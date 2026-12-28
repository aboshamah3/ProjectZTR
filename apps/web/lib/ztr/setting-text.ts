// The words a tool setting is shown with, in one place. A tool's settings schema describes the setting
// for the whole tool ("Twenty address (only when you choose Twenty)"), sometimes without any title
// (`hiringActorId`). The settings dialog already says which provider and tool a field belongs to, so its
// label only names the setting. A setting without an entry here shows its schema title and description;
// a test of the settings page fails for a setting that would show its raw key.

export interface SettingText {
  title: string;
  description?: string;
  /** Names of the choices of an `enum` setting, by value. */
  labels?: Readonly<Record<string, string>>;
}

export const SETTING_TEXT: Readonly<Record<string, Readonly<Record<string, SettingText>>>> = {
  analytics: {
    umamiUrl: { title: 'Umami address', description: 'For example https://stats.example.com' },
  },
  'b2b-databases': {
    maxRecordsPerRun: { title: 'Most records one search may fetch' },
    estimatedCostPerRecordUsd: { title: 'Expected price per record (USD)', description: "Used for budget estimates. Set it to your plan's price." },
    apifyPreset: {
      title: 'Which search to run',
      labels: { 'leads-finder': 'Leads Finder', 'leads-scraper': 'Leads Scraper', 'linkedin-profiles': 'LinkedIn profile search' },
    },
  },
  booking: {
    calComEventSlug: { title: 'Event type', description: 'The last part of its Cal.com link, for example 30min.' },
    calendlyEventSlug: { title: 'Event type', description: 'The last part of its Calendly link.' },
    builtinReplyTo: { title: 'Reply address', description: 'Where people write with the time they pick.' },
    builtinWorkdayStartHour: { title: 'First bookable hour (UTC)' },
    builtinWorkdayEndHour: { title: 'End of the bookable day (UTC)' },
    builtinSlotMinutes: { title: 'Meeting length (minutes)' },
    builtinDays: { title: 'Days ahead to offer' },
  },
  'crm-sync': {
    twentyUrl: { title: 'Twenty address', description: 'For example https://crm.example.com' },
    hubspotProperties: { title: 'Extra contact properties to read', description: 'HubSpot property names, separated by commas.' },
  },
  enrichment: {
    siteExtraction: { title: 'Look on the company website first', description: 'Needs the Scraping engine tool.' },
    cacheDays: { title: 'Reuse a found result for (days)', description: '0 looks it up again every time.' },
    alternatives: { title: 'Also try, in this order', description: 'Used when the first provider finds nothing. Each one needs its own key saved.' },
  },
  'intent-signals': {
    maxCostUsdPerRun: { title: 'Most one run may cost (USD)' },
    hiringActorId: { title: 'Apify Actor for hiring signals', description: 'Its owner and name, for example misceres/indeed-scraper.' },
    technologyActorId: { title: 'Apify Actor for technology signals', description: 'Its owner and name. It must find websites by the technology they use, not look up websites you name.' },
  },
  'linkedin-outreach': {
    unipileDsn: { title: 'API host (DSN)', description: 'Only for an account made before Unipile v2, for example api8.unipile.com:13851. Leave it empty when your account id starts with acc_.' },
    unipileAccountId: { title: 'LinkedIn account id', description: 'The id of your connected LinkedIn account in Unipile.' },
  },
  'linkedin-sourcing': {
    apifyActorId: { title: 'Apify Actor for profile search', description: 'Its owner and name. It must search without signing in to LinkedIn.' },
    brightDataDatasetId: { title: 'Dataset id for LinkedIn people' },
    maxCostUsdPerRun: { title: 'Most one post search may cost (USD)', description: 'Finding the people who commented on or reacted to a post.' },
  },
  'visitor-identification': {
    trackingScriptUrl: { title: 'Tracking script address', description: "From your provider's dashboard. Starts with https://" },
    consentCookie: { title: 'Cookie your consent banner sets' },
    consentValue: { title: 'Cookie value that means the visitor accepted' },
  },
  voice: {
    fromNumber: { title: 'Calling number', description: 'The number calls come from, bought or imported in Retell and bound to your agent, for example +14155550100.' },
    retellAgentId: { title: 'Agent id (optional)', description: 'Use this Retell agent instead of the one bound to the calling number.' },
    vapiAssistantId: { title: 'Assistant id', description: 'The Vapi assistant that makes the calls.' },
    vapiPhoneNumberId: { title: 'Phone number id', description: 'The id of the Vapi phone number calls come from (not the number itself).' },
  },
  whatsapp: {
    phoneNumberId: { title: 'Phone number id', description: "The id of your WhatsApp business number in Meta's WhatsApp Manager (not the number itself)." },
    fromNumber: { title: 'Sending number', description: 'Your WhatsApp-enabled Twilio number, for example +14155550100.' },
  },
  'workflow-rules': {
    activepiecesUrl: { title: 'Activepieces address', description: 'Starts with https://' },
  },
};

/** Setting `key` of tool `toolId` with the words above in place of its schema's own. */
export function withSettingText(toolId: string | undefined, key: string, prop: unknown): unknown {
  const text = toolId ? SETTING_TEXT[toolId]?.[key] : undefined;
  if (typeof prop !== 'object' || prop === null || Array.isArray(prop)) return prop;
  const { ...out } = prop as Record<string, unknown>;
  if (text) {
    out.title = text.title;
    if (text.description !== undefined) out.description = text.description;
    if (text.labels) out['x-labels'] = text.labels;
  }
  // A description that names a choice with its stored value ("Leads Finder (leads-finder)") keeps the name only.
  if (typeof out.description === 'string' && Array.isArray(out.enum)) {
    out.description = out.enum.reduce<string>((d, v) => d.replaceAll(` (${String(v)})`, ''), out.description);
  }
  return out;
}
