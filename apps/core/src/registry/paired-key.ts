// ---- The terminal's key ------------------------------------------------------------
// The setup window in the terminal gets a key that reads and drafts, nothing else. Its permissions are
// capped in `auth/principal.ts`; these two lists say which actions it may run at all, directly or nested.
// Everything not listed is refused, never ticketed, so an action added later is refused until someone
// decides otherwise here. Permission-less reads are left out on purpose (approvals, limits, ledger):
// `system.next` is the only one, because the terminal shows the next step.
import { eq } from 'drizzle-orm';
import { ZtrError, type ActionDef, type Principal } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { workspaceModel } from '../ai/service.js';
import { isPairedKey } from '../auth/principal.js';

export const PAIRED_KEY_READS: ReadonlySet<string> = new Set([
  'system.next',
  'people.get',
  'people.list',
  'people.stages',
  'people.duplicates.list',
  'people.timeline',
  'organizations.get',
  'organizations.list',
  'lists.list',
  'lists.preview',
  'permission.history',
  'suppression.check',
  'policy.explain',
  'forms.get',
  'forms.list',
  'campaigns.get',
  'campaigns.list',
  'campaigns.step_types',
  'campaigns.steps_for_picker',
  'campaigns.senders',
  'campaigns.launches.get',
  'campaigns.launches.list',
  'campaigns.launches.messages',
  'enrollments.list',
  'dashboard.get',
  'dashboard.activity',
]);

/** The interview in its fixed form and campaigns that were never started: `assertPairedKeyCall`. */
export const PAIRED_KEY_WRITES: ReadonlySet<string> = new Set(['offer.save', 'offer.interview.next', 'campaigns.create', 'campaigns.update']);

const HINT = 'do this in the web app, or through your assistant';

function refused(message: string, hint: string = HINT): ZtrError {
  return new ZtrError('forbidden', message, { reason: 'terminal_key', hint });
}

/** Refuses the terminal's key every action that is not on the lists. Other principals pass. */
export function assertPairedKeyMayRun(def: Pick<ActionDef<any, any>, 'id' | 'toolId' | 'effects'>, principal: Principal): void {
  if (!isPairedKey(principal)) return;
  const listed =
    def.toolId === undefined &&
    (PAIRED_KEY_READS.has(def.id) ? def.effects.every((e) => e === 'read') : PAIRED_KEY_WRITES.has(def.id) && def.effects.every((e) => e === 'write' || e === 'spend'));
  if (!listed) throw refused(`the terminal's key may not run "${def.id}"`);
}

/**
 * What the input and the workspace decide, for a call that runs without a ticket: the interview only
 * while no AI model is connected (then it asks fixed questions and costs nothing), and only campaigns
 * that are still drafts. The campaign row stays locked, so it cannot be started meanwhile.
 */
export async function assertPairedKeyCall(tx: Tx, def: ActionDef<any, any>, input: unknown, principal: Principal): Promise<void> {
  assertPairedKeyMayRun(def, principal);
  if (def.id === 'offer.interview.next' && (await workspaceModel(tx)) !== null) {
    throw refused('with an AI model connected the interview costs money, so the terminal\'s key may not run it', 'save the offer with offer.save instead');
  }
  if (def.id === 'campaigns.update') {
    const { campaignId } = input as { campaignId: string };
    const [row] = await tx.select({ status: schema.campaign.status }).from(schema.campaign).where(eq(schema.campaign.id, campaignId)).for('update');
    if (row && row.status !== 'draft') throw refused("the terminal's key may only change a campaign that was never started");
  }
}
