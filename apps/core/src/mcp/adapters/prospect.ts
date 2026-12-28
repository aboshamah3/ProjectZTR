// `prospect`: the prospecting sources of the installed tools behind one tool. `sources` lists
// them with what each supports; every other operation names a source ({ sourceId, toolId }) and
// runs the action that source declares for it (packages/sdk/src/prospecting.ts), through the
// caller's executor. A metered estimate (B2B) creates a counted search; its hint (hints.ts) is
// `start` prefilled with that search and the count to confirm.
import { ZtrError } from '@ztr/sdk';
import type { Adapter, AdapterCtx, Operation } from '../tools-workflow.js';

const SOURCE_OPS = ['estimate', 'start', 'runs', 'results', 'save', 'refresh'] as const;
type SourceOp = (typeof SOURCE_OPS)[number];

const LIST = 'prospecting.sources.list';

export const PROSPECT_OPERATIONS: Record<string, Operation> = {
  sources: { action: LIST, summary: 'Every source with toolId, state, providers, supports[] and estimateIsPaid.' },
  estimate: { action: LIST, summary: 'Size a search before fetching: { sourceId, toolId, ...filters }. May itself be paid (estimateIsPaid): then ask first.' },
  start: { action: LIST, summary: 'Start a run: { sourceId, toolId, ...filters } (B2B: { searchId, confirmedCount } from estimate). It can spend money without another question, so say the cost first and get a yes.' },
  runs: { action: LIST, summary: 'The source\'s runs: { sourceId, toolId }.' },
  results: { action: LIST, summary: 'A run\'s rows: { sourceId, toolId, runId, cursor? }.' },
  save: { action: LIST, summary: 'Save chosen rows to Contacts: { sourceId, toolId, runId, resultIds, attestation, relationship? }. relationship: ask how they know these people: business_contact or knows_me; never guess. B2B searches take it here; for people from other sources set it afterwards with contacts update_person.' },
  refresh: { action: LIST, summary: 'Move a started run forward: { sourceId, toolId, runId }.' },
  find_emails_cost: { action: 'enrichment.bulk_preview', summary: 'The most that looking up missing email addresses can cost: { target: { personIds } or { listId } }. Free; needs the enrichment tool.' },
  find_emails: { action: 'enrichment.enrich_bulk', summary: 'Look up and check the email addresses of saved people, in the background: { target, maxMicros } (maxMicros from find_emails_cost). It can spend money or credits without another question, so say the most it can cost and get a yes first.' },
};

interface SourceRow {
  id: string;
  toolId: string;
  count?: string;
  actions: Partial<Record<SourceOp, string>>;
  [key: string]: unknown;
}

async function listSources(ctx: AdapterCtx): Promise<SourceRow[]> {
  const out = (await ctx.run(LIST, {})) as { sources?: SourceRow[] };
  return out.sources ?? [];
}

function supportsOf(source: SourceRow): SourceOp[] {
  return SOURCE_OPS.filter((o) => typeof source.actions[o] === 'string');
}

function estimateIsPaid(ctx: AdapterCtx, source: SourceRow): boolean {
  const id = source.actions.estimate;
  if (!id) return false;
  return source.count === 'metered' || (ctx.action(id)?.effects ?? []).includes('spend');
}

export const prospectAdapter: Adapter = async (ctx, operation, input) => {
  if (operation === 'sources') {
    const sources = await listSources(ctx);
    return { output: { sources: sources.map((s) => ({ ...s, supports: supportsOf(s), estimateIsPaid: estimateIsPaid(ctx, s) })) }, actionId: LIST };
  }
  const own = PROSPECT_OPERATIONS[operation]?.action;
  if (own !== undefined && own !== LIST) return { output: await ctx.run(own, input), actionId: own };
  const { sourceId, toolId, ...rest } = input;
  if (typeof sourceId !== 'string' || typeof toolId !== 'string') {
    throw new ZtrError('invalid_input', `prospect ${operation} needs { sourceId, toolId }: see prospect { operation: "sources" }`, {
      fields: ['sourceId', 'toolId'],
    });
  }
  const source = (await listSources(ctx)).find((s) => s.id === sourceId && s.toolId === toolId);
  if (!source) throw new ZtrError('not_found', `prospecting source "${sourceId}" of tool "${toolId}" not found`);
  const supports = supportsOf(source);
  const actionId = (SOURCE_OPS as readonly string[]).includes(operation) ? source.actions[operation as SourceOp] : undefined;
  if (!actionId) {
    throw new ZtrError('invalid_input', `source "${sourceId}" has no ${operation}; it supports: ${supports.join(', ')}`, {
      fields: ['operation'],
      supports,
    });
  }
  return { output: await ctx.run(actionId, rest), actionId, hintKey: `prospect.${operation}` };
};
