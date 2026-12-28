// Risk acknowledgement for `risk: high` providers (e.g. LinkedIn automation, unofficial WhatsApp
// or Telegram clients). A provider whose manifest entry says `risk: "high"` can be chosen
// (`tools.configure`), turn active, or be routed to only after a person signed in to this
// workspace recorded `tools.acknowledge_risk` for (tool, provider). Agents (MCP, ai_run),
// API keys, operator keys and tool/system principals can never record it.
import { and, eq } from 'drizzle-orm';
import { ZtrError, type ActionCtx, type ManifestV1, type Principal } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';

/** `details.reason` of the refusal while a high-risk provider is not acknowledged. */
export const RISK_ACK_REQUIRED = 'risk_ack_required';
/** The action a person runs to acknowledge (from the web app). */
export const RISK_ACK_ACTION = 'tools.acknowledge_risk';

type ProviderDecl = ManifestV1['providers'][number];

/** True for a provider whose own manifest entry declares `risk: "high"`. */
export function isHighRisk(p: ProviderDecl | undefined): boolean {
  return p?.risk === 'high';
}

/** Whether a person acknowledged (tool, provider) in the transaction's workspace (RLS). */
export async function riskAcknowledged(tx: Tx, toolId: string, providerId: string): Promise<boolean> {
  const t = schema.toolRiskAck;
  const [row] = await tx
    .select({ m: t.toolId })
    .from(t)
    .where(and(eq(t.toolId, toolId), eq(t.providerId, providerId)))
    .limit(1);
  return row !== undefined;
}

/** True when `providerId` of `manifest` is high-risk and nobody acknowledged it here yet. */
export async function riskAckMissing(tx: Tx, manifest: ManifestV1, providerId: string | null): Promise<boolean> {
  if (!providerId) return false;
  const p = manifest.providers.find((x) => x.id === providerId);
  return isHighRisk(p) && !(await riskAcknowledged(tx, manifest.id, providerId));
}

/** The tool state reason while the chosen provider waits for an acknowledgement. */
export function riskAckReason(providerId: string): string {
  return `risk acknowledgement required for provider "${providerId}"`;
}

/**
 * The refusal (`forbidden`, `details.reason: "risk_ack_required"`) naming the tool and provider,
 * returned by `tools.configure` and by the capability router.
 */
export function riskAckRequiredError(toolId: string, providerId: string): ZtrError {
  return new ZtrError(
    'forbidden',
    `provider "${providerId}" of tool "${toolId}" is high risk: a person in this workspace must acknowledge the risk in the web app (${RISK_ACK_ACTION}) before it can be used`,
    { reason: RISK_ACK_REQUIRED, toolId, providerId, risk: 'high', action: RISK_ACK_ACTION },
  );
}

/**
 * A person: a signed-in user session (web app or CLI), with a user id, not an operator key. API
 * keys (`api_key`, with or without a creator), OAuth/MCP clients, `ai_run` and `system`/tool
 * principals are not.
 */
export function isPersonPrincipal(p: Principal): boolean {
  return p.kind === 'user' && typeof p.userId === 'string' && p.userId.length > 0 && !p.operator && (p.via === 'web' || p.via === 'cli');
}

/**
 * Records the acknowledgement (idempotent: a repeat keeps the first record). The provider must be
 * a high-risk provider of the installed tool version. Refuses every non-person principal.
 */
export async function acknowledgeRisk(
  ctx: ActionCtx,
  manifest: ManifestV1,
  version: string,
  providerId: string,
): Promise<{ toolId: string; providerId: string; acknowledgedAt: Date; acknowledgedBy: string; created: boolean }> {
  const principal = ctx.principal;
  if (!isPersonPrincipal(principal)) {
    throw new ZtrError('forbidden', 'only a person signed in to the web app can acknowledge a provider risk; agents, API keys and tools cannot', {
      reason: 'person_required',
      principalKind: principal.kind,
    });
  }
  const p = manifest.providers.find((x) => x.id === providerId);
  if (!p) {
    throw new ZtrError('invalid_input', `tool "${manifest.id}" has no provider "${providerId}"`, {
      providers: manifest.providers.map((x) => x.id),
    });
  }
  if (!isHighRisk(p)) {
    throw new ZtrError('invalid_input', `provider "${providerId}" of tool "${manifest.id}" is not high risk; nothing to acknowledge`);
  }
  const t = schema.toolRiskAck;
  const userId = principal.userId!;
  const now = ctx.now();
  const inserted = await ctx.tx
    .insert(t)
    .values({ workspaceId: ctx.workspaceId, toolId: manifest.id, providerId, toolVersion: version, acknowledgedBy: userId, acknowledgedAt: now })
    .onConflictDoNothing()
    .returning();
  const [row] = inserted.length
    ? inserted
    : await ctx.tx
        .select()
        .from(t)
        .where(and(eq(t.toolId, manifest.id), eq(t.providerId, providerId)))
        .limit(1);
  if (inserted.length) {
    await ctx.emit('tool.risk_acknowledged', { toolId: manifest.id, providerId, version, acknowledgedBy: userId });
  }
  return { toolId: manifest.id, providerId, acknowledgedAt: row!.acknowledgedAt, acknowledgedBy: row!.acknowledgedBy, created: inserted.length > 0 };
}
