// `next` on MCP results: the one call that usually follows, from a static table per action (or
// workflow operation). A hint is built only from ids and numbers of the output, each checked
// against a strict pattern, from the caller's own ids and from our own placeholders; never from provider errors, replies,
// names, messages or any other free text. `next` is added beside the output in the MCP result
// only (format.ts `asTool`); actions and REST never see it.
import { ZtrError } from '@ztr/sdk';
import { PLACEHOLDER } from '../next/placeholder.js';

export interface Hint {
  tool: string;
  arguments: Record<string, unknown>;
  why: string;
}

export type HintFn = (output: unknown, input?: Record<string, unknown>) => Hint | null;

/** An id we may echo: a uuid, a slug or a dotted id. No spaces, so no sentence fits. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function obj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function id(v: unknown): string | null {
  return typeof v === 'string' && SAFE_ID.test(v) ? v : null;
}

function count(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
}

/** The source a prospect operation ran on, from the caller's own input. */
function source(input: Record<string, unknown> | undefined): { sourceId: string; toolId: string } | null {
  const sourceId = id(input?.sourceId);
  const toolId = id(input?.toolId);
  return sourceId && toolId ? { sourceId, toolId } : null;
}

/** How many people the prefilled `start` fetches at most: every one is paid for, and the person says how many they want. */
const SUGGESTED_FETCH = 25;

const setupStatus = (why: string): Hint => ({ tool: 'setup', arguments: { operation: 'status' }, why });
const nextStep = (why: string): Hint => ({ tool: 'next', arguments: {}, why });

/**
 * Hint per action id (core actions run by a workflow tool or `propose_action`) or per workflow
 * operation of an adapter (`prospect.<operation>`). Each takes the action's output and the
 * caller's input.
 */
export const HINTS: Record<string, HintFn> = {
  'tools.install': (out) => {
    const o = obj(out);
    const toolId = id(o.id);
    if (!toolId) return null;
    if (o.state === 'active') return setupStatus('The tool is active; see what is still missing.');
    const provider = (Array.isArray(o.providers) ? o.providers : []).map(obj).find((p) => p.id === o.recommendedProviderId);
    const vendor = id(provider?.vendor);
    const asks = Object.keys(obj(obj(provider?.credentialSchema).properties));
    // One key and nothing else: the link for it. Every other case is explained by the tool's own status.
    if (o.state !== 'needs_key' || provider?.needsKey !== true || vendor === null || !asks.every((f) => f === 'apiKey' || f === 'api_key')) {
      return {
        tool: 'manage_tools',
        arguments: { operation: 'status', id: toolId },
        why: 'The tool is added and not working yet; its status says what is missing. What a provider asks for (credentialSchema) goes in through manage_tools key_link, credentialName vendor.<vendor>.',
      };
    }
    return {
      tool: 'manage_tools',
      arguments: { operation: 'key_link', credentialName: `vendor.${vendor}`, kind: 'api_key', label: 'API key', fields: [{ name: 'api_key', label: 'API key', secret: true }] },
      why: 'The tool needs a key. Make this call first: it returns a one-time link where the person enters the key, and saving it connects the tool.',
    };
  },
  'tools.connect': () => nextStep('See the next step now that the tool is connected.'),
  'limits.update': () => nextStep('The limits are changed; see the next step.'),
  'prospect.estimate': (out, input) => {
    const o = obj(out);
    const src = source(input);
    const searchId = id(o.searchId) ?? id(o.id);
    const n = count(o.count);
    if (!src || !searchId || n === null || n === 0) return null;
    return {
      tool: 'prospect',
      arguments: { operation: 'start', ...src, searchId, confirmedCount: n, limit: Math.min(n, SUGGESTED_FETCH) },
      why: 'limit is how many people are fetched and paid for: set it to the number the person wants, because a search starts only once per estimate. First tell them the count and the cost and get a yes: this can spend money without another question.',
    };
  },
  'prospect.start': (out, input) => {
    const src = source(input);
    const runId = id(obj(out).runId);
    if (!src || !runId) return null;
    return {
      tool: 'get_run',
      arguments: { operation: 'get', runId, kind: 'prospecting', toolId: src.toolId },
      why: 'Follow the run until it has results; it moves on the server within the cost confirmed at its start.',
    };
  },
  'prospect.save': (out) => {
    const { saved } = obj(out);
    return nextStep(
      Array.isArray(saved) && saved.length > 0 ? 'They are in Contacts; see the next step.' : 'Nothing was saved: skipped and failed say why. Tell the person, then see the next step.',
    );
  },
  'campaigns.create': (out) => {
    const o = obj(out);
    const campaignId = id(o.id);
    if (!campaignId) return null;
    // Activating a campaign without steps is refused.
    if (!Array.isArray(o.steps) || o.steps.length === 0) {
      return {
        tool: 'campaign',
        arguments: { operation: 'update_steps', campaignId, steps: [{ kind: 'email', subject: PLACEHOLDER.subject, body: PLACEHOLDER.message }] },
        why: 'The campaign has no message yet: write the subject and the text, show them to the person, then save them.',
      };
    }
    return {
      tool: 'campaign',
      arguments: { operation: 'activate', campaignId },
      why: 'A campaign must be activated (version 1) before a launch can use it.',
    };
  },
  'campaigns.activate': (out) => {
    const campaignId = id(obj(out).campaignId);
    if (!campaignId) return null;
    return { tool: 'campaign', arguments: { operation: 'senders', campaignId }, why: 'Pick who sends each channel of the launch.' };
  },
  'campaigns.launches.create': (out) => {
    const launchId = id(obj(out).launchId);
    if (!launchId) return null;
    return { tool: 'campaign', arguments: { operation: 'launch_review', launchId }, why: 'Render and check every message before submitting.' };
  },
  'campaigns.launches.review': (out) => {
    const o = obj(out);
    const launchId = id(o.launchId);
    if (!launchId) return null;
    const flagged = Array.isArray(o.flagged) ? o.flagged : [];
    if (flagged.length > 0) {
      const personId = id(obj(flagged[0]).personId);
      if (!personId) return null;
      return {
        tool: 'contacts',
        arguments: { operation: 'person', personId },
        why: 'A message is flagged: fix this person\'s data (or remove them from the launch), then review again.',
      };
    }
    const refusals = Array.isArray(o.refusals) ? o.refusals : [];
    if (refusals.some((r) => obj(r).reason === 'nobody_to_write_to')) {
      return { tool: 'campaign', arguments: { operation: 'launch_cancel', launchId }, why: 'Nobody in this launch can get a message; excluded says why. Tell the person, then drop it.' };
    }
    const overLimits = Array.isArray(o.overLimits) ? o.overLimits : [];
    const contentHash = id(o.contentHash);
    // Submit would be refused; each refusal says in plain words what to change first.
    if (refusals.length > 0 || overLimits.length > 0 || !contentHash) return null;
    return {
      tool: 'campaign',
      arguments: { operation: 'launch_submit', launchId, contentHash },
      why: 'Every message is ready. First show the person who gets it, the text and the most it can cost, and get a yes: in the approval mode within_limits this call STARTS sending at once, in the others it asks for an approval.',
    };
  },
  'campaigns.launches.submit': (out) => {
    const launchId = id(obj(out).launchId);
    if (!launchId) return null;
    return { tool: 'campaign', arguments: { operation: 'launch_get', launchId }, why: 'Follow the launch.' };
  },
  'inbox.reply.draft': (out) => pendingApproval(out),
};

/** An output that says a ticket waits (a dispatch drafted, a launch submitted). */
function pendingApproval(out: unknown): Hint | null {
  const o = obj(out);
  const approvalId = id(o.approvalId);
  if (!approvalId) return null;
  if (o.status !== 'approval_required' && o.state !== 'pending_approval') return null;
  return getApproval(approvalId);
}

function getApproval(approvalId: string): Hint {
  return {
    tool: 'get_approval',
    arguments: { approvalId },
    why: 'A person must approve this first: show them the approval, then read its status.',
  };
}

/**
 * The hint for a successful result under `key` (an action id or `prospect.<operation>`). A
 * structured proposal ticket points to `get_approval`; an executed proposal gets its action's hint.
 */
export function hintForResult(key: string, value: unknown, input?: Record<string, unknown>): Hint | null {
  const o = obj(value);
  if (o.status === 'approval_required') {
    const approvalId = id(o.approvalId);
    return approvalId ? getApproval(approvalId) : null;
  }
  const output = o.status === 'executed' && 'output' in o ? o.output : value;
  const fn = HINTS[key];
  return (fn ? fn(output, input) : null) ?? pendingApproval(output);
}

/** The hint for a failed call: a ticket to wait on, a tool to add, the schema of the call, or a cap to look at. */
export function hintForError(err: unknown): Hint | null {
  if (!(err instanceof ZtrError)) return null;
  if (err.code === 'approval_required') {
    const approvalId = id(obj(err.details).approvalId);
    return approvalId ? getApproval(approvalId) : null;
  }
  // `state: null`: the tool was never added, or was removed.
  const missing = err.code === 'tool_inactive' && obj(err.details).state === null ? id(obj(err.details).toolId) : null;
  if (missing !== null) return { tool: 'manage_tools', arguments: { operation: 'install', id: missing }, why: 'This needs a tool that is not added yet. Tell the person what it is for, add it with this call, then connect it.' };
  // The executor's own words (registry/execute.ts); the issues beside it name the fields, the schema the way out.
  const refused = err.code === 'invalid_input' ? id(/^invalid input for "([^"]+)"$/.exec(err.message)?.[1]) : null;
  if (refused !== null) return { tool: 'describe_action', arguments: { id: refused }, why: 'Its inputSchema shows which fields this call takes and of which type. Correct the call, do not repeat it unchanged.' };
  if (err.code === 'budget_exceeded') {
    return { tool: 'setup', arguments: { operation: 'limits' }, why: 'There is not enough left for this: see the spending limit and what is left. Only a person raises it or switches it off, in the web app.' };
  }
  return null;
}
