// What stops a whole launch, or an enrollment without one (`campaigns.enroll`), from going out because it
// would hurt the person who sends it, and the beginner's sentence for every code a review or
// submit answers with.
//
// The address rule is about mail core sends itself, from a connected mailbox: that mail carries core's own
// unsubscribe link (`email/headers.ts`), which must work. A launch whose email a tool sends (VoyCiv, the
// `sequencers` tool) uses that tool's own unsubscribe link, and WhatsApp, Telegram, calls and tasks carry
// none, so the rule does not apply to them.
//
// The message rule is about those tools: they send a whole campaign by themselves, so one that would send a person more
// messages than the tool's limit allows is refused before it is handed over. What core sends itself waits instead.
import { isIP } from 'node:net';
import { and, eq } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { publicAddress } from '../env.js';
import { GATE_REASONS, type GateReason } from '../gate/reasons.js';
import { SENDING_TOOL_NAMES } from '../gate/sending-rules.js';
import type { HandOverLoad } from '../sequence/message-limit.js';
import { sendersOf, toolLoad, type Launch } from './launch.js';

/** Names that never lead anywhere on the public internet (RFC 6761, RFC 6762, RFC 8375 and common home-network names). */
const PRIVATE_NAME = /(^|\.)(localhost|localdomain|local|internal|intranet|lan|home|corp|private|test|example|invalid|home\.arpa)$/;
/** Free names that only spell out an IP address, such as `203.0.113.5.sslip.io`. */
const IP_NAME = /(^|\.)(sslip\.io|nip\.io|xip\.io)$/;

/**
 * Why `baseUrl` cannot carry unsubscribe links in campaign mail, or null when it can: `private` (nobody
 * outside can open it), `ip` (an IP address) or `ip_name` (sslip.io and the like). Only the name is read:
 * nothing is looked up, so a normal name that leads to a private address passes.
 */
export function addressProblem(baseUrl: string | undefined): 'private' | 'ip' | 'ip_name' | null {
  let host: string;
  try {
    const u = new URL(baseUrl ?? '');
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'private';
    host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  } catch {
    return 'private';
  }
  if (isIP(host)) return 'ip';
  if (!host.includes('.') || PRIVATE_NAME.test(host)) return 'private';
  return IP_NAME.test(host) ? 'ip_name' : null;
}

/** A refusal of a whole launch or enrollment, worded like a gate reason: `reason` is stable, `message` precise, `unblock` the way out, `plain` for a person who has never sent a campaign. */
export interface Refusal {
  reason: string;
  message: string;
  unblock: string;
  plain: string;
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

export const REFUSALS = {
  nobody_to_write_to: {
    reason: 'nobody_to_write_to',
    message: 'nobody in this launch has a message that can go out: everybody was left out or taken out, so there is nothing to approve',
    unblock: 'See why each person was left out (campaigns.launches.get). Cancel this launch, then create one with other people or another text.',
    plain: 'Nobody can get this message from here, so there is nothing to send. Look at why each person is left out, then choose other people or write another text.',
  },
  address_not_public: {
    reason: 'address_not_public',
    message:
      'the public address of this server is localhost, a private name, an IP address or an sslip.io name, so the unsubscribe link in campaign email would be dead or look suspicious',
    unblock: 'Give the server its own domain name, or send the email through a sending tool such as VoyCiv.',
    plain:
      'This app has no web address of its own yet, so the unsubscribe link in your emails would not work or would look suspicious. Give it a domain name first, or send through a sending tool such as VoyCiv.',
  },
  too_many_messages: ({ tool, max, days, most }: HandOverLoad): Refusal => ({
    reason: 'too_many_messages',
    message: `this campaign sends one person ${count(most, 'message')} within ${count(days, 'day')}; the limit of ${SENDING_TOOL_NAMES[tool]} is ${max}`,
    unblock: `Take out an email step or make the waits longer, then launch the changed campaign; or have the messages per person in the rule of ${SENDING_TOOL_NAMES[tool]} raised and review this launch again.`,
    plain: `This campaign would send each person ${count(most, 'message')} within ${count(days, 'day')}, but ${SENDING_TOOL_NAMES[tool]} may send one person at most ${count(max, 'message')} in that time. Take out an email, make the waits longer, or allow more messages per person for ${SENDING_TOOL_NAMES[tool]}.`,
  }),
} as const satisfies Record<string, Refusal | ((load: HandOverLoad) => Refusal)>;

/** True when core's own mailbox sender sends this launch's email, with core's unsubscribe link. */
function usesOurLink(l: Launch, kinds: readonly string[]): boolean {
  return kinds.includes('email') && sendersOf(l).some((s) => s.channel === 'email' && s.via === 'mailbox');
}

async function stepKinds(tx: Tx, campaignId: string, campaignVersion: number): Promise<string[]> {
  const s = schema.campaignStep;
  const steps = await tx
    .select({ kind: s.kind })
    .from(s)
    .where(and(eq(s.campaignId, campaignId), eq(s.campaignVersion, campaignVersion)));
  return steps.map((x) => x.kind);
}

/** The rule for mail core sends itself. */
function ownMailRefusals(): Refusal[] {
  const address = publicAddress();
  return !address.allowLocal && addressProblem(address.baseUrl) !== null ? [REFUSALS.address_not_public] : [];
}

/** Why this launch may not go out at all, whatever its messages say; empty when it may. */
export async function launchRefusals(tx: Tx, l: Launch): Promise<Refusal[]> {
  if (usesOurLink(l, await stepKinds(tx, l.campaignId, l.campaignVersion))) return ownMailRefusals();
  const load = await toolLoad(tx, { ...l, senders: sendersOf(l) });
  return load && load.most > load.max ? [REFUSALS.too_many_messages(load)] : [];
}

/**
 * The same for enrolling in the live version of a campaign without a launch. Core sends those emails
 * itself unless the campaign is handed to a sequencing tool (`delivery`).
 */
export async function enrollRefusals(tx: Tx, campaignId: string): Promise<Refusal[]> {
  const c = schema.campaign;
  const [campaign] = await tx.select({ version: c.version, delivery: c.delivery }).from(c).where(eq(c.id, campaignId)).limit(1);
  return campaign?.delivery === 'native' && (await stepKinds(tx, campaignId, campaign.version)).includes('email') ? ownMailRefusals() : [];
}

/** Refuses with the first of `refusals`, if there is one. */
export function throwRefusal([refusal]: readonly Refusal[]): void {
  if (refusal) throw new ZtrError('conflict', refusal.message, { reason: refusal.reason, unblock: refusal.unblock, plain: refusal.plain });
}

const OLD_COUNTRY_RULE = 'This person was left out under a country rule that ZTR no longer has. To write to them, make a new launch.';

/** The beginner's sentence for a code that only a launch has (the gate's codes bring their own). */
const LAUNCH_PLAIN: Readonly<Record<string, string>> = {
  removed: 'You took this person out of this launch.',
  already_enrolled:
    'This person is still in this campaign, or a sending tool may still be writing to them after a launch it did not confirm. Check that your sending tool is connected and not paused, then try again in a few minutes. Somebody who was put into the campaign without a launch has to be taken out of it first (unenroll); then make the launch again.',
  already_written: 'This person already got this message, or may have got it, so it is not sent to them again. To write to them again, start a new campaign with a different text.',
  message_limit:
    'With this campaign, this person would get more messages from your sending tool than you allow for one person, so they are left out. Try again when the older messages no longer count, or allow more messages per person for that tool.',
  no_email: 'There is no email address for this person, so add one before you write.',
  missing_variable: 'The message has a blank to fill in that is empty for this person, so add the missing detail or take the person out.',
  'missing_variable:sender_name': 'The message has a blank for the name of the sender, and what sends it has no name to fill in, so write your name into the text instead.',
  too_long: 'The message for this person is too long, so make the text shorter.',
  no_sender: 'Nothing is chosen to send this message, so pick a mailbox or a sending tool for this launch.',
  tool_not_installed: 'The tool that sends this message is not added yet, so add it or take this step out of the campaign.',
  tool_not_active: 'The tool that sends this message is not ready, so finish connecting it and review again.',
  template_not_approved: 'WhatsApp has not approved this message template yet, so wait for that or choose another one.',
  // Only launches made before the country rules were taken out still hold these two.
  region_requires_opt_in: OLD_COUNTRY_RULE,
  unknown_jurisdiction: OLD_COUNTRY_RULE,
  over_max_total: 'This launch has more messages than the limit you gave it, so take people out or start a new launch with a higher limit.',
  over_max_cost: 'This launch could cost more than the limit you gave it, so take people out or start a new launch with a higher limit.',
};

/** The beginner's sentence for a gate reason, an exclusion or a review flag (`<code>` or `<code>:<detail>`), when there is one. */
export function plainFor(code: string): string | undefined {
  if (Object.hasOwn(GATE_REASONS, code)) return GATE_REASONS[code as GateReason].plain;
  const key = Object.hasOwn(LAUNCH_PLAIN, code) ? code : code.split(':')[0]!;
  return Object.hasOwn(LAUNCH_PLAIN, key) ? LAUNCH_PLAIN[key] : undefined;
}
