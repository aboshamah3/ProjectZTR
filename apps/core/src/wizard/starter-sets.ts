// Starter sets: the tools the wizard recommends for each business profile
// and the first outcome to measure. Tool ids are the registry ids (kebab-case of the
// tool names). CSV import is part of core, so it is not listed here.
import { isUnusedMember, type BusinessProfile } from '@ztr/sdk';

export interface StarterSet {
  toolIds: string[];
  firstOutcome: string;
}

export const STARTER_SETS: Record<BusinessProfile, StarterSet> = {
  'b2b-saas': {
    toolIds: ['b2b-databases', 'enrichment', 'verification', 'personalization', 'email', 'voyciv', 'pages', 'booking'],
    firstOutcome: 'Positive replies → booked demos',
  },
  'b2b-agency-local': {
    toolIds: ['source-google-maps', 'scraping', 'verification', 'personalization', 'email', 'voyciv', 'whatsapp', 'booking'],
    firstOutcome: 'Replies → booked calls',
  },
  'b2b-freelancer': {
    toolIds: ['linkedin-outreach', 'verification', 'personalization', 'email', 'voyciv', 'payments'],
    firstOutcome: 'Replies → signed work',
  },
  'b2b-other': {
    toolIds: ['verification', 'personalization', 'email', 'voyciv'],
    firstOutcome: 'Replies → booked calls',
  },
};

/**
 * The tools of a profile's starter set, in the set's order. One list for the wizard's `recommend`
 * step and the route suggestions' "Enable <tool>" rule (`routes/candidates.ts`), so both agree.
 */
export function starterToolIds(profile: BusinessProfile): string[] {
  return [...STARTER_SETS[profile].toolIds];
}

/** Why each tool is in a starter set (shown next to the recommendation). */
export const TOOL_REASONS: Record<string, string> = {
  'b2b-databases': 'Finds companies and the people to contact in them.',
  enrichment: 'Fills in missing emails, titles and company details before you write.',
  verification: 'Checks every address before sending, so bounces never hurt your mailbox.',
  personalization: 'Writes a grounded first line for each person from what you know about them.',
  email: 'Sends one-to-one email from your own mailbox (SMTP/IMAP, Gmail or Microsoft 365); without it no mailbox can send.',
  'mailbox-providers': 'Buys domains and mailboxes to send from, when you have none for this yet; each purchase needs your yes.',
  'email-deliverability': 'Warms up your mailboxes and automatically sends less from one that bounces or draws complaints.',
  'research-agent': 'Reads the web for what a company does and shows short claims, each with the page it came from.',
  analytics: 'Shows how many people you sourced, contacted, got replies from, booked and won, by campaign and by source, from your own activity log.',
  voyciv: 'Sends your sequences from warmed-up accounts and brings every reply back into the inbox.',
  pages: 'Gives each prospect a short personal page that explains the offer.',
  booking: 'Turns a positive reply into a booked meeting without back-and-forth.',
  'source-google-maps': 'Finds local businesses by category and area.',
  scraping: 'Reads company websites to find contacts and facts to mention.',
  scoring: 'Scores each person on how well they fit your offer and how ready they look to buy, so you contact the best ones first.',
  'offer-audience-builder': 'Asks a few questions about your offer and customer and keeps a versioned brief that every draft is grounded in.',
  whatsapp: 'Lets local businesses answer where they already talk to customers.',
  'linkedin-outreach': 'Reaches decision makers where freelancers usually find work.',
  payments: 'Sends invoices and payment links once the work is agreed.',
  'linkedin-sourcing': 'Finds people from public LinkedIn profiles (no LinkedIn login) and adds them to your people search.',
  'social-sourcing': 'Watch Reddit for posts that show buying intent and keep each as a signal you can review before anyone becomes a contact.',
  'intent-signals': "Watches for buying signals such as a company hiring or adopting a tool, and adds them to a person's intent score.",
  'visitor-identification': 'Shows which companies visit your website and which pages they read, without identifying individual people.',
  telegram: 'Lets you answer people on Telegram through your own bot, but only people who wrote to the bot first, and only after you approve each message.',
  'sales-assets': 'Turns a short brief into a clean PDF one-pager, case study or proposal you can share with a contact.',
  'workflow-rules': 'Runs simple "when this happens, send a webhook" rules: signed webhooks to your other tools; rules cannot run actions or send messages to people.',
  'crm-sync': 'Keeps your contacts in step with the CRM you already use, both ways, without ever undoing an unsubscribe.',
  voice: 'Places AI phone calls that say they are AI first, only to people who agreed, each one approved by you.',
};

/** The profile used when the interview has not produced one yet. */
export const DEFAULT_PROFILE: BusinessProfile = 'b2b-other';

/**
 * What the workspace still lacks from its starter set: every tool of the set that is not
 * `active`, with the tool's state reason (`planned`, `not installed`, `AI key required`, …). VoyCiv is not
 * missing where Cold Email, which it is part of, sends through another service.
 */
export function missingFromStarterSet(
  profile: BusinessProfile,
  modules: { id: string; state: string; reason: string }[],
): { id: string; reason: string }[] {
  const byId = new Map(modules.map((m) => [m.id, m]));
  return STARTER_SETS[profile].toolIds
    .filter((id) => {
      const m = byId.get(id);
      return m === undefined || (m.state !== 'active' && !isUnusedMember(m, modules));
    })
    .map((id) => ({ id, reason: byId.get(id)?.reason || 'not available' }));
}
