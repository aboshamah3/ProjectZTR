// `propose_action` and `get_approval`. `propose_action` runs any action through `executeAction`
// and reports one of three outcomes instead of an error:
// - `executed`: the action ran (an operator principal, or one the executor's own rules let through);
// - `approval_required`: a ticket waits for a human, either because the principal needs approval
//   or because the action produced a dispatch awaiting approval (e.g. `inbox.reply.draft`);
// - `blocked`: the policy gate refused, with each reason's `unblock` text.
// Every other failure is a standard `isError` tool result.
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, type Principal } from '@ztr/sdk';
import { schema, withWorkspace } from '@ztr/db';
import type { McpServer } from '@modelcontextprotocol/server';
import type { AppDeps } from '../app.js';
import { authorize } from '../registry/authorize.js';
import { OWNER_IN_PERSON_ACTIONS, executeAction, ownerInPersonRefusal } from '../registry/execute.js';
import { isUuid } from '../registry/approval.js';
import { executeDepsOf } from '../http/actions-routes.js';
import { inputFor } from './input.js';
import { shortFor } from './short.js';
import { asTool, outsidePaths, summaryPaths, withoutMarks } from './format.js';
import { chatView } from './tools-approve.js';
import { CHANGES_OUTSIDE, READS } from './tool-hints.js';

export interface GateReasonView {
  code: string;
  message: string;
  unblock: string;
}

export type ProposeResult =
  | { status: 'executed'; output: unknown }
  | {
      status: 'approval_required';
      approvalId: string;
      kind: 'action' | 'dispatch';
      expiresAt: Date | null;
      preview: unknown;
      /** Set when the action ran and its dispatch now awaits approval. */
      output?: unknown;
    }
  | { status: 'blocked'; reasons: GateReasonView[] };

type ApprovalRow = {
  id: string;
  kind: 'action' | 'dispatch';
  status: string;
  actionId: string | null;
  preview: unknown;
  expiresAt: Date | null;
  decidedAt: Date | null;
  result: unknown;
};

async function loadApproval(deps: AppDeps, workspaceId: string, approvalId: string): Promise<ApprovalRow | null> {
  if (!isUuid(approvalId)) return null;
  const t = schema.approval;
  const [row] = await withWorkspace(deps.db, workspaceId, (tx) =>
    tx
      .select({
        id: t.id,
        kind: t.kind,
        status: t.status,
        actionId: t.actionId,
        preview: t.preview,
        expiresAt: t.expiresAt,
        decidedAt: t.decidedAt,
        result: t.result,
      })
      .from(t)
      .where(eq(t.id, approvalId))
      .limit(1),
  );
  return (row as ApprovalRow | undefined) ?? null;
}

function previewOf(row: ApprovalRow): unknown {
  const p = row.preview;
  if (row.kind === 'action' && p && typeof p === 'object' && !Array.isArray(p)) return { actionId: row.actionId, ...p };
  return p;
}

function ticket(row: ApprovalRow, output?: unknown): ProposeResult {
  return {
    status: 'approval_required',
    approvalId: row.id,
    kind: row.kind,
    expiresAt: row.expiresAt,
    preview: previewOf(row),
    ...(output !== undefined ? { output } : {}),
  };
}

/** The dispatch an action produced, when it still waits for approval. */
async function pendingDispatchApproval(deps: AppDeps, workspaceId: string, output: unknown): Promise<ApprovalRow | null> {
  if (!output || typeof output !== 'object') return null;
  const dispatchId = (output as { dispatchId?: unknown }).dispatchId;
  if (typeof dispatchId !== 'string' || !isUuid(dispatchId)) return null;
  const d = schema.dispatch;
  const [row] = await withWorkspace(deps.db, workspaceId, (tx) =>
    tx.select({ state: d.state, approvalId: d.approvalId }).from(d).where(eq(d.id, dispatchId)).limit(1),
  );
  if (!row || row.state !== 'pending_approval' || !row.approvalId) return null;
  return loadApproval(deps, workspaceId, row.approvalId);
}

/**
 * The ticket view of an action's output whose dispatch still waits for approval (`approval_required`,
 * kind `dispatch`, with the output beside it), or null. `propose_action` and every workflow tool
 * (`inbox reply` through any channel, `campaign`, …) answer such an output the same way, so the
 * approval id reaches the caller even when the action's own output does not carry it (the Telegram
 * and WhatsApp replies answer `{ dispatchId, state }` only).
 */
export async function dispatchTicket(deps: AppDeps, workspaceId: string, output: unknown): Promise<ProposeResult | null> {
  const row = await pendingDispatchApproval(deps, workspaceId, output);
  return row ? ticket(row, output) : null;
}

function gateReasons(err: ZtrError): GateReasonView[] {
  const reasons = (err.details as { reasons?: unknown } | undefined)?.reasons;
  if (!Array.isArray(reasons)) return [];
  return reasons.map((r) => {
    const o = (r ?? {}) as Partial<GateReasonView>;
    return { code: String(o.code ?? 'unknown'), message: String(o.message ?? ''), unblock: String(o.unblock ?? '') };
  });
}

/** Refuses hidden actions and actions the caller cannot run as `not_found`, like `describe_action`. */
function assertProposable(deps: AppDeps, id: string, principal: Principal): void {
  const def = deps.registry.get(id);
  // Hidden too, but the person who asked their assistant for an update should hear why it cannot.
  if (def && OWNER_IN_PERSON_ACTIONS.has(def.id)) throw ownerInPersonRefusal(def.id);
  let ok = def !== undefined && def.mcp !== 'hidden';
  if (ok) {
    try {
      authorize(def!, principal);
    } catch {
      ok = false;
    }
  }
  if (!ok) throw new ZtrError('not_found', `action "${id}" not found`);
}

export async function proposeAction(
  deps: AppDeps,
  principal: Principal,
  args: { id: string; input?: Record<string, unknown> | undefined; idempotencyKey?: string | undefined },
): Promise<ProposeResult> {
  assertProposable(deps, args.id, principal);
  let output: unknown;
  try {
    output = await executeAction(executeDepsOf(deps), args.id, inputFor(deps.registry.get(args.id), args.input ?? {}), principal, {
      ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
    });
  } catch (err) {
    if (err instanceof ZtrError && err.code === 'approval_required') {
      const approvalId = (err.details as { approvalId?: unknown } | undefined)?.approvalId;
      const row = typeof approvalId === 'string' ? await loadApproval(deps, principal.workspaceId, approvalId) : null;
      if (row) return ticket(row);
    }
    if (err instanceof ZtrError && err.code === 'blocked_by_policy') {
      return { status: 'blocked', reasons: gateReasons(err) };
    }
    throw err;
  }
  return (await dispatchTicket(deps, principal.workspaceId, output)) ?? { status: 'executed', output: shortFor(args.id, output) };
}

export async function getApproval(
  deps: AppDeps,
  principal: Principal,
  approvalId: string,
): Promise<Record<string, unknown>> {
  const row = (await executeAction(executeDepsOf(deps), 'approvals.get', { approvalId }, principal)) as ApprovalRow;
  return {
    approvalId: row.id,
    kind: row.kind,
    status: row.status,
    actionId: row.actionId,
    expiresAt: row.expiresAt,
    decidedAt: row.decidedAt,
    ...(row.status === 'approved' && row.kind === 'action' ? { result: row.result } : {}),
    // An owner assistant gets what to show the person, and the hash `approve` takes.
    ...((await chatView(deps, principal, row.id)) ?? {}),
  };
}

/** Registers `propose_action` and `get_approval` for `principal` on `server`. */
export function registerProposeTools(server: McpServer, deps: AppDeps, principal: Principal): void {
  server.registerTool(
    'propose_action',
    {
      title: 'Propose an action',
      description:
        'Runs any action you can see. Returns status "executed" with the output, "approval_required" with an approvalId ' +
        '(a human must approve; poll get_approval), or "blocked" with the policy reasons and what would unblock each. ' +
        'A message to one person (a reply, or a WhatsApp or Telegram message) is SENT by this call, unless the approval mode is ask_every: show the person the exact text and get a yes first. A result may carry next: { tool, arguments, why }, the call that usually follows.',
      inputSchema: z.object({
        id: z.string().min(1).max(200),
        input: z.record(z.string(), z.unknown()).optional(),
        idempotencyKey: z.string().min(1).max(200).optional(),
      }),
      annotations: CHANGES_OUTSIDE,
    },
    // `next` (hints.ts): a ticket points to get_approval, an executed action to its usual follow-up.
    async (args) => asTool(() => proposeAction(deps, principal, withoutMarks(args)), 'output', args.id, args.input),
  );

  server.registerTool(
    'get_approval',
    {
      title: 'Get an approval',
      description:
        'Status of an approval ticket (pending, approved, rejected, expired, void) and, once approved, the result. ' +
        'For the owner\'s assistant it also returns summary (what to show the person) and bindingHash (what the approve tool takes).',
      inputSchema: z.object({ approvalId: z.string().min(1).max(100) }),
      annotations: READS,
    },
    async ({ approvalId }) => {
      let view: Record<string, unknown> = {};
      const run = async () => (view = await getApproval(deps, principal, approvalId));
      // `result` is the approved action's own output, so its outside text is the action's.
      return asTool(run, 'output', undefined, undefined, () => [
        ...summaryPaths(view),
        ...(typeof view.actionId === 'string' ? outsidePaths(view.actionId, 'result') : []),
      ]);
    },
  );
}
