import { z } from 'zod';
import { defineAction, type ActionDef } from '@ztr/sdk';
import { handMessage, recordHandSent } from '../outreach/hand.js';

export const HandMessageInput = z.object({ personId: z.uuid(), campaignId: z.uuid().optional() }).strict();
export const HandMessageOutput = z.object({
  allowed: z.boolean(),
  /** The rendered message; absent when `allowed` is false. */
  text: z.string().optional(),
  subject: z.string().optional(),
  /** Why there is no message, in one plain sentence. */
  plain: z.string().optional(),
});
export const HandSentInput = z
  .object({ personId: z.uuid(), campaignId: z.uuid().optional(), outcome: z.enum(['sent', 'replied', 'no_reply']).optional() })
  .strict();
export const HandSentOutput = z.object({
  /** False when the same entry was already in the history. */
  recorded: z.boolean(),
});

/** `outreach.hand.message` and `outreach.hand.sent`: a person sends the message themselves, ZTR sends nothing. */
export function handActions(): ActionDef<any, any>[] {
  return [
    defineAction({
      id: 'outreach.hand.message',
      version: 1,
      title: 'Message to send by hand',
      description:
        "The first email of a campaign, filled in for one person, for the user to send themselves: { personId, campaignId? } (default: the newest draft or live campaign). When there is no message to give (the person is on the do-not-contact list, their first name is missing, or this app sent them this message itself, may have, or is about to), allowed is false and plain says why. Sends nothing, and does not count toward a mailbox's daily limit.",
      input: HandMessageInput,
      output: HandMessageOutput,
      effects: ['read'],
      permissions: ['people:read', 'journeys:read'],
      idempotent: true,
      handler: (ctx, input) => handMessage(ctx, input),
    }),
    defineAction({
      id: 'outreach.hand.sent',
      version: 1,
      title: 'Record a message sent by hand',
      description:
        "Records in a person's history that the user wrote to them by hand: { personId, campaignId?, outcome? } with outcome sent (default), replied or no_reply. replied also stops every campaign that still writes to this person, as a reply in the inbox does. The same call twice records it once (recorded is then false). Sends nothing, records no permission and does not count toward a mailbox's daily limit.",
      input: HandSentInput,
      output: HandSentOutput,
      effects: ['write'],
      permissions: ['people:write'],
      idempotent: true,
      handler: (ctx, input) => recordHandSent(ctx, input),
    }),
  ];
}
