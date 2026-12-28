// `approve`: an owner assistant decides an approval ticket in chat.
//
// Checked with @modelcontextprotocol/server 2.4.0: under
// `createMcpHandler(…, { legacy: 'stateless' })` a tool handler CAN return an input-required result
// (`inputRequired({ inputRequests: { confirm: inputRequired.elicit(…) } })`, `InputRequiredResult`)
// and read the person's answer on the follow-up `tools/call` (`ctx.mcpReq.inputResponses`), for a
// client on the 2026-07-28 protocol revision that declares the `elicitation` capability in its
// per-request `_meta` (`io.modelcontextprotocol/clientCapabilities`). That is the multi-round-trip pattern: nothing is kept on the server between
// the two requests, so the stateless handler serves it. A client on the 2025 revision (legacy
// stateless leg) cannot: there elicitation is a server-to-client request whose answer arrives on a
// later POST that no server instance is waiting for. So:
// - an eliciting client (2026-07-28, `elicitation` declared): the tool asks "Approve? <summary>" in
//   the client's own confirmation box and uses the person's answer; the `decision` argument is ignored.
// - every other client: the argument path. The assistant shows the summary from `get_approval` and
//   calls `approve` with `decision` and the ticket's `bindingHash`.
// Both paths decide through `executeAction('approvals.decide', …, { chatDecision: true })`; the
// round-trip's `requestState` is not used (it is client-controlled), every check runs again on retry.
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, type Principal } from '@ztr/sdk';
import { schema, withWorkspace } from '@ztr/db';
import { inputRequired, inputResponse, type McpServer } from '@modelcontextprotocol/server';
import type { AppDeps } from '../app.js';
import { executeAction } from '../registry/execute.js';
import { isUuid } from '../registry/approval.js';
import { mayApproveInChat } from '../usage/limits.js';
import { executeDepsOf } from '../http/actions-routes.js';
import { asTool, outsidePaths, toolError, toolResult, withOutsideText } from './format.js';
import { DECIDES } from './tool-hints.js';

import { approvalSummary, usdAtMost, type ApprovalSummary, type SummaryRow } from '../registry/approval-summary.js';

export { approvalSummary, type ApprovalSummary };

/** The summary and binding hash of a ticket, for an owner assistant (null for anyone else). */
export async function chatView(
  deps: AppDeps,
  principal: Principal,
  approvalId: string,
): Promise<{ summary: ApprovalSummary; bindingHash: string | null } | null> {
  if (!mayApproveInChat(principal) || !isUuid(approvalId)) return null;
  return withWorkspace(deps.db, principal.workspaceId, async (tx) => {
    const t = schema.approval;
    const [row] = await tx
      .select({ kind: t.kind, actionId: t.actionId, input: t.input, preview: t.preview, bindingHash: t.bindingHash })
      .from(t)
      .where(eq(t.id, approvalId))
      .limit(1);
    if (!row) return null;
    return { summary: await approvalSummary(tx, row as SummaryRow), bindingHash: row.bindingHash };
  });
}

/** One line for the client's confirmation box. */
export function summaryLine(s: ApprovalSummary): string {
  const parts = [s.title];
  if (s.recipients !== undefined) parts.push(`${s.recipients} recipient(s)`);
  if (s.sender) parts.push(`from ${s.sender}`);
  parts.push(s.maxMicros === null ? 'cost unknown' : `at most ${usdAtMost(s.maxMicros)}`);
  const message = s.launch?.message;
  return parts.join(', ') + (message ? `. The first message: ${[message.subject, message.text].filter(Boolean).join(' / ')}` : '');
}

/** What `approve` answers: the decision's status and, for an approved action, its result. */
async function decide(
  deps: AppDeps,
  principal: Principal,
  args: { approvalId: string; decision: 'approve' | 'reject'; bindingHash?: string | undefined },
): Promise<Record<string, unknown>> {
  const out = (await executeAction(
    executeDepsOf(deps),
    'approvals.decide',
    { approvalId: args.approvalId, decision: args.decision, ...(args.bindingHash !== undefined ? { bindingHash: args.bindingHash } : {}) },
    principal,
    { chatDecision: true },
  )) as { approvalId: string; status: string; result?: unknown };
  if (out.status === 'expired') {
    throw new ZtrError('conflict', `approval "${out.approvalId}" has expired`, { approvalId: out.approvalId, status: 'expired', hint: 'propose the action again' });
  }
  if (out.status === 'void') {
    const reason = (out.result as { reason?: unknown } | undefined)?.reason;
    throw new ZtrError('conflict', `approval "${out.approvalId}" no longer matches what it approved`, {
      approvalId: out.approvalId,
      status: 'void',
      ...(typeof reason === 'string' ? { reason } : {}),
      hint: reason === 'launch_changed' ? 'review the launch again and submit the new content hash' : 'propose the action again',
    });
  }
  return { approvalId: out.approvalId, status: out.status, ...('result' in out ? { result: out.result } : {}) };
}

/** Where a decision holds text from outside: `result` is the approved action's own output (format.ts). */
async function resultPaths(deps: AppDeps, principal: Principal, approvalId: string): Promise<string[]> {
  if (!isUuid(approvalId)) return [];
  const t = schema.approval;
  const [row] = await withWorkspace(deps.db, principal.workspaceId, (tx) =>
    tx.select({ actionId: t.actionId }).from(t).where(eq(t.id, approvalId)).limit(1),
  );
  return row?.actionId ? outsidePaths(row.actionId, 'result') : ['result.**'];
}

/**
 * True when the request comes from a client that can show an elicitation. The server is built per
 * request (`createMcpHandler`), and on the 2026-07-28 revision the SDK fills its client capabilities
 * from this request's validated `_meta`; a stateless 2025-era request has none, so it is not asked.
 */
function elicitingClient(server: McpServer): boolean {
  const caps = server.server.getClientCapabilities() as { elicitation?: unknown } | undefined;
  return !!caps && typeof caps.elicitation === 'object' && caps.elicitation !== null;
}

const ConfirmSchema = z.object({ approve: z.boolean().describe('Approve this request') });

/** Registers `approve` for the owner's OAuth sign-in or an operator key only (never a limited key). */
export function registerApproveTool(server: McpServer, deps: AppDeps, principal: Principal): void {
  if (!mayApproveInChat(principal)) return;
  server.registerTool(
    'approve',
    {
      title: 'Approve or reject in chat',
      description:
        'Decides an approval ticket for the person you are working for. First read it with get_approval, show the person its ' +
        'summary (what, how many recipients, the most it can cost, the sender) and ask them; then call approve with their ' +
        'decision and the ticket\'s bindingHash. Never decide without asking. Where your client can show a confirmation box, ' +
        'the person answers there instead. Works only while the workspace allows approving in chat (limits.get chatApprovals).',
      inputSchema: z.object({
        approvalId: z.string().min(1).max(100),
        decision: z.enum(['approve', 'reject']),
        /** A wrong one is refused (`forbidden`). */
        bindingHash: z.string().min(1).max(200).describe('bindingHash from get_approval for this ticket'),
      }),
      annotations: DECIDES,
    },
    async (args, extra) => {
      const responses = (extra as { mcpReq?: { inputResponses?: Record<string, unknown> } } | undefined)?.mcpReq?.inputResponses;
      if (!elicitingClient(server)) {
        let paths: string[] = [];
        const run = async () => {
          paths = await resultPaths(deps, principal, args.approvalId);
          return decide(deps, principal, args);
        };
        return asTool(run, 'output', undefined, undefined, () => paths);
      }
      try {
        if (!responses) {
          // Ask the person in the client's own box; nothing is decided on this request.
          const view = await chatView(deps, principal, args.approvalId);
          if (!view) throw new ZtrError('not_found', `approval "${args.approvalId}" not found`);
          if (view.bindingHash === null || view.bindingHash !== args.bindingHash) {
            throw new ZtrError('forbidden', 'the bindingHash does not match this ticket: read it with get_approval and show its summary first', {
              reason: 'binding_mismatch',
              hint: 'use the approve tool',
            });
          }
          return inputRequired({
            inputRequests: { confirm: inputRequired.elicit({ message: `Approve? ${summaryLine(view.summary)}`, requestedSchema: ConfirmSchema }) },
          });
        }
        const answer = inputResponse(responses, 'confirm') as { kind?: string; action?: string; content?: { approve?: unknown } };
        if (answer.action === 'cancel' || answer.action === undefined) {
          return toolResult({ approvalId: args.approvalId, status: 'pending', note: 'The person did not answer; nothing was decided. If no confirmation box appeared, the person decides in the web app: Dashboard, Approvals.' });
        }
        // The person's answer decides; the `decision` argument is ignored on this path.
        const decision = answer.action === 'accept' && answer.content?.approve === true ? 'approve' : 'reject';
        const paths = await resultPaths(deps, principal, args.approvalId);
        return withOutsideText(toolResult(await decide(deps, principal, { ...args, decision })), paths);
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
