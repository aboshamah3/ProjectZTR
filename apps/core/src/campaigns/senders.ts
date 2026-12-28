// Who can send each channel of a campaign's launch. Per channel the campaign uses,
// every connected sender is an option: core's mailboxes for email, each sequencing provider for
// email (VoyCiv, and each connected provider of the `sequencers` tool: Instantly, Smartlead, lemlist;
// `supports`/`why` say whether it can run the whole campaign), and the channel tool of each tool
// step. One option per channel is `suggested`: VoyCiv on email when it is active, supports the campaign
// and has an account to send from, else another sequencing provider that does, otherwise the first
// connected mailbox; for other channels the first active tool.
//
// Core never imports a tool: sequencing providers and step tools are read from the installed
// manifests and provider objects (`activeProviders`, `declaredSteps`) by the caller and passed in.
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { sequencerUnsupportedWhy } from '../sequence/compile.js';
import { Sender } from './launch.js';
import { stepChannel } from './review.js';
import type { DeclaredStep } from './step-types.js';

/** A sequencing provider (`sequence.run@1`) of an active tool, as the caller found it. */
export interface SequencerInfo {
  toolId: string;
  /** The tool's connection (provider id); a tool with several sequencers is listed once per provider. */
  providerId?: string;
  title: string;
  supportedSteps: readonly string[];
  /** Its sending accounts (the provider's `senders`), when they could be read. */
  accounts: { id: string; label: string }[];
  /** Why `accounts` is empty after the provider was asked: its error, or that no mailbox there can send. */
  accountsError?: string;
  limits?: { subjectMax: number; bodyMax: number };
  /** The tool declares more than one provider: a launch is pinned to one of them at create. */
  several?: boolean;
}

export const SenderOption = z.object({
  via: z.enum(['mailbox', 'tool']),
  toolId: z.string().optional(),
  /** The tool's provider that sends (pass it on as the sender's `providerId`). */
  providerId: z.string().optional(),
  title: z.string(),
  accounts: z.array(z.object({ id: z.string(), label: z.string() })),
  /** Why there is no account to choose; may repeat what the provider answered. */
  accountsError: z.string().optional(),
  supports: z.boolean(),
  why: z.string().optional(),
  suggested: z.boolean(),
});
export type SenderOption = z.infer<typeof SenderOption>;

export const ChannelSenders = z.object({ channel: z.string(), options: z.array(SenderOption) });
export type ChannelSenders = z.infer<typeof ChannelSenders>;

type StepRow = { kind: string; position: number; waitHours: number | null };

/** The sequencing tool suggested for email whenever it is active and can run the campaign. */
export const SUGGESTED_SEQUENCER = 'voyciv';

/** The sequencer a tool sender names: its `providerId`, or the tool's first (default) provider. */
export function findSequencer(sequencers: SequencerInfo[], s: { toolId: string; providerId?: string | undefined }): SequencerInfo | undefined {
  const mine = sequencers.filter((q) => q.toolId === s.toolId);
  return s.providerId === undefined ? mine[0] : mine.find((q) => q.providerId === s.providerId);
}

/**
 * The launch senders with every tool email sender of a tool with several providers pinned to the
 * provider that would run it now (its `providerId`, else the tool's default): a later change of the
 * tool's default never moves an already created launch to another vendor.
 */
export function pinSequencerSenders<S extends { channel: string; via: string; toolId?: string; providerId?: string | undefined }>(
  senders: S[],
  sequencers: SequencerInfo[],
): S[] {
  return senders.map((s) => {
    if (s.via !== 'tool' || s.channel !== 'email' || s.toolId === undefined || s.providerId !== undefined) return s;
    const q = findSequencer(sequencers, { toolId: s.toolId });
    return q?.several && q.providerId ? { ...s, providerId: q.providerId } : s;
  });
}

async function liveSteps(tx: Tx, campaignId: string, version?: number): Promise<{ version: number; steps: StepRow[] }> {
  const [c] = await tx.select().from(schema.campaign).where(eq(schema.campaign.id, campaignId)).limit(1);
  if (!c) throw new ZtrError('not_found', `campaign "${campaignId}" not found`);
  const v = version ?? c.version;
  const steps = await tx
    .select({ kind: schema.campaignStep.kind, position: schema.campaignStep.position, waitHours: schema.campaignStep.waitHours })
    .from(schema.campaignStep)
    .where(and(eq(schema.campaignStep.campaignId, c.id), eq(schema.campaignStep.campaignVersion, v)))
    .orderBy(asc(schema.campaignStep.position));
  return { version: v, steps };
}

/** Why a channel tool cannot send yet, in plain words (never the raw state such as `needs_key`). */
export function inactiveSenderWhy(name: string, state: string): string {
  if (state === 'needs_key') return `${name} is not connected yet. Add its key before launching.`;
  if (state === 'paused') return `${name} is paused. Turn it back on before launching.`;
  return `${name} is not set up yet. Connect it before launching.`;
}

/**
 * The sender options per channel of the campaign's live version (channels in step order; a LinkedIn
 * task needs no sender and is left out).
 */
export async function sendersFor(
  tx: Tx,
  campaignId: string,
  opts: { sequencers?: SequencerInfo[]; stepTools?: DeclaredStep[] } = {},
): Promise<ChannelSenders[]> {
  const { steps } = await liveSteps(tx, campaignId);
  const channels: string[] = [];
  for (const s of steps) {
    const ch = stepChannel(s.kind as Parameters<typeof stepChannel>[0]);
    if (ch && ch !== 'task' && !channels.includes(ch)) channels.push(ch);
  }
  const out: ChannelSenders[] = [];
  for (const channel of channels) {
    const options: SenderOption[] = [];
    if (channel === 'email') {
      for (const q of opts.sequencers ?? []) {
        const why = sequencerUnsupportedWhy(q.title, q.supportedSteps, steps);
        options.push({
          via: 'tool',
          toolId: q.toolId,
          ...(q.providerId ? { providerId: q.providerId } : {}),
          title: q.title,
          accounts: q.accounts,
          ...(q.accountsError ? { accountsError: q.accountsError } : {}),
          supports: why === null,
          ...(why ? { why } : {}),
          suggested: false,
        });
      }
      const boxes = await tx
        .select({ id: schema.channelAccount.id, address: schema.channelAccount.address, name: schema.channelAccount.displayName })
        .from(schema.channelAccount)
        .where(eq(schema.channelAccount.status, 'active'))
        .orderBy(asc(schema.channelAccount.createdAt), asc(schema.channelAccount.id));
      for (const b of boxes) {
        options.push({ via: 'mailbox', title: b.address, accounts: [{ id: b.id, label: b.name ? `${b.name} <${b.address}>` : b.address }], supports: true, suggested: false });
      }
    } else {
      const seen = new Set<string>();
      for (const d of opts.stepTools ?? []) {
        if (stepChannel(d.kind as Parameters<typeof stepChannel>[0]) !== channel || seen.has(d.toolId)) continue;
        seen.add(d.toolId);
        const active = d.state === 'active';
        options.push({
          via: 'tool',
          toolId: d.toolId,
          title: d.toolName,
          accounts: [],
          supports: active,
          ...(active ? {} : { why: inactiveSenderWhy(d.toolName, d.state) }),
          suggested: false,
        });
      }
    }
    const able = options.filter((o) => o.supports);
    // One that has no account to send from comes last.
    const ready = able.filter((o) => o.accountsError === undefined);
    const tools = channel === 'email' ? ready.filter((o) => o.via === 'tool') : [];
    const pick = tools.find((o) => o.toolId === SUGGESTED_SEQUENCER) ?? tools[0] ?? ready[0] ?? able[0];
    if (pick) pick.suggested = true;
    out.push({ channel, options });
  }
  return out;
}

/**
 * Refuses (`invalid_input`) a launch whose sequencing-tool sender cannot run the campaign: a step
 * kind outside its `supportedSteps` (wording as `sendersFor`'s `why`), a sequencing tool named for
 * a channel other than email, or an email tool sender that is not an active sequencing provider. Mailboxes and channel tools are checked by `validateSenders`.
 */
export async function assertSendersSupport(
  tx: Tx,
  l: { campaignId: string; campaignVersion?: number; senders: unknown },
  sequencers: SequencerInfo[],
): Promise<void> {
  const parsed = z.array(Sender).safeParse(l.senders);
  if (!parsed.success) return;
  let steps: StepRow[] | null = null;
  for (const s of parsed.data) {
    if (s.via !== 'tool') continue;
    const q = findSequencer(sequencers, s);
    if (!q && s.providerId !== undefined && sequencers.some((x) => x.toolId === s.toolId)) {
      throw new ZtrError('invalid_input', `the "${s.providerId}" connection of "${s.toolId}" is not active, so it cannot send this launch's email; connect it first`, {
        fields: ['senders'],
        toolId: s.toolId,
        providerId: s.providerId,
        reason: 'sender_cannot_send_channel',
      });
    }
    if (!q) {
      // An email tool sender must be an active sequencing provider: anything else would be approved
      // and never start. (A non-email tool sender is checked against its channel's tool by `validateSenders`.)
      if (s.channel === 'email') {
        throw new ZtrError('invalid_input', `the tool "${s.toolId}" is not an active sequencing tool, so it cannot send this launch's email`, {
          fields: ['senders'],
          toolId: s.toolId,
          channel: s.channel,
          reason: 'sender_cannot_send_channel',
        });
      }
      continue;
    }
    if (s.channel !== 'email') {
      throw new ZtrError('invalid_input', `${q.title} sends email only, not ${s.channel}`, { fields: ['senders'], toolId: s.toolId, channel: s.channel });
    }
    if (s.accountIds.length === 0) {
      throw new ZtrError('invalid_input', q.accountsError ? `choose at least one ${q.title} sending account: ${q.accountsError}` : `choose at least one ${q.title} sending account`, { fields: ['senders'], toolId: s.toolId });
    }
    steps ??= (await liveSteps(tx, l.campaignId, l.campaignVersion)).steps;
    const why = sequencerUnsupportedWhy(q.title, q.supportedSteps, steps);
    if (why) throw new ZtrError('invalid_input', why, { fields: ['senders'], toolId: s.toolId, reason: 'sender_does_not_support_campaign' });
  }
}

/** The email sender of a launch when it is one of these sequencing providers, else null. */
export function sequencerSenderOf(
  senders: unknown,
  sequencers: SequencerInfo[],
): { toolId: string; providerId?: string; accountIds: string[]; info: SequencerInfo } | null {
  const parsed = z.array(Sender).safeParse(senders);
  if (!parsed.success) return null;
  const s = parsed.data.find((x) => x.channel === 'email');
  if (!s || s.via !== 'tool') return null;
  const info = findSequencer(sequencers, s);
  return info ? { toolId: s.toolId, ...(info.providerId ? { providerId: info.providerId } : {}), accountIds: s.accountIds, info } : null;
}
