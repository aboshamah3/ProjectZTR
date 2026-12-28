// The messages per person of a tool that gets a whole campaign and sends it by itself (`sending_rule`). Core cannot hold
// one of those messages back later, as the gate does with its own. So whoever would get more than the rule allows is
// left out before the hand-over, counting what the tool already sent them and what it still has in hand for them.
import { sql } from 'drizzle-orm';
import type { SequenceLaunchStep } from '@ztr/sdk';
import type { Tx } from '@ztr/db';
import { countPersonSends } from '../gate/caps.js';
import { isSendingTool, loadSendingRule, type SendingTool } from '../gate/sending-rules.js';
import { personAliases } from '../permission/ledger.js';
import { waitForLock } from '../registry/lock-wait.js';

/** Why somebody is left out: the tool would send them more messages than its rule allows. */
export const MESSAGE_LIMIT = 'message_limit';

const DAY_MS = 86_400_000;

/** What a campaign sends one person through `tool`, beside the limit of the tool: at most `max` messages in `days` days. */
export interface HandOverLoad {
  tool: SendingTool;
  max: number;
  days: number;
  /** Messages in the first `days` days of the campaign. */
  first: number;
  /** The most messages in any `days` days of it. */
  most: number;
}

/**
 * The load of a campaign with these emails; null when nothing limits it: no limit set, no email, or a tool without a
 * rule. Two emails with a wait of `days` days or more between them never count together.
 */
export async function handOverLoad(tx: Tx, toolId: string, steps: readonly Pick<SequenceLaunchStep, 'waitDays'>[]): Promise<HandOverLoad | null> {
  if (!isSendingTool(toolId) || steps.length === 0) return null;
  const limit = (await loadSendingRule(tx, toolId)).messagesPerPerson;
  if (!limit) return null;
  let day = 0;
  const sentOn = steps.map((s) => (day += s.waitDays));
  const from = (start: number) => sentOn.filter((d) => d >= start && d - start < limit.days).length;
  return { tool: toolId, ...limit, first: from(sentOn[0]!), most: Math.max(...sentOn.map(from)) };
}

/**
 * Whether `personId`, with everybody merged into them, would pass the limit with this campaign. What the tool already
 * sent can only meet the campaign's first days. When it sends what it has in hand is not known, so that counts beside
 * any of them.
 */
export async function passesLimit(tx: Tx, load: HandOverLoad, personId: string, now: Date): Promise<boolean> {
  const ids = await personAliases(tx, personId);
  const since = new Date(now.getTime() - load.days * DAY_MS);
  const all = await countPersonSends(tx, ids, since, load.tool, { planned: true });
  if (all + load.first > load.max) return true;
  if (load.first === load.most) return false;
  const sent = await countPersonSends(tx, ids, since, load.tool);
  return all - sent + load.most > load.max;
}

/** Those of `personIds` a launch must leave out. Nobody when it does not fit by itself: then it is refused as a whole (`launchRefusals`). */
export async function overLimit(tx: Tx, load: HandOverLoad | null, personIds: readonly string[], now: Date): Promise<Set<string>> {
  const out = new Set<string>();
  if (!load || load.most > load.max) return out;
  for (const id of personIds) if (await passesLimit(tx, load, id, now)) out.add(id);
  return out;
}

/**
 * Hand-overs to a tool with a limit take turns, from the count until the transaction ends: two at the same moment would
 * both find room for the same person. One lock for the tool, not one per person: a launch has up to 50,000 people, and
 * Postgres has room for a few thousand locks in all.
 */
export async function lockHandOvers(tx: Tx, workspaceId: string, tool: SendingTool): Promise<void> {
  await waitForLock(tx, (sp) => sp.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`hand-over:${workspaceId}:${tool}`}, 0))`));
}
