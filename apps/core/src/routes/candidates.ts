// Route suggestions: the next routes a workspace can take, from what it has
// (an offer brief, installed and connected tools, a few counts). Pure and deterministic: the same
// state always gives the same suggestions in the same order, with the same ids. A suggestion
// never runs anything: every step is an internal link that opens a place, a form prefilled.
import { createHash } from 'node:crypto';
import { isSafePath, type BusinessProfile, type Remedy } from '@ztr/sdk';
import { starterToolIds } from '../wizard/starter-sets.js';

export interface RouteStep {
  label: string;
  /** An internal path (`isSafePath`), with a prefilled query where the place reads one. */
  href: string;
  /** What has to happen before the step works (enable or connect its tool); null when nothing. */
  needs: Remedy | null;
}

export interface RouteSuggestion {
  /** Stable: a hash of kind + target. */
  id: string;
  title: string;
  /** One sentence, plain words. */
  why: string;
  /** 1-4 steps. */
  steps: RouteStep[];
  warning: string | null;
  source: 'rules' | 'ai';
}

/** The hubs a suggestion can be shown in (`routes.suggest { place }`). */
export const HUB_IDS = ['today', 'prospecting', 'contacts', 'outreach', 'inbox', 'deals', 'settings'] as const;
export type HubId = (typeof HUB_IDS)[number];

/** One tool as the rules see it. */
export interface RouteTool {
  id: string;
  name: string;
  /** `tools.list` state: `available` (not installed), `needs_key`, `active`, `paused`, `installed`. */
  state: string;
  /** What to do before it works (`remedyFor`); `none` when active. */
  remedy: Remedy;
}

export interface RouteCounts {
  contacts: number;
  contactsWithoutEmail: number;
  /** Contacts with a usable email who are in no campaign yet. */
  readyNotInOutreach: number;
  unansweredReplies: number;
  repliedWithoutBooking: number;
  dealsWithoutPaymentLink: number;
}

export interface RouteState {
  profile: BusinessProfile;
  offer: boolean;
  /** A short hash of the offer brief's text, so a changed offer re-ranks; null without one. */
  offerHash?: string | null;
  /** Registry tools: installed ones (any state but `available`) and the published, not installed ones. */
  tools: RouteTool[];
  /** Declared prospecting sources of the installed tools, in install order. */
  sources: { id: string; title: string; toolId: string }[];
  /** A connected mailbox of the user's own that can send. */
  mailbox: { connected: boolean };
  counts: RouteCounts;
  /**
   * The person who most recently replied and has no meeting booked: "Send a booking link" opens
   * their row on Contacts (`/contacts?person=<id>`); the assistant sends the link (`booking.link`).
   */
  bookingPersonId?: string | null;
}

/** A candidate with the hubs it belongs to (internal; `routes.suggest` strips it). */
export interface Candidate extends RouteSuggestion {
  places: HubId[];
}

/** Capabilities, each with its tools in order of preference (VoyCiv first among senders, then the rest of its module). */
export const CAPABILITY_TOOLS = {
  source: ['b2b-databases', 'source-google-maps', 'linkedin-sourcing', 'social-sourcing', 'intent-signals', 'visitor-identification'],
  enrichment: ['enrichment', 'verification'],
  sender: ['voyciv', 'sequencers', 'email', 'whatsapp', 'telegram', 'linkedin-outreach', 'voice'],
  booking: ['booking'],
  payments: ['payments'],
} as const;
export type Capability = keyof typeof CAPABILITY_TOOLS;

/** The module VoyCiv is part of, as people read it. */
const COLD_EMAIL_LABEL = 'Cold Email';

const CAPABILITY_WORDS: Record<Capability, string> = {
  source: 'find new people to contact',
  enrichment: 'find missing emails and check them',
  sender: 'send campaigns',
  booking: 'let people book a meeting',
  payments: 'send payment links',
};

/**
 * Channels other than VoyCiv and the user's own mailbox, each with its warning. `channel` is the
 * channel id of the tool's campaign step type (`outreach.steps[].channel` in its manifest): the new
 * campaign's first step is of that channel, sent by that tool (`?channel=&sender=<tool id>`).
 */
const CHANNEL: Record<string, { channel: string; warning: string }> = {
  whatsapp: { channel: 'whatsapp', warning: 'WhatsApp only lets you start a conversation with an approved template; people who did not opt in may report you.' },
  telegram: { channel: 'telegram', warning: 'Telegram bots can only answer people who wrote to the bot first.' },
  'linkedin-outreach': { channel: 'task', warning: 'LinkedIn may restrict an account that sends many similar messages.' },
  voice: { channel: 'voice', warning: 'Calls say they are AI first and go only to people who agreed to be called.' },
};

/** Stable id: hash of kind + target. */
export function routeId(kind: string, target: string): string {
  return createHash('sha256').update(`${kind}\u0000${target}`).digest('hex').slice(0, 16);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const q = (path: string, params: Record<string, string>) => `${path}?${new URLSearchParams(params).toString()}`;

/** The tools of a profile's starter set, in the set's order (the wizard's `recommend` list). */
export function recommendedTools(profile: BusinessProfile): string[] {
  return starterToolIds(profile);
}

/**
 * Every route the state allows, in rule order: replies waiting, booking links, sources (no
 * contacts yet), find and verify, campaigns (VoyCiv, the mailbox, other channels), payment links,
 * then "Enable <tool>" for each capability with nothing installed.
 */
export function candidateRoutes(state: RouteState): Candidate[] {
  const byId = new Map(state.tools.map((t) => [t.id, t]));
  const installed = (id: string) => {
    const t = byId.get(id);
    return t !== undefined && t.state !== 'available';
  };
  /** What a step of `id` needs: `connect`/`resume`/... while it is installed but not active. */
  const needsOf = (id: string): Remedy | null => {
    const t = byId.get(id);
    if (!t || t.state === 'active') return null;
    return t.remedy.kind === 'none' ? null : t.remedy;
  };
  const nameOf = (id: string) => byId.get(id)?.name ?? id;
  const out: Candidate[] = [];
  const c = state.counts;

  // Replies waiting for an answer.
  if (c.unansweredReplies > 0) {
    out.push({
      id: routeId('open_inbox', 'replies'),
      title: `Answer ${plural(c.unansweredReplies, 'reply', 'replies')}`,
      why: 'People wrote back and are waiting for an answer. Their replies are in Needs your review on the Dashboard.',
      steps: [{ label: 'Open the Dashboard', href: '/dashboard', needs: null }],
      warning: null,
      source: 'rules',
      places: ['today', 'inbox', 'outreach'],
    });
  }

  // Replied, no meeting yet, and booking is installed.
  if (c.repliedWithoutBooking > 0 && installed('booking')) {
    out.push({
      id: routeId('booking_link', 'replied'),
      title: `Send a booking link to ${plural(c.repliedWithoutBooking, 'person', 'people')} who replied`,
      why: 'They answered but have not booked a meeting yet. Your connected assistant sends the booking link.',
      steps: [
        {
          label: state.bookingPersonId ? 'Open the contact' : 'Open Contacts',
          href: state.bookingPersonId ? q('/contacts', { person: state.bookingPersonId }) : q('/contacts', { stage: 'replied' }),
          needs: needsOf('booking'),
        },
      ],
      warning: null,
      source: 'rules',
      places: ['today', 'inbox', 'deals'],
    });
  }

  // No contacts yet: one route per installed source, plus a file import.
  if (c.contacts === 0) {
    for (const s of state.sources) {
      if (!installed(s.toolId)) continue;
      out.push({
        id: routeId('source', `${s.toolId}:${s.id}`),
        title: `Find people with ${s.title}`,
        why: `${nameOf(s.toolId)} finds people who fit your offer and saves them to Contacts. Your connected assistant runs the search.`,
        steps: [{ label: `Open ${nameOf(s.toolId)}`, href: `/settings/tools/${encodeURIComponent(s.toolId)}`, needs: needsOf(s.toolId) }],
        warning: null,
        source: 'rules',
        places: ['today', 'prospecting', 'contacts'],
      });
    }
    out.push({
      id: routeId('import', 'file'),
      title: 'Import a file',
      why: 'Bring in the people you already have from a CSV file.',
      steps: [{ label: 'Import a file', href: '/contacts', needs: null }],
      warning: null,
      source: 'rules',
      places: ['today', 'prospecting', 'contacts'],
    });
  }

  // Contacts without an email, and enrichment is installed.
  if (c.contactsWithoutEmail > 0 && installed('enrichment')) {
    // The people filter chips read `emailStatus` (none = no email, unknown = not checked yet).
    const steps: RouteStep[] = [{ label: 'Find emails', href: q('/contacts', { emailStatus: 'none' }), needs: needsOf('enrichment') }];
    if (installed('verification')) steps.push({ label: 'Verify them', href: q('/contacts', { emailStatus: 'unknown' }), needs: needsOf('verification') });
    out.push({
      id: routeId('find_verify', 'contacts'),
      title: `Find and verify emails for ${plural(c.contactsWithoutEmail, 'contact')}`,
      why: 'Without an email these people cannot be reached by a campaign.',
      steps,
      warning: null,
      source: 'rules',
      places: ['today', 'contacts'],
    });
  }

  // Ready contacts and a sender: VoyCiv first when installed, then the mailbox, then the rest.
  if (c.readyNotInOutreach > 0) {
    const who = plural(c.readyNotInOutreach, 'ready contact');
    const why = `${who} with an email ${c.readyNotInOutreach === 1 ? 'is' : 'are'} in no campaign yet.`;
    // Cold Email sends through another service, and VoyCiv, its other part, waits for a key nobody needs.
    const coldEmail = byId.get('sequencers')?.state === 'active' && byId.get('voyciv')?.state !== 'active';
    if (coldEmail) {
      out.push({
        id: routeId('campaign', 'sequencers'),
        title: `Start a campaign with ${COLD_EMAIL_LABEL}`,
        why: `${why} Your connected assistant sets up the campaign.`,
        steps: [{ label: 'See ready contacts', href: q('/contacts', { stage: 'ready' }), needs: null }],
        warning: null,
        source: 'rules',
        places: ['today', 'outreach', 'contacts'],
      });
    } else if (installed('voyciv')) {
      out.push({
        id: routeId('campaign', 'voyciv'),
        title: 'Start a campaign with VoyCiv',
        why: `${why} VoyCiv sends from warmed-up accounts and brings replies back. Your connected assistant sets up the campaign.`,
        steps: [{ label: 'See ready contacts', href: q('/contacts', { stage: 'ready' }), needs: needsOf('voyciv') }],
        warning: null,
        source: 'rules',
        places: ['today', 'outreach', 'contacts'],
      });
    }
    if (state.mailbox.connected) {
      out.push({
        id: routeId('campaign', 'mailbox'),
        title: 'Start a campaign from your mailbox',
        why: `${why} Your connected assistant sets up the campaign.`,
        steps: [{ label: 'See ready contacts', href: q('/contacts', { stage: 'ready' }), needs: null }],
        warning: 'Sending many cold emails from your own mailbox can hurt its reputation; keep the daily limit low.',
        source: 'rules',
        places: ['today', 'outreach', 'contacts'],
      });
      if (!coldEmail && !installed('voyciv') && starterToolIds(state.profile).includes('voyciv')) {
        out.push(enableRoute('voyciv', nameOf('voyciv'), 'sender-alt', 'Send from warmed-up accounts instead of your own mailbox, with every reply brought back.'));
      }
    }
    for (const id of Object.keys(CHANNEL)) {
      if (!installed(id)) continue;
      out.push({
        id: routeId('campaign', id),
        title: `Start a campaign on ${nameOf(id)}`,
        why: `${why} Your connected assistant sets up the campaign.`,
        steps: [{ label: 'See ready contacts', href: q('/contacts', { stage: 'ready' }), needs: needsOf(id) }],
        warning: CHANNEL[id]!.warning,
        source: 'rules',
        places: ['today', 'outreach'],
      });
    }
  }

  // Open deals without a payment link, and payments is installed.
  if (c.dealsWithoutPaymentLink > 0 && installed('payments')) {
    out.push({
      id: routeId('payment_link', 'deals'),
      title: `Send a payment link for ${plural(c.dealsWithoutPaymentLink, 'open deal')}`,
      why: 'Agreed work gets paid sooner with a link to pay.',
      steps: [{ label: 'Open Deals', href: '/deals', needs: needsOf('payments') }],
      warning: null,
      source: 'rules',
      places: ['today', 'deals'],
    });
  }

  // A capability with no installed tool: enable the profile's recommended one.
  const starter = starterToolIds(state.profile);
  for (const cap of Object.keys(CAPABILITY_TOOLS) as Capability[]) {
    const tools: readonly string[] = CAPABILITY_TOOLS[cap];
    if (tools.some(installed)) continue;
    if (cap === 'sender' && state.mailbox.connected) continue;
    const pick = tools.find((id) => starter.includes(id) && byId.get(id)?.state === 'available');
    if (!pick) continue;
    if (out.some((o) => o.steps.some((s) => s.needs?.kind === 'enable' && s.needs.toolId === pick))) continue;
    out.push(enableRoute(pick, nameOf(pick), cap, `Nothing installed can ${CAPABILITY_WORDS[cap]} yet.`));
  }

  return out.filter((s) => s.steps.every((st) => isSafePath(st.href)));
}

function enableRoute(toolId: string, name: string, target: string, why: string): Candidate {
  return {
    id: routeId('enable', `${toolId}:${target}`),
    title: `Enable ${name}`,
    why,
    steps: [{ label: `Enable ${name}`, href: `/settings/tools/${encodeURIComponent(toolId)}`, needs: { kind: 'enable', toolId } }],
    warning: null,
    source: 'rules',
    places: ['today', 'prospecting', 'contacts', 'outreach', 'deals', 'settings'],
  };
}

/** A candidate as the action returns it. */
export function toSuggestion(c: Candidate): RouteSuggestion {
  const { places: _places, ...rest } = c;
  return rest;
}
