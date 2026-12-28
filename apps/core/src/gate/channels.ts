// Outbound channels and the fixed channel → contact-point mapping. The gate,
// the permission ledger, the suppression list and the dispatcher all read the channel from here.
import { ZtrError } from '@ztr/sdk';
import { schema } from '@ztr/db';
import type { SendingTool } from './sending-rules.js';

/**
 * Every channel a message can go out on. The list lives with the DB schema (`OUTBOUND_CHANNELS`),
 * whose CHECK constraints (migration 0014) keep `permission_event.channel` and
 * `suppression.channel` to these values.
 */
export const CHANNELS = schema.OUTBOUND_CHANNELS;
export type Channel = (typeof CHANNELS)[number];
export type NonEmailChannel = Exclude<Channel, 'email'>;

/** The tool whose `message.send@1` transport sends each non-email channel. Fixed: never "the first active provider". */
export const CHANNEL_TOOL: Readonly<Record<NonEmailChannel, SendingTool>> = {
  whatsapp: 'whatsapp',
  telegram: 'telegram',
  voice: 'voice',
  linkedin: 'linkedin-outreach',
};

/** The tool that sends on `channel` when the caller names none; the workspace's own mailbox is `email`. */
export function toolOfChannel(channel: Channel): SendingTool {
  return channel === 'email' ? 'email' : CHANNEL_TOOL[channel];
}

export type ContactPointKind = 'email' | 'phone' | 'platform_id';

/** What contact point a channel sends to: its kind, and for `platform_id` the platform name. */
export interface ChannelContact {
  kind: ContactPointKind;
  platform: string | null;
}

export const CHANNEL_CONTACT: Readonly<Record<Channel, ChannelContact>> = {
  email: { kind: 'email', platform: null },
  whatsapp: { kind: 'phone', platform: null },
  voice: { kind: 'phone', platform: null },
  telegram: { kind: 'platform_id', platform: 'telegram' },
  linkedin: { kind: 'platform_id', platform: 'linkedin' },
};

export function isChannel(v: unknown): v is Channel {
  return typeof v === 'string' && (CHANNELS as readonly string[]).includes(v);
}

/** Refuses anything that is not one of the five channels with `invalid_input`. */
export function assertChannel(v: unknown): Channel {
  if (!isChannel(v)) throw new ZtrError('invalid_input', `unsupported channel "${String(v)}"`, { fields: ['channel'] });
  return v;
}

/** True when a contact point (kind, platform) is what `channel` sends to. */
export function contactMatchesChannel(cp: { kind: string; platform: string | null }, channel: Channel): boolean {
  const want = CHANNEL_CONTACT[channel];
  if (cp.kind !== want.kind) return false;
  return want.kind === 'platform_id' ? cp.platform === want.platform : true;
}

/** Plain description of the contact point a channel needs, e.g. `a phone contact point`. */
export function describeChannelContact(channel: Channel): string {
  const want = CHANNEL_CONTACT[channel];
  if (want.kind === 'email') return 'an email contact point';
  if (want.kind === 'phone') return 'a phone contact point';
  return `a platform_id contact point with platform "${want.platform}"`;
}

/** The `invalid_input` error for a contact point that does not fit `channel` (email wording unchanged). */
export function wrongContactPoint(channel: Channel): ZtrError {
  return new ZtrError('invalid_input', `channel "${channel}" needs ${describeChannelContact(channel)}`, {
    fields: ['contactPointId'],
  });
}
