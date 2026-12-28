// The steps `system.next` can recommend: a static table of step builders.
// Every call names a listed MCP tool and one of its operations, with flat input
// `{ operation, ...input }`; arguments are ids and numbers from the stored state only, never text
// from a provider, a reply or a person. What the person's answer fills in stands there as a placeholder
// (placeholder.ts). The words for the person come from guide/steps.ts; `why` is for the assistant.
import { stepWords, type StepId } from '../guide/steps.js';
import { RUN_KINDS } from '../runs/runs.js';
import { PLACEHOLDER } from './placeholder.js';
import type { CostEstimate } from '@ztr/sdk';
import type { SalesState } from './selectors.js';

export const GOALS = ['setup', 'find_prospects', 'launch_campaign', 'handle_replies', 'review_deals'] as const;
export type Goal = (typeof GOALS)[number];

export interface Call {
  tool: string;
  arguments: Record<string, unknown>;
}

export interface Step {
  id: string;
  title: string;
  why: string;
  call: Call | null;
  human: { reason: string; where: 'chat' | 'secure_link' | 'provider_signin' | 'web_app' } | null;
  cost: CostEstimate | null;
  /** The step in one or two sentences for a beginner; `why` stays for the assistant. */
  plain?: string;
  /** The question to put to the person, in their words. */
  ask?: string;
  /** Paths inside `call.arguments` (without `operation`) whose `<placeholder>` the person's answer fills. */
  fill?: string[];
  /** The call is made once per answer (five people, five calls). */
  repeat?: boolean;
  /** What the step takes: its price in words, and the account it needs with where to open one. */
  needs?: { price: string; account: string | null; signupUrl: string | null };
  /** What still works when the person says no. */
  withoutIt?: string;
  /** The call that puts the step aside. */
  skip?: Call;
}

/** One line of the plan shown to the person. */
export interface PlanLine {
  text: string;
  state: 'done' | 'now' | 'later';
}

/** The plan is short enough to read at a glance. */
export const PLAN_MAX = 5;

export type NextState = 'needs_input' | 'needs_connection' | 'ready' | 'waiting_approval' | 'running' | 'blocked' | 'idle';

export interface NextOutput {
  goal: Goal;
  state: NextState;
  step: Step | null;
  /** At most `PLAN_MAX` lines: what is done, what is now and what comes later. */
  plan?: PlanLine[];
  alsoWaiting: { id: string; title: string }[];
  since: { type: string; title: string; at: string }[];
}

/** The email sending tool suggested first (as `campaigns.senders`), and where to open an account and sign in. */
export const PREFERRED_EMAIL_TOOL = 'voyciv';
export const VOYCIV_SIGNUP_URL = 'https://voyciv.com';
export const VOYCIV_SIGNIN_URL = 'https://app.voyciv.com';
/** The tool suggested first to find people, and the provider it starts with. */
export const PREFERRED_SOURCE_TOOL = 'b2b-databases';
/** The tool that looks up email addresses, and the provider it starts with. */
export const EMAIL_FINDER_TOOL = 'enrichment';
const FINDER_ACCOUNT = { account: 'Icypeas', signupUrl: 'https://app.icypeas.com/create-account' };
const SOURCE_ACCOUNT = { account: 'LeadOcean', signupUrl: 'https://leadocean.io' };

/** The first campaign goes to at most this many people. */
export const FIRST_CAMPAIGN_MAX = 20;

/** The steps a person may put aside (`system.next.skip`). The others ask for a decision, report a problem or follow work under way. */
export const SKIPPABLE_STEPS: ReadonlySet<StepId> = new Set<StepId>([
  'describe_product',
  'first_message',
  'add_first_people',
  'people_at_companies',
  'send_by_hand',
  'write_yourself',
  'hand_answer',
  'public_address',
  'activate_campaign',
  'first_campaign',
  'pick_senders',
  'find_source',
  'connect_source',
  'resume_source',
  'prospect',
  'save_results',
  'find_emails',
  'install_email_sender',
  'connect_email_sender',
  'install_email',
  'mailbox_password',
  'mailbox_connect',
  'mailbox_signin',
  'mail_records',
  'mailbox_resume',
  'mailbox_check',
  'mailbox_test',
]);

export const FREE = { price: 'Free.', account: null, signupUrl: null };

type Rest = Partial<Pick<Step, 'human' | 'fill' | 'repeat' | 'needs' | 'skip'>> & { slots?: Record<string, string>; again?: boolean };

/** One step: its words by id, the reason for the assistant, the call, and what differs from a free step nobody has to help with. */
export function makeStep(id: StepId, call: Call | null, why: string, { slots, again, ...rest }: Rest = {}): Step {
  return {
    id,
    why,
    call,
    human: null,
    cost: null,
    needs: FREE,
    ...stepWords(id, slots, again),
    ...(SKIPPABLE_STEPS.has(id) ? { skip: { tool: 'setup', arguments: { operation: 'skip', step: id } } } : {}),
    ...rest,
  };
}

const campaign = (operation: string, args: Record<string, unknown> = {}): Call => ({ tool: 'campaign', arguments: { operation, ...args } });
const tools = (operation: string, args: Record<string, unknown> = {}): Call => ({ tool: 'manage_tools', arguments: { operation, ...args } });
const setup = (operation: string, args: Record<string, unknown> = {}): Call => ({ tool: 'setup', arguments: { operation, ...args } });

type Tool = SalesState['tools'][number];
type Launch = SalesState['launches'][number];
type Run = SalesState['failedRuns'][number];

const FAILED_RUN = 'failed_run_';
/** What `system.next.skip` stores for one failed run: the next one that fails is still told. */
export const failedRunSkipId = (runId: string): string => `${FAILED_RUN}${runId.toLowerCase().replace(/[^a-z0-9]/g, '_')}`.slice(0, 64);
/** Whether a person may put `step` aside: one of `SKIPPABLE_STEPS`, or one failed run. */
export const maySkip = (step: string): boolean => (SKIPPABLE_STEPS as ReadonlySet<string>).has(step) || step.startsWith(FAILED_RUN);

/** The read that shows a run: a launch through `campaign`, every other run through `get_run`. */
export function runCall(_state: SalesState, run: Run & { kind?: string }): Call {
  if (run.kind === 'launch' || (run.toolId === null && run.kind === undefined)) return campaign('launch_get', { launchId: run.runId });
  return {
    tool: 'get_run',
    arguments: {
      operation: 'get',
      runId: run.runId,
      ...(run.kind !== undefined && (RUN_KINDS as readonly string[]).includes(run.kind) ? { kind: run.kind } : {}),
      ...(run.toolId !== null ? { toolId: run.toolId } : {}),
    },
  };
}

/** The one-time link where the person enters the vendor's key; saving it connects the tool. */
const keyLink = (vendor: string, label: string): Call =>
  tools('key_link', { credentialName: `vendor.${vendor}`, kind: 'api_key', label, fields: [{ name: 'api_key', label: 'API key', secret: true }] });
const KEY_WHY = (t: Tool) =>
  `Make the call first: it returns the one-time link, valid for 15 minutes. Give the person the link with the question; manage_tools key_link_status with credentialName vendor.${t.vendor ?? t.id} says when the key is saved, and saving it connects the tool. A key the person pastes in the chat works too: manage_tools connect { id: "${t.id}", apiKey }.`;
const KEY_HUMAN = { reason: 'the person enters the key on the page behind the link', where: 'secure_link' } as const;

/** A first name that is one word of letters: no spaces, so no sentence somebody else wrote fits. */
const NAME = /^[\p{L}\p{M}'’-]{1,40}$/u;
const safeName = (name: string | null): string => {
  const first = name?.trim().split(/\s+/)[0] ?? '';
  return NAME.test(first) ? first : 'this person';
};

const peopleCount = (n: number): string => (n === 1 ? '1 person' : `${n} people`);
const firstEmail = [{ kind: 'email', subject: PLACEHOLDER.subject, body: PLACEHOLDER.message }];

/** The used-up spending limit, by the period that ends last. */
const SPENT = {
  day: { name: 'daily', slots: { period: 'today', until: 'tomorrow', from: 'midnight UTC' }, until: 'midnight' },
  month: { name: 'monthly', slots: { period: 'this month', until: 'next month', from: 'the first day of next month' }, until: 'the first day of next month' },
} as const;

/** One person, with what the user has to say about them. */
const createPerson: Call = {
  tool: 'contacts',
  arguments: {
    operation: 'create_person',
    emails: [PLACEHOLDER.email],
    fields: { name: PLACEHOLDER.name, first_name: PLACEHOLDER.firstName, country: PLACEHOLDER.country },
    relationship: PLACEHOLDER.relationship,
  },
};
const namePeople: Rest = {
  fill: ['emails', 'fields.name', 'fields.first_name', 'fields.country', 'relationship'],
  repeat: true,
  human: { reason: 'the person names the people', where: 'chat' },
};

export const STEPS = {
  // ---- problems, approvals, work under way ----
  fixTool: (t: Tool) =>
    makeStep('fix_tool', tools('status', { id: t.id }), `Its connection check failed, so the work that needs it is stopped. Its status names what to fix (often a new key). When the person wants to leave it for now: manage_tools pause { id: "${t.id}" }; next then goes on.`, { slots: { name: t.name ?? t.id } }),
  heldMessages: (n: number) =>
    makeStep('held_messages', null, 'The outcome of a send is unknown. A person checks the mailbox and marks it sent, retries or cancels it on the Dashboard in the web app.', {
      slots: { count: String(n) },
      human: { reason: 'a person checks the mailbox and decides each held message', where: 'web_app' },
    }),
  approval: (approvalId: string) =>
    makeStep('approval', { tool: 'get_approval', arguments: { approvalId } }, 'Nothing happens until a person decides. Read the ticket, show the person its summary and ask.', {
      human: { reason: 'a person approves or rejects the ticket', where: 'chat' },
    }),
  failedRun: (state: SalesState, run: Run) =>
    makeStep('failed_run', runCall(state, run), 'A run failed, or it stopped because the money for it was used up; its status says why and what is left. Tell the person. When they know, or do not want to look, make the skip call: it puts only this run aside, and next goes on.', {
      skip: { tool: 'setup', arguments: { operation: 'skip', step: failedRunSkipId(run.runId) } },
    }),
  activeRun: (state: SalesState, run: SalesState['activeRuns'][number]) => makeStep('run_status', runCall(state, run), 'Wait for it to finish; its status shows the progress.'),
  budgetSpent: (period: 'day' | 'month') => {
    const { name, slots, until } = SPENT[period];
    return makeStep('budget_spent', null, `The ${name} spending limit is used up. Nothing that is paid with money runs until ${until} (UTC) or until a person raises the limit.`, {
      slots,
      human: { reason: `a person raises the limit in the web app (Settings, Sending & approvals) or waits until ${until}`, where: 'web_app' },
    });
  },
  askOwner: (what: string) =>
    makeStep('ask_owner', null, 'Setting this up needs the workspace owner.', {
      slots: { what },
      human: { reason: `the workspace owner does it: ${what.toLowerCase()}`, where: 'chat' },
    }),
  replies: (channel: string) =>
    makeStep('replies', { tool: 'inbox', arguments: { operation: 'threads', channel } }, 'People answered and are waiting. Read the threads, then draft an answer with the person. An email thread that needs no answer, or was answered somewhere else (canReply says why it cannot be done here), is closed with inbox close { conversationId }; until then next brings it again.', { slots: { channel } }),
  handAnswer: (a: { personId: string; campaignId: string | null; firstName: string | null }) =>
    makeStep(
      'hand_answer',
      campaign('hand_sent', { personId: a.personId, ...(a.campaignId ? { campaignId: a.campaignId } : {}), outcome: PLACEHOLDER.outcome }),
      'The person sent this message themselves some days ago, so only they know whether an answer came. outcome is replied or no_reply.',
      { slots: { name: safeName(a.firstName) }, fill: ['outcome'], human: { reason: 'the person says whether an answer came', where: 'chat' } },
    ),
  deals: () => makeStep('deals', { tool: 'deals', arguments: { operation: 'list' } }, 'Move each deal on or close it.'),

  // ---- the way to the first customers ----
  describeProduct: () =>
    makeStep(
      'describe_product',
      setup('offer', { what: PLACEHOLDER.what, whoFor: PLACEHOLDER.whoFor, problem: PLACEHOLDER.problem }),
      'Every message is written from this. If you can see the product (a repository, a website), propose the three answers and let the person correct them. The answer lists its guesses: show them. To ask question by question instead, use setup interview.',
      { fill: ['what', 'whoFor', 'problem'], human: { reason: 'the person says what they sell and to whom', where: 'chat' } },
    ),
  firstMessage: (campaignId?: string) =>
    makeStep(
      'first_message',
      campaignId ? campaign('update_steps', { campaignId, steps: firstEmail }) : campaign('create', { name: 'First messages', purpose: 'marketing', steps: firstEmail }),
      'Write the subject and the text yourself from what the person told you, and show them before you save. {{first_name}} stands for the first name of each reader; {{company}} works too, nothing else does. Write the name of the person who signs out in full.',
      { fill: ['steps.0.subject', 'steps.0.body'], human: { reason: 'the person reads the message and changes what they want', where: 'chat' } },
    ),
  addFirstPeople: () =>
    makeStep(
      'add_first_people',
      createPerson,
      'A plan needs real people to write to. One call per person. relationship is knows_me for somebody they know and write to themselves, business_contact for a contact through work; ask, never guess.',
      namePeople,
    ),
  peopleAtCompanies: () =>
    makeStep(
      'people_at_companies',
      createPerson,
      'Companies are saved, but nobody who works there. contacts companies lists them with their websites: if you can open a website, propose the name and address it shows for contact, and let the person check them; never make one up. One call per person, with organization { name, domain } of the company. relationship is business_contact for a contact through work, knows_me for somebody they know; ask, never guess.',
      namePeople,
    ),
  sendByHand: (personId: string, campaignId: string, again: boolean) =>
    makeStep(
      'send_by_hand',
      campaign('hand_message', { personId, campaignId }),
      'Show the person the text this returns. When they say they sent it, record it with campaign hand_sent (the same personId and campaignId) and call next: it brings the next person. If allowed is false, plain says what is missing. For an email account instead, make the skip call.',
      { again, human: { reason: 'the person sends the message from their own email', where: 'chat' } },
    ),
  /** The same for people no campaign may reach. An id of its own: `send_by_hand` was put aside to choose the mailbox. */
  writeYourself: (personId: string, campaignId: string, again: boolean) =>
    makeStep(
      'write_yourself',
      campaign('hand_message', { personId, campaignId }),
      'A mailbox or a sending tool works, but no launch may include this person: the user knows them, they have no working email address, or they are not marked as a business contact and no agreement to email is recorded (never record one without their word on when and where). Show the person the text this returns. When they say they sent it, record it with campaign hand_sent (the same personId and campaignId) and call next. If allowed is false, plain says why.',
      { again, human: { reason: 'the person sends the message from their own email', where: 'chat' } },
    ),
  publicAddress: () =>
    makeStep('public_address', null, 'The address of this server is local, an IP address or a name made from one, so a campaign from a mailbox would be refused.', {
      human: { reason: 'whoever runs the server gives it a domain name (ZTR_BASE_URL)', where: 'chat' },
      needs: { price: 'A domain name usually costs a few dollars a year.', account: null, signupUrl: null },
    }),
  activateCampaign: (campaignId: string) => makeStep('activate_campaign', campaign('activate', { campaignId }), 'Its steps are a draft; a launch needs a live version.'),
  /** `sender` null: the tool lists its sending accounts, and the person picks one. */
  firstCampaign: (campaignId: string, personIds: string[], sender: { mailboxId: string } | { toolId: string }) =>
    makeStep(
      'first_campaign',
      campaign('launch_create', {
        campaignId,
        target: { personIds },
        senders: [
          'mailboxId' in sender
            ? { channel: 'email', via: 'mailbox', accountIds: [sender.mailboxId] }
            : { channel: 'email', via: 'tool', toolId: sender.toolId, accountIds: [PLACEHOLDER.sendingAccount] },
        ],
      }),
      'Creates the launch as a draft; launch_review and launch_submit follow, and next brings them. Small on purpose: the answers show whether the message works.' +
        ('toolId' in sender ? ' campaign senders { campaignId } lists the sending accounts and their ids.' : ''),
      {
        slots: { people: peopleCount(personIds.length) },
        ...('toolId' in sender ? { fill: ['senders.0.accountIds.0'] } : {}),
        human: { reason: 'the person agrees to prepare it; sending waits for their approval later', where: 'chat' },
      },
    ),
  pickSenders: (campaignId: string) =>
    makeStep('pick_senders', campaign('senders', { campaignId }), 'See which senders can run the campaign, then create a launch with them (campaign launch_create).'),

  // ---- finding people with a tool ----
  findSource: () =>
    makeStep('find_source', tools('install', { id: PREFERRED_SOURCE_TOOL }), 'No tool that finds people is active. Others exist: manage_tools find { capability: "prospecting" } lists them.', {
      needs: { price: 'Adding it is free. A search costs money; you see the price first.', ...SOURCE_ACCOUNT },
    }),
  connectSource: (t: Tool) =>
    makeStep('connect_source', keyLink(t.vendor ?? t.id, `${t.service ?? t.vendor ?? t.id} API key`), KEY_WHY(t), {
      slots: { name: t.service ?? t.vendor ?? t.id },
      human: KEY_HUMAN,
      needs: { price: 'A search costs money; you see the price first.', account: t.service ?? t.vendor ?? t.id, signupUrl: t.signupUrl },
    }),
  resumeSource: (t: Tool) => makeStep('resume_source', tools('resume', { id: t.id }), 'The tool is installed and has its key, but it is not active.'),
  /** `noMoney`: the spending limit is used up, and only these tools still work. */
  prospectSources: (noMoney: string[] = []) =>
    makeStep('prospect', { tool: 'prospect', arguments: { operation: 'sources' } }, `${noMoney.length > 0 ? `The spending limit is used up, so use only a source that costs no money, from: ${noMoney.join(', ')} (with several providers connected there, the one that is free or paid with credits). The credits of a plan do not count against the limit. ` : ''}Pick a source. When its supports has estimate, estimate the search and tell the person the count and the cost; when it has none, pass a small maxCostUsd (such as 1) to start and tell them that amount as the most it can cost. Start it only after their yes: ZTR may run it without asking, and no spending limit stops it unless the person switched one on.`, {
      needs: {
        price: noMoney.length > 0 ? 'Free, or paid with the credits of a plan you already have; you see how many first.' : 'A search costs money; you see the price first.',
        account: null,
        signupUrl: null,
      },
    }),
  unsavedResults: (state: SalesState, r: SalesState['unsavedResults'][number]) => {
    const source = state.sources.find((s) => s.toolId === r.toolId);
    return makeStep(
      'save_results',
      { tool: 'prospect', arguments: { operation: 'results', toolId: r.toolId, ...(source ? { sourceId: source.sourceId } : {}), runId: r.runId } },
      `${r.count} result${r.count === 1 ? ' is' : 's are'} not in Contacts yet. Show them, then save the ones the person picks with prospect save.`,
    );
  },
  /** `installed`: the tool that looks up addresses works; else the call adds it. */
  findEmails: (personIds: string[], installed: boolean) =>
    makeStep(
      'find_emails',
      installed ? { tool: 'prospect', arguments: { operation: 'find_emails_cost', target: { personIds } } } : tools('install', { id: EMAIL_FINDER_TOOL }),
      installed
        ? 'The call is free and changes nothing. Tell the person maxMicros (millionths of a dollar), the most the lookup can cost, and basis; after their yes start it with prospect find_emails { target, maxMicros }, the same target, and call next. When needAddress and needVerification are both 0, there is nothing to look up: make the skip call.'
        : 'People were saved without an email address, so no campaign can reach them. When the tool has its key, next brings the lookup with its price.',
      {
        slots: { people: peopleCount(personIds.length), account: installed ? '' : ` It needs an account with ${FINDER_ACCOUNT.account}, the service behind it.` },
        needs: { price: 'A lookup costs money or credits of your plan; you see the most it can cost first.', ...(installed ? { account: null, signupUrl: null } : FINDER_ACCOUNT) },
      },
    ),

  // ---- sending by email (the own mailbox: email-steps.ts) ----
  installEmailTool: () =>
    makeStep('install_email_sender', tools('install', { id: PREFERRED_EMAIL_TOOL }), 'No working email sender is connected. VoyCiv sends campaigns and is suggested first. It is part of the Cold Email module, which this call installs whole; that module also sends through Instantly, Smartlead or lemlist (manage_tools connect { id: "sequencers", providerId }). The skip call leads to the own mailbox.', {
      needs: { price: 'Adding it here is free. VoyCiv has its own prices, shown on its website.', account: 'VoyCiv', signupUrl: VOYCIV_SIGNUP_URL },
    }),
  connectEmailTool: (t: Tool) =>
    makeStep('connect_email_sender', keyLink(t.vendor ?? t.id, 'VoyCiv API key'), `${KEY_WHY(t)} The person signs in at ${VOYCIV_SIGNIN_URL} to get the key.`, {
      human: KEY_HUMAN,
      needs: { price: 'VoyCiv has its own prices, shown on its website.', account: 'VoyCiv', signupUrl: VOYCIV_SIGNUP_URL },
    }),

  // ---- a campaign under way ----
  reviewLaunch: (l: Launch) => makeStep('review_launch', campaign('launch_review', { launchId: l.id }), 'Every message is rendered and checked before anyone approves it.'),
  fixFlags: (l: Launch) =>
    makeStep(
      'fix_flags',
      campaign('launch_messages', { launchId: l.id }),
      `A flagged message blocks the launch${l.firstFlag ? ` (first: ${l.firstFlag})` : ''}. Fix the data and review again, or take the person out (campaign launch_remove_recipient). When the text itself is wrong, change it with campaign update_steps { campaignId, newVersion: true, steps }, then drop this launch (campaign launch_cancel); next brings the new one.`,
      { slots: { count: String(l.flagged) } },
    ),
  /** `asks`: the approval mode turns the call into an approval. Else it may start the campaign at once, so the question comes before it. */
  submitLaunch: (l: Launch, asks: boolean) =>
    makeStep(
      asks ? 'submit_launch' : 'start_launch',
      campaign('launch_submit', { launchId: l.id, ...(l.contentHash ? { contentHash: l.contentHash } : {}) }),
      asks
        ? 'The review is clean. This call asks for the approval and sends nothing yet: show the person its summary (who gets it, the text, the most it can cost) and get their yes. To drop it instead, use campaign launch_cancel.'
        : 'The review is clean. This call may START sending without another question. Before it, show the person who gets it and the text (campaign launch_messages) and the most it can cost (campaign launch_review says it again, with the contentHash to use), and make it only after their yes. To drop it instead, use campaign launch_cancel.',
    ),
  launchEmpty: (l: Launch) =>
    makeStep(
      'launch_empty',
      campaign('launch_cancel', { launchId: l.id }),
      'The review left nobody with a message to send, so submitting it is refused. campaign launch_get says why each person was left out (excludedReasons). This call drops it; for other people or another text create a new launch.',
    ),
  launchRefused: (l: Launch) =>
    makeStep(
      'launch_refused',
      null,
      `Submitting launch ${l.id} is refused (${l.refusal?.reason ?? 'unknown'}). When the person changed a setting, call next again: it offers the launch once nothing stands in the way. campaign launch_remove_recipient takes somebody out (then launch_review); another text, other waits or a higher limit of the launch itself need a new launch, and launch_cancel drops this one.`,
      { slots: { why: l.refusal?.plain ?? '' }, human: { reason: 'the person says what to change', where: 'chat' } },
    ),
  launchDeclined: (l: Launch) =>
    makeStep(
      'launch_declined',
      campaign('launch_cancel', { launchId: l.id }),
      'The person rejected its approval, so do not ask for the same yes again. This call drops it. To change it instead: campaign launch_remove_recipient takes somebody out, then launch_review and launch_submit; another text needs a new launch.',
      { human: { reason: 'the person says whether to drop it or what to change', where: 'chat' } },
    ),
  launchStatus: (l: Launch) => makeStep('launch_status', campaign('launch_get', { launchId: l.id }), 'Its status shows what was sent and what is left.'),
} as const;

export const NOTIFY_WAITING = { id: 'notify_destination', title: 'Optional: where to send notifications (a webhook or chat)' };
/** The other ways to send, shown beside the suggested one. */
export const VOYCIV_WAITING = { id: 'install_email_sender', title: 'Or send with VoyCiv, a service with its own email accounts' };
export const MAILBOX_WAITING = { id: 'install_email', title: 'Or connect your own mailbox' };
