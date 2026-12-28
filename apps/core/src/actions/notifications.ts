// Notification actions: where the owner is told about replies, finished launches and runs,
// spend caps, failed connections and waiting approvals. Destinations are a Telegram chat with the owner's own bot,
// an email address (sent through a connected mailbox) or a webhook. Messages carry names and counts, never a
// prospect's message text, and no approval buttons.
import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { defineAction, ZtrError, type ActionDef } from '@ztr/sdk';
import { schema } from '@ztr/db';
import { deleteCredential, putCredential } from '../credentials/broker.js';
import { assertOwnerAddress } from '../email/owner-mail.js';
import { QUEUES } from '../jobs/queues.js';
import { startEmailVerify, verifyEmailCode } from '../notifications/email.js';
import { CATEGORIES, type Category } from '../notifications/events.js';
import { destinationView, getDestination, listDestinations } from '../notifications/store.js';
import { completeTelegramPairing, startTelegramPairing, TELEGRAM_CREDENTIAL, type TelegramDeps } from '../notifications/telegram.js';
import { assertWebhookUrl, webhookCredential } from '../notifications/webhook.js';
import type { Lookup } from '../tools/fetch.js';

const CategoryEnum = z.enum(CATEGORIES as [Category, ...Category[]]);

const Hour = z.number().int().min(0).max(23);
const QuietHoursSchema = z.object({ start: Hour, end: Hour }).strict();

export const DestinationViewSchema = z.object({
  id: z.string(),
  channel: z.enum(['telegram', 'email', 'webhook']),
  address: z.record(z.string(), z.union([z.string(), z.boolean()])),
  categories: z.array(CategoryEnum),
  quietHours: QuietHoursSchema.nullable(),
  status: z.enum(['active', 'unverified', 'paused', 'locked']),
  failures: z.number().int(),
  verifiedAt: z.string().nullable(),
  pausedAt: z.string().nullable(),
  createdAt: z.string(),
});

const PairView = z.object({ code: z.string(), botUsername: z.string(), say: z.string(), expiresAt: z.string() });

export const NotificationsAddInput = z
  .object({
    channel: z.enum(['telegram', 'email', 'webhook']),
    /** Categories to send (default: all). */
    categories: z.array(CategoryEnum).min(1).optional(),
    /** Whole hours in the workspace's time zone that hold messages back (start = end: never); null is 20 to 8. */
    quietHours: QuietHoursSchema.nullable().optional(),
    /** Telegram: the bot token from @BotFather; saved as the credential `notify.telegram`. Optional once saved. */
    botToken: z.string().min(20).max(200).optional(),
    /** Email: the sign-in address of an owner of this workspace (else forbidden, not_owner_address). */
    to: z.string().email().optional(),
    /** Webhook: an https URL on a public host (a Slack incoming webhook works). */
    url: z.string().url().max(2000).optional(),
  })
  .strict()
  .superRefine((v, c) => {
    if (v.channel === 'email' && !v.to) c.addIssue({ code: 'custom', path: ['to'], message: 'an email destination needs "to"' });
    if (v.channel === 'webhook' && !v.url) c.addIssue({ code: 'custom', path: ['url'], message: 'a webhook destination needs "url"' });
  });

export const NotificationsAddOutput = z.object({
  destination: DestinationViewSchema,
  /** Telegram: send `say` to the bot from your own private chat, then call notifications.telegram.pair with the code. */
  pair: PairView.optional(),
  /** Email: a 6-digit code was queued to this address; confirm it with notifications.email.verify. */
  verify: z.object({ sentTo: z.string() }).optional(),
  /** Webhook: the signing secret for X-ZTR-Signature (hex HMAC-SHA256 of the body). Shown once, here only. */
  signingSecret: z.string().optional(),
});

const IdInput = z.object({ id: z.string().uuid() }).strict();

export interface NotificationActionDeps {
  /** Telegram Bot API (tests stub it). */
  telegram?: TelegramDeps;
  /** Webhook URL check DNS (tests stub it). */
  lookup?: Lookup;
}

/** `notifications.destinations.*`, `notifications.telegram.pair`, `notifications.email.verify`. */
export function notificationActions(deps: NotificationActionDeps = {}): ActionDef<any, any>[] {
  const tg = deps.telegram ?? {};
  const enqueueOf = (ctx: { enqueue: (q: string, p: object, o?: { startAfter?: Date }) => Promise<void> }) =>
    async (_tx: unknown, queue: string, payload: object, o?: { startAfter?: Date }) => ctx.enqueue(queue, payload, o);

  return [
    defineAction({
      id: 'notifications.destinations.list',
      version: 1,
      title: 'List notification destinations',
      description:
        'Where notifications go (Telegram chat, email address, webhook host), with the categories each receives (reply, launch, run, budget, connection, approval) and its status: active, unverified, paused (after 10 failed deliveries; notifications.destinations.test resumes it) or locked. quietHours are the hours that hold messages back at that destination (null: 20:00 to 08:00; start = end: never). Never returns a token, a URL path or a code.',
      input: z.object({}).strict(),
      output: z.object({ destinations: z.array(DestinationViewSchema) }),
      effects: ['read'],
      permissions: [],
      idempotent: true,
      async handler(ctx) {
        return { destinations: (await listDestinations(ctx.tx)).map(destinationView) };
      },
    }),

    defineAction({
      id: 'notifications.destinations.add',
      version: 1,
      title: 'Add a notification destination',
      description:
        'Adds a destination. telegram { botToken? }: your own bot (not the Telegram tool); returns a code to send to the bot as "/start <code>" from your private chat, then notifications.telegram.pair { destinationId, code }. email { to }: only the sign-in address of an owner of this workspace (anything else is forbidden, not_owner_address); a 6-digit code is emailed through a connected mailbox; confirm it with notifications.email.verify. webhook { url }: https on a public host only; returns signingSecret once. categories defaults to all. quietHours { start, end } (whole hours 0 to 23 in your time zone; start = end: never quiet; left out or null: 20:00 to 08:00) holds messages back until they end, except spending limit and connection problems.',
      input: NotificationsAddInput,
      output: NotificationsAddOutput,
      effects: ['admin'],
      permissions: ['policy:manage'],
      idempotent: false,
      mcp: 'listed',
      async handler(ctx, input) {
        const now = ctx.now();
        const categories = input.categories ?? [...CATEGORIES];
        const quietHours = input.quietHours ?? null;
        const id = randomUUID();
        if (input.channel === 'webhook') {
          const url = await assertWebhookUrl(input.url!, deps.lookup ? { lookup: deps.lookup } : {});
          const signingSecret = randomBytes(32).toString('hex');
          const ref = webhookCredential(id);
          await putCredential(ctx.tx, { name: ref, kind: 'api_key', value: { url: url.toString(), secret: signingSecret } });
          const [row] = await ctx.tx
            .insert(schema.notificationDestination)
            .values({ id, workspaceId: ctx.workspaceId, channel: 'webhook', address: { host: url.hostname }, secretRef: ref, categories, quietHours, verifiedAt: now })
            .returning();
          return { destination: destinationView(row!), signingSecret };
        }
        if (input.channel === 'email') {
          // The same rule as at every send: nobody saves a destination that can never work.
          const to = (await assertOwnerAddress(ctx.tx, ctx.workspaceId, input.to!)).toLowerCase();
          await ctx.tx.insert(schema.notificationDestination).values({ id, workspaceId: ctx.workspaceId, channel: 'email', address: { to }, categories, quietHours });
          await startEmailVerify(ctx.tx, id, now, enqueueOf(ctx));
          return { destination: destinationView((await getDestination(ctx.tx, id))!), verify: { sentTo: to } };
        }
        if (input.botToken) await putCredential(ctx.tx, { name: TELEGRAM_CREDENTIAL, kind: 'api_key', value: input.botToken.trim() });
        await ctx.tx.insert(schema.notificationDestination).values({ id, workspaceId: ctx.workspaceId, channel: 'telegram', address: {}, categories, quietHours });
        const pair = await startTelegramPairing(ctx.tx, tg, id, now);
        return { destination: destinationView((await getDestination(ctx.tx, id))!), pair };
      },
    }),

    defineAction({
      id: 'notifications.destinations.remove',
      version: 1,
      title: 'Remove a notification destination',
      description: 'Removes a destination and its pending deliveries (a webhook also loses its stored URL and secret). The Telegram bot token stays.',
      input: IdInput,
      output: z.object({ removed: z.boolean() }),
      effects: ['admin'],
      permissions: ['policy:manage'],
      idempotent: true,
      mcp: 'listed',
      async handler(ctx, input) {
        const d = await getDestination(ctx.tx, input.id, true);
        if (!d) return { removed: false };
        await ctx.tx.delete(schema.notificationDestination).where(eq(schema.notificationDestination.id, d.id));
        if (d.secretRef) await deleteCredential(ctx.tx, d.secretRef);
        return { removed: true };
      },
    }),

    defineAction({
      id: 'notifications.destinations.test',
      version: 1,
      title: 'Send a test notification',
      description:
        'Queues one test message to a verified destination; the delivery worker sends it. A success also resumes a destination paused after failed deliveries.',
      input: IdInput,
      output: z.object({ deliveryId: z.string(), queued: z.boolean() }),
      effects: ['admin'],
      permissions: ['policy:manage'],
      idempotent: false,
      mcp: 'listed',
      async handler(ctx, input) {
        const d = await getDestination(ctx.tx, input.id);
        if (!d) throw new ZtrError('not_found', 'no notification destination with that id');
        if (!d.verifiedAt) throw new ZtrError('invalid_input', 'the destination is not verified yet');
        const [row] = await ctx.tx
          .insert(schema.notificationDelivery)
          .values({
            workspaceId: ctx.workspaceId,
            destinationId: d.id,
            eventId: randomUUID(),
            kind: 'test',
            category: 'connection',
            title: 'Test notification',
            body: 'Notifications from ProjectZTR reach you here.',
          })
          .returning({ id: schema.notificationDelivery.id });
        await ctx.enqueue(QUEUES.notifyDeliver, { workspaceId: ctx.workspaceId, deliveryId: row!.id });
        return { deliveryId: row!.id, queued: true };
      },
    }),

    defineAction({
      id: 'notifications.telegram.pair',
      version: 1,
      title: 'Pair the Telegram notification bot',
      description:
        'Without code: a new pairing code (valid 10 minutes) and what to send the bot ("/start <code>"). With code: reads the bot\'s updates and accepts only a private chat that sent that code; that chat then receives notifications.',
      input: z.object({ destinationId: z.string().uuid(), code: z.string().min(4).max(32).optional() }).strict(),
      output: z.object({ verified: z.boolean(), pair: PairView.optional() }),
      effects: ['admin'],
      permissions: ['policy:manage'],
      idempotent: false,
      mcp: 'listed',
      async handler(ctx, input) {
        if (input.code === undefined) return { verified: false, pair: await startTelegramPairing(ctx.tx, tg, input.destinationId, ctx.now()) };
        return completeTelegramPairing(ctx.tx, tg, input.destinationId, input.code, ctx.now());
      },
    }),

    defineAction({
      id: 'notifications.email.verify',
      version: 1,
      title: 'Verify a notification email address',
      description: 'Confirms the 6-digit code emailed to the address. Five wrong codes lock the destination: remove it and add it again for a new code.',
      input: z.object({ destinationId: z.string().uuid(), code: z.string().regex(/^\d{6}$/) }).strict(),
      output: z.object({ verified: z.boolean(), triesLeft: z.number().int(), locked: z.boolean() }),
      effects: ['admin'],
      permissions: ['policy:manage'],
      idempotent: false,
      mcp: 'listed',
      async handler(ctx, input) {
        return verifyEmailCode(ctx.tx, input.destinationId, input.code, ctx.now());
      },
    }),
  ];
}
