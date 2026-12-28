// What an auto-send limit opened for a native campaign binds: the campaign version, its step templates
// and the auto-send limit's own limits, hashed in the same shape as a VoyCiv launch auto-send limit
// (`limitHashFor`). `auto_send_limits.open` stores the hash; claiming re-computes it from the
// campaign's current steps, so changed copy or a new version never rides an old auto-send limit.
import type { Tx } from '@ztr/db';
import { limitHashFor, loadCompilable, stepTemplatesOf } from '../sequence/compile.js';
import { stepTemplateHash } from '../campaigns/dispatcher.js';

export interface CampaignAutoSendLimitScope {
  campaignId: string;
  campaignVersion: number;
  listId: string | null;
  channelAccountId: string | null;
  maxPerDay: number | null;
  maxTotal: number | null;
}

/** The auto-send limit hash of `s` and the template hash of each of the version's email steps. */
export async function campaignLimitHash(tx: Tx, s: CampaignAutoSendLimitScope): Promise<{ hash: string; stepHashes: Set<string> }> {
  const compilable = await loadCompilable(tx, s.campaignId, s.campaignVersion);
  const hash = limitHashFor({
    campaignVersion: s.campaignVersion,
    stepTemplates: stepTemplatesOf(compilable),
    listId: s.listId ?? '',
    senderIds: s.channelAccountId ? [s.channelAccountId] : [],
    dailyCap: s.maxPerDay ?? 0,
    maxPeople: s.maxTotal ?? 0,
  });
  const stepHashes = new Set(compilable.steps.filter((st) => st.kind === 'email').map((st) => stepTemplateHash({ subjectTemplate: st.subjectTemplate ?? null, bodyTemplate: st.bodyTemplate ?? null })));
  return { hash, stepHashes };
}
