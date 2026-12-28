// `system.next`'s decision: a pure function from the stored sales state to
// the one next step. Without a goal the first matching rule wins: (1) a failed connection or a held
// message, (2) a pending ticket, (3) a failed run, (4) an unfinished launch, (5) replies waiting, or a
// message sent by hand whose answer nobody recorded, then a launch the person said no to, (6) the way to the first
// customers (`firstCustomers`): product, first message, people, how to send, first campaign, people only the
// user can write to, (7) idle.
//
// Each stage of that way returns its step, or null when it is done or was put aside, and then the next
// one speaks. A step put aside never comes back; when nothing else is left, `alsoWaiting` names it.
import { PLAN_WORDS, type StepId } from '../guide/steps.js';
import {
  EMAIL_FINDER_TOOL,
  FIRST_CAMPAIGN_MAX,
  MAILBOX_WAITING,
  NOTIFY_WAITING,
  PREFERRED_EMAIL_TOOL,
  STEPS,
  VOYCIV_WAITING,
  failedRunSkipId,
  type Goal,
  type NextOutput,
  type NextState,
  type PlanLine,
  type Step,
} from './candidates.js';
import {
  installEmailStep,
  mailboxCheckStep,
  mailboxConnectStep,
  mailboxPasswordLinkStep,
  mailboxResumeStep,
  mailboxSendTestStep,
  mailboxSigninStep,
  mailRecordsStep,
} from './email-steps.js';
import type { SalesState } from './selectors.js';

export type Resolved = Omit<NextOutput, 'since'>;
type Waiting = Resolved['alsoWaiting'];
type Stage = Resolved | null;

const out = (goal: Goal, state: NextState, step: Step | null, alsoWaiting: Waiting = []): Resolved => ({ goal, state, step, alsoWaiting });

/** The step, or null when the person put it aside. */
const offer = (s: SalesState, goal: Goal, state: NextState, step: Step | null, alsoWaiting: Waiting = []): Stage =>
  step === null || s.skipped.includes(step.id) ? null : out(goal, state, step, alsoWaiting.filter((w) => !s.skipped.includes(w.id)));

const LIVE_LAUNCH = ['approved', 'running', 'paused'];
const UNFINISHED_LAUNCH = ['draft', 'in_review'];

function healthyEmailSender(s: SalesState): boolean {
  return s.senders.some((x) => x.channel === 'email' && x.healthy);
}

function activeSource(s: SalesState): boolean {
  return s.sources.some((x) => x.active);
}

function ticketOf(s: SalesState, approvalId: string | null): SalesState['tickets'][number] | undefined {
  return approvalId ? s.tickets.find((t) => t.approvalId === approvalId) : undefined;
}

/** The campaign the next message comes from: the newest one with an email, else the newest with any step. */
function messageCampaign(s: SalesState): SalesState['campaigns'][number] | undefined {
  return s.campaigns.find((c) => c.hasEmail) ?? s.campaigns.find((c) => c.version > 0 || c.hasDraftSteps);
}

// ---- the way to the first customers, stage by stage ---------------------------------------------------

function product(s: SalesState): Stage {
  return s.offer.ready || !s.canManage ? null : offer(s, 'setup', 'needs_input', STEPS.describeProduct());
}

/** A first message needs no contacts. An empty campaign gets its message, and is never activated empty. */
function message(s: SalesState, goal: Goal): Stage {
  return messageCampaign(s) ? null : offer(s, goal, 'needs_input', STEPS.firstMessage(s.campaigns[0]?.id));
}

function people(s: SalesState, goal: Goal): Stage {
  if (s.people > 0) return null;
  // Somebody who connected a tool that finds people wants to use it; everybody else starts with people they know.
  if (activeSource(s)) {
    const found = findPeople(s, goal);
    if (found && !['prospect', 'budget_spent'].includes(found.step?.id ?? '')) return found;
    // A search for businesses names nobody: ask who works there (it is free) before searching again, and when the search is put aside, add people by hand.
    const there = s.companies > 0 ? offer(s, goal, 'needs_input', STEPS.peopleAtCompanies()) : null;
    return there ?? found ?? offer(s, goal, 'needs_input', STEPS.addFirstPeople());
  }
  return offer(s, goal, 'needs_input', STEPS.addFirstPeople()) ?? findPeople(s, goal);
}

/** Finds people with a tool: adds and connects one, then searches. */
function findPeople(s: SalesState, goal: Goal): Stage {
  if (!activeSource(s)) {
    if (!s.canManage) return out(goal, 'needs_connection', STEPS.askOwner('Connecting a tool that finds people'));
    const mine = s.tools.filter((t) => s.sources.some((x) => x.toolId === t.id));
    const tool = mine.find((t) => t.needsKey && !t.pausedByPerson) ?? mine[0];
    if (!tool) return offer(s, goal, 'needs_connection', STEPS.findSource());
    return offer(s, goal, 'needs_connection', tool.needsKey ? STEPS.connectSource(tool) : STEPS.resumeSource(tool));
  }
  const run = s.activeRuns.find((r) => r.toolId !== null);
  if (run) return out(goal, 'running', STEPS.activeRun(s, run));
  const unsaved = s.unsavedResults.find((r) => r.count > 0);
  const save = unsaved ? offer(s, goal, 'ready', STEPS.unsavedResults(s, unsaved)) : null;
  if (save) return save;
  // The month first: with both used up, waiting until tomorrow would not help.
  const spent = s.budget === null ? null : s.budget.monthLeftMicros <= 0 ? 'month' : s.budget.dayLeftMicros <= 0 ? 'day' : null;
  // The limit counts money only: a source that is free or paid with credits goes on.
  const noMoney = spent ? [...new Set(s.sources.filter((x) => x.active && x.noMoney).map((x) => x.toolId))] : [];
  if (spent && noMoney.length === 0) return out(goal, 'blocked', STEPS.budgetSpent(spent));
  return s.skipped.includes('prospect') ? null : out(goal, 'ready', STEPS.prospectSources(noMoney));
}

/** People a search found often come without an email address: looks them up before anybody asks how to send. */
function findEmails(s: SalesState, goal: Goal): Stage {
  const ids = s.writeTo.filter((p) => p.lookUp).map((p) => p.personId);
  if (ids.length === 0 || !s.canManage) return null;
  const run = s.activeRuns.find((r) => r.kind === 'enrichment');
  if (run) return out(goal, 'running', STEPS.activeRun(s, run));
  const tool = s.tools.find((t) => t.id === EMAIL_FINDER_TOOL);
  if (tool?.pausedByPerson) return null;
  if (tool?.needsKey) return offer(s, goal, 'needs_connection', STEPS.connectSource(tool));
  return offer(s, goal, tool ? 'ready' : 'needs_connection', STEPS.findEmails(ids, tool !== undefined));
}

/**
 * How the first messages go out, in this order: by hand (free), VoyCiv, the own mailbox. This function is
 * the only place that knows the order. A mailbox that is connected but does not work is repaired first.
 */
function howToSend(s: SalesState, goal: Goal): Stage {
  if (healthyEmailSender(s)) return s.senders.some((x) => x.channel === 'email' && x.via === 'tool' && x.healthy) ? null : tryMailbox(s, goal);

  const repair = repairMailbox(s, goal);
  if (repair) return repair;

  const text = s.campaigns.find((c) => c.hasEmail);
  const next = s.writeTo[0];
  if (text && next) {
    const byHand = offer(s, goal, 'ready', STEPS.sendByHand(next.personId, text.id, s.handSent), s.canManage ? [VOYCIV_WAITING, MAILBOX_WAITING] : []);
    if (byHand) return byHand;
  }
  // Everybody was written to by hand: nothing to connect for.
  if (s.handSent && !next && !s.skipped.includes('send_by_hand')) return null;

  if (!s.canManage) return out(goal, 'needs_connection', STEPS.askOwner('Connecting an email account'));
  return voyciv(s, goal) ?? connectMailbox(s, goal);
}

function voyciv(s: SalesState, goal: Goal): Stage {
  const tool = s.tools.find((t) => t.id === PREFERRED_EMAIL_TOOL);
  if (!tool) return offer(s, goal, 'needs_connection', STEPS.installEmailTool(), [MAILBOX_WAITING]);
  return tool.needsKey && !tool.pausedByPerson ? offer(s, goal, 'needs_connection', STEPS.connectEmailTool(tool), [MAILBOX_WAITING]) : null;
}

function emailTool(s: SalesState, goal: Goal): Stage {
  return s.mailbox.toolInstalled ? null : offer(s, goal, 'needs_connection', installEmailStep());
}

function connectMailbox(s: SalesState, goal: Goal): Stage {
  if (!s.mailbox.toolReady) return emailTool(s, goal);
  if (s.mailbox.boxes.length > 0) return null; // repairMailbox had its say
  for (const provider of s.mailbox.signin) {
    const signin = offer(s, goal, 'needs_connection', mailboxSigninStep(provider, true));
    if (signin) return signin;
  }
  return offer(s, goal, 'needs_connection', s.mailbox.password ? mailboxConnectStep(s.mailbox.password) : mailboxPasswordLinkStep());
}

function repairMailbox(s: SalesState, goal: Goal): Stage {
  const box = s.mailbox.boxes[0];
  if (!box) return null;
  if (box.status === 'needs_reauth') {
    const provider = box.kind === 'microsoft' ? 'microsoft' : 'google';
    return offer(s, goal, 'needs_connection', mailboxSigninStep(provider, s.mailbox.signin.includes(provider)) ?? mailboxCheckStep(box.id));
  }
  if (box.status !== 'paused') return offer(s, goal, 'needs_connection', mailboxCheckStep(box.id));
  const records = box.dns ? mailRecordsStep({ mailboxId: box.id, domain: box.domain, dns: box.dns }) : null;
  return offer(s, goal, 'needs_connection', records ?? mailboxResumeStep(box.id));
}

/** A new mailbox: the tool that lets it send, then one test mail to its owner. */
function tryMailbox(s: SalesState, goal: Goal): Stage {
  const box = s.mailbox.boxes.find((b) => b.healthy);
  if (!s.canManage || !box) return null;
  if (!s.mailbox.toolReady) return emailTool(s, goal);
  return box.tested || s.launchedBefore ? null : offer(s, goal, 'ready', mailboxSendTestStep(box.id));
}

/** With a sender: the people a campaign may not write to are not forgotten, the user can still write to them. */
function writeYourself(s: SalesState, goal: Goal): Stage {
  const text = s.campaigns.find((c) => c.hasEmail);
  const next = s.writeTo.find((p) => !p.campaign);
  return text && next && healthyEmailSender(s) ? offer(s, goal, 'ready', STEPS.writeYourself(next.personId, text.id, s.handSent)) : null;
}

/** The first campaign, to at most `FIRST_CAMPAIGN_MAX` people nobody has written to; later ones are the person's to plan. */
function campaign(s: SalesState, goal: Goal): Stage {
  const c = messageCampaign(s);
  if (!c || !healthyEmailSender(s)) return null;
  const to = s.writeTo.filter((p) => p.campaign);
  if (to.length === 0) return null;
  const tool = s.senders.filter((x) => x.channel === 'email' && x.via === 'tool' && x.healthy);
  const sender = tool.find((x) => x.id === PREFERRED_EMAIL_TOOL) ?? tool[0] ?? s.senders.find((x) => x.channel === 'email' && x.healthy)!;
  // Mail from an own mailbox carries our unsubscribe link, which must work (campaigns/safety.ts refuses it otherwise).
  if (sender.via === 'mailbox' && !s.publicAddress) return offer(s, goal, 'blocked', STEPS.publicAddress());
  if (c.version === 0 || c.hasDraftSteps) return offer(s, goal, 'ready', STEPS.activateCampaign(c.id));
  if (s.launchedBefore) return offer(s, goal, 'ready', STEPS.pickSenders(c.id));
  const ids = to.slice(0, FIRST_CAMPAIGN_MAX).map((p) => p.personId);
  return offer(s, goal, 'ready', STEPS.firstCampaign(c.id, ids, sender.via === 'mailbox' ? { mailboxId: sender.id } : { toolId: sender.id }));
}

const GO: Goal = 'launch_campaign';
const toFirstCampaign = (s: SalesState): Stage => message(s, GO) ?? people(s, GO) ?? findEmails(s, GO) ?? howToSend(s, GO) ?? campaign(s, GO) ?? writeYourself(s, GO);
/** While a launch is sending, no other campaign is suggested. */
const firstCustomers = (s: SalesState): Stage =>
  product(s) ?? message(s, GO) ?? people(s, s.sources.some((x) => x.active) ? 'find_prospects' : GO) ?? findEmails(s, GO) ?? howToSend(s, GO) ?? (liveLaunch(s) ? null : (campaign(s, GO) ?? writeYourself(s, GO)));

/** `flow`'s step, or idle with the first step the person put aside, so that they can still ask for it. */
function orIdle(s: SalesState, goal: Goal, flow: (s: SalesState) => Stage): Resolved {
  const r = flow(s);
  if (r) return r;
  const aside = s.skipped.length > 0 ? flow({ ...s, skipped: [] })?.step : null;
  return out(goal, 'idle', null, aside ? [{ id: aside.id, title: aside.title }] : []);
}

// ---- goals ---------------------------------------------------------------------------------------

function setup(s: SalesState): Resolved {
  if (!s.canManage || s.limits === null) return out('setup', 'idle', null);
  const r = orIdle(s, 'setup', (x) => product(x) ?? (activeSource(x) ? null : findPeople(x, 'setup')) ?? howToSend(x, 'setup'));
  return s.notifyDestinations === 0 ? { ...r, alsoWaiting: [...r.alsoWaiting, NOTIFY_WAITING] } : r;
}

const declined = (l: SalesState['launches'][number]): boolean => l.state === 'in_review' && l.declined;
/** The newest launch in draft or in review that waits for its next step. */
const unfinishedLaunch = (s: SalesState) => s.launches.find((l) => UNFINISHED_LAUNCH.includes(l.state) && !declined(l));

/** The launch to continue: the newest one that is not over; one the person said no to only after the others in review. */
function currentLaunch(s: SalesState): SalesState['launches'][number] | undefined {
  return unfinishedLaunch(s) ?? s.launches.find(declined) ?? liveLaunch(s);
}

function liveLaunch(s: SalesState): SalesState['launches'][number] | undefined {
  return s.launches.find((l) => LIVE_LAUNCH.includes(l.state));
}

function continueLaunch(s: SalesState, l: SalesState['launches'][number]): Resolved {
  const goal: Goal = 'launch_campaign';
  if (l.state === 'draft') return out(goal, 'ready', STEPS.reviewLaunch(l));
  if (l.state === 'in_review') {
    const ticket = ticketOf(s, l.approvalId);
    if (ticket) return out(goal, 'waiting_approval', STEPS.approval(ticket.approvalId));
    if (l.flagged > 0) return out(goal, 'blocked', STEPS.fixFlags(l));
    if (l.contentHash && l.ready === 0) return out(goal, 'blocked', STEPS.launchEmpty(l));
    if (l.declined) return out(goal, 'needs_input', STEPS.launchDeclined(l));
    if (l.contentHash && l.refusal) return out(goal, 'blocked', STEPS.launchRefused(l));
    if (l.contentHash) return out(goal, 'ready', STEPS.submitLaunch(l, s.limits?.approvalMode !== 'within_limits'));
    return out(goal, 'ready', STEPS.reviewLaunch(l));
  }
  return out(goal, 'running', STEPS.launchStatus(l));
}

function launchCampaign(s: SalesState): Resolved {
  const launch = currentLaunch(s);
  return launch ? continueLaunch(s, launch) : orIdle(s, GO, toFirstCampaign);
}

function handleReplies(s: SalesState): Resolved {
  const goal: Goal = 'handle_replies';
  const most = [...s.replies].filter((r) => r.count > 0).sort((a, b) => b.count - a.count || a.channel.localeCompare(b.channel))[0];
  if (most) return out(goal, 'ready', STEPS.replies(most.channel));
  const wrote = s.awaitingAnswer[0];
  return (wrote ? offer(s, goal, 'needs_input', STEPS.handAnswer(wrote)) : null) ?? out(goal, 'idle', null);
}

function reviewDeals(s: SalesState): Resolved {
  return s.openDeals > 0 ? out('review_deals', 'ready', STEPS.deals()) : out('review_deals', 'idle', null);
}

const BY_GOAL: Record<Goal, (s: SalesState) => Resolved> = {
  setup,
  find_prospects: (s) => orIdle(s, 'find_prospects', (x) => findPeople(x, 'find_prospects')),
  launch_campaign: launchCampaign,
  handle_replies: handleReplies,
  review_deals: reviewDeals,
};

// ---- the plan ------------------------------------------------------------------------------------

type Line = 'product' | 'message' | 'people' | 'send' | 'last';
const LINE_OF: Partial<Record<StepId, Line>> = {
  describe_product: 'product',
  first_message: 'message',
  add_first_people: 'people',
  people_at_companies: 'people',
  find_source: 'people',
  connect_source: 'people',
  resume_source: 'people',
  prospect: 'people',
  save_results: 'people',
  find_emails: 'people',
  run_status: 'people',
  send_by_hand: 'send',
  write_yourself: 'send',
  install_email_sender: 'send',
  connect_email_sender: 'send',
  install_email: 'send',
  mailbox_password: 'send',
  mailbox_connect: 'send',
  mailbox_signin: 'send',
  mail_records: 'send',
  mailbox_resume: 'send',
  mailbox_check: 'send',
  mailbox_test: 'send',
  public_address: 'last',
  activate_campaign: 'last',
  first_campaign: 'last',
  pick_senders: 'last',
  review_launch: 'last',
  fix_flags: 'last',
  submit_launch: 'last',
  start_launch: 'last',
  launch_empty: 'last',
  launch_refused: 'last',
  launch_declined: 'last',
  launch_status: 'last',
  hand_answer: 'last',
};

/** The way to the first customers in five lines, with the step of now marked; undefined once all of it is done. */
function planOf(s: SalesState, step: Step | null): PlanLine[] | undefined {
  const connected = healthyEmailSender(s);
  const byHand = s.handSent && !connected;
  const lines: [Line, string, boolean][] = [
    ['product', PLAN_WORDS.product, s.offer.ready],
    ['message', PLAN_WORDS.message, messageCampaign(s) !== undefined],
    ['people', PLAN_WORDS.people, s.people > 0],
    ['send', PLAN_WORDS.send, connected || (byHand && s.writeTo.length === 0)],
    ['last', connected || s.skipped.includes('send_by_hand') ? PLAN_WORDS.campaign : PLAN_WORDS.answers, connected && s.launchedBefore],
  ];
  const now = step ? LINE_OF[step.id as StepId] : undefined;
  if (now === undefined && lines.every(([, , done]) => done)) return undefined;
  return lines.map(([line, text, done]) => ({ text, state: line === now ? 'now' : done ? 'done' : 'later' }));
}

/** The one next step; pure (no I/O, no clock). */
export function resolve(state: SalesState, goal?: Goal): Resolved {
  const r = goal ? BY_GOAL[goal](state) : decide(state);
  const plan = planOf(state, r.step);
  // Only the owner's assistant has the tool that puts a step aside.
  const step = r.step && !state.canManage ? (({ skip: _skip, ...rest }) => rest)(r.step) : r.step;
  return { ...r, step, ...(plan ? { plan } : {}) };
}

function decide(state: SalesState): Resolved {
  // (1) a failed connection (not one a person paused) or a held message
  const failed = state.tools.find((t) => t.failed && !t.pausedByPerson);
  if (failed) return out('setup', 'blocked', STEPS.fixTool(failed));
  if (state.heldMessages > 0) return out('launch_campaign', 'blocked', STEPS.heldMessages(state.heldMessages));

  // (2) a pending ticket; the others wait behind it
  const [ticket, ...others] = state.tickets;
  if (ticket) {
    return out('launch_campaign', 'waiting_approval', STEPS.approval(ticket.approvalId), others.map((t) => ({ id: `approval:${t.approvalId}`, title: t.title })));
  }

  // (3) a failed or stopped run the person has not put aside
  const run = state.failedRuns.find((r) => !state.skipped.includes(failedRunSkipId(r.runId)));
  if (run) {
    const launch = run.kind === 'launch' || (run.toolId === null && run.kind === undefined);
    return out(launch ? 'launch_campaign' : 'find_prospects', 'blocked', STEPS.failedRun(state, run));
  }

  // (4) a launch in draft or in review; one the person said no to waits until after (5)
  const unfinished = unfinishedLaunch(state);
  if (unfinished) return continueLaunch(state, unfinished);

  // (5) replies waiting, and answers to messages sent by hand
  const replies = handleReplies(state);
  if (replies.step) return replies;
  const no = state.launches.find(declined);
  if (no) return continueLaunch(state, no);

  // (6) the way to the first customers, (7) else nothing to do now
  return orIdle(state, 'launch_campaign', firstCustomers);
}
