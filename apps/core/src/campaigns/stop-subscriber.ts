// A reply, a booking or a payment on any channel stops that person's outreach.
//
// Core email replies and `sequence.record_reply` call `stopOutreachFor` directly, in their own
// transaction. Channel tools report theirs as events, which this subscriber turns into the same
// stop: `whatsapp.message.received` and `telegram.message.received` (a reply), `booking.booked`
// and `payments.paid` (the goal was reached). Each carries `personId` (null when the sender is
// unknown: then nothing stops). `outreach.stopped` then asks the sequencing provider that holds a
// delegated enrollment to stop it (`sequence.run@1` `removeProspect`, idempotent), once per stop.
import type { ProviderCtx, SequenceRun } from '@ztr/sdk';
import type { Tx } from '@ztr/db';
import { subscribe } from '../jobs/outbox-relay.js';
import { emitEvent } from '../registry/events.js';
import { redact } from '../credentials/redact.js';
import { openProviderCall } from '../dispatch/channel.js';
import { activeProviders, type RouterDeps } from '../tools/router.js';
import { OUTREACH_STOPPED, stopOutreachFor, type DelegatedStop, type StopReason } from './enrollment.js';

/** Tool events that stop outreach, and why (event names as the tools emit them, `tools/<id>/src/flow.ts`). */
export const STOP_EVENTS: Readonly<Record<string, StopReason>> = {
  'whatsapp.message.received': 'reply',
  'telegram.message.received': 'reply',
  'booking.booked': 'booked',
  'payments.paid': 'paid',
};

/** Asks the provider that holds a delegated enrollment to stop it. Throws when it cannot. */
export type DelegatedStopper = (tx: Tx, workspaceId: string, stop: DelegatedStop) => Promise<void>;

const SEQUENCE_CAPABILITY = 'sequence.run@1';

/**
 * The app's stopper: `removeProspect` on the enrollment's sequencing tool's active `sequence.run@1`
 * providers. A delegated enrollment records the tool, not the provider, so a tool with several
 * sequencing connections (`sequencers`: Instantly, Smartlead, lemlist) is asked on each; only the
 * provider that created the campaign acts (the others answer `not_found` with reason `not_owner`).
 * Throws when none did, so `enrollment.provider_stop_failed` is recorded.
 */
export function toolSequenceStopper(deps: RouterDeps): DelegatedStopper {
  return async (tx, workspaceId, stop) => {
    const providers = (await activeProviders(deps, tx, SEQUENCE_CAPABILITY)).filter((x) => x.toolId === stop.toolId);
    if (providers.length === 0) throw new Error(`the ${stop.toolId} tool is not active, so its sequence cannot be stopped`);
    const attempts: (() => Promise<void>)[] = [];
    for (const p of providers) {
      const impl = (p.impl.capabilities as Record<string, unknown>)[SEQUENCE_CAPABILITY] as Pick<SequenceRun, 'removeProspect'> | undefined;
      if (!impl || typeof impl.removeProspect !== 'function') continue;
      attempts.push(async () => {
        const call = openProviderCall(tx, workspaceId, p);
        try {
          await impl.removeProspect(call.ctx as ProviderCtx, stop.upstreamCampaignId, stop.externalRef);
        } finally {
          await call.settle();
        }
      });
    }
    await removeAtOwner(stop.toolId, attempts);
  };
}

/**
 * Runs one removal per provider of a tool and decides the outcome: an error other than
 * `not_owner` fails the stop; a stop that no provider made (every one answered `not_owner`, so
 * the owning provider is not active now, or none has the capability) fails too.
 */
export async function removeAtOwner(toolId: string, attempts: (() => Promise<void>)[]): Promise<void> {
  let failure: unknown = null;
  let reached = 0;
  let notOwner = 0;
  for (const attempt of attempts) {
    try {
      await attempt();
      reached++;
    } catch (err) {
      // Another provider of the tool created this campaign: not a failure, but not a stop either.
      // (Read by shape: a tool bundles its own copy of the SDK's error class.)
      if ((err as { details?: { reason?: unknown } } | null)?.details?.reason === 'not_owner') notOwner++;
      else failure ??= err;
    }
  }
  if (failure) throw failure;
  if (reached === 0 && notOwner > 0) {
    // The owning provider is not active now: nothing was stopped (the tool's own stop job retries).
    throw new Error(`no active provider of the ${toolId} tool owns this campaign, so the person was not removed there yet`);
  }
  if (reached === 0) throw new Error(`the ${toolId} tool has no ${SEQUENCE_CAPABILITY}`);
}

export interface StopSubscriberOpts {
  /** Without one (no tool runtime), the provider stop is recorded as pending, never skipped silently. */
  stopDelegated?: DelegatedStopper;
}

/** Subscribes the stop handlers. Returns an unsubscribe function. */
export function registerStopSubscribers(opts: StopSubscriberOpts = {}): () => void {
  const offs = Object.entries(STOP_EVENTS).map(([topic, reason]) =>
    subscribe(topic, async (tx, event) => {
      const personId = (event.payload as { personId?: unknown } | null)?.personId;
      if (typeof personId !== 'string' || personId === '') return;
      await stopOutreachFor(tx, personId, reason, { workspaceId: event.workspaceId, evidence: { event: topic } });
    }),
  );
  offs.push(
    subscribe(OUTREACH_STOPPED, async (tx, event) => {
      const delegated = ((event.payload as { delegated?: unknown } | null)?.delegated ?? []) as DelegatedStop[];
      for (const stop of Array.isArray(delegated) ? delegated : []) {
        let error: string | null = null;
        if (!opts.stopDelegated) error = 'no tool runtime to reach the sequencing provider';
        else {
          try {
            await opts.stopDelegated(tx, event.workspaceId, stop);
          } catch (err) {
            error = String(redact(err instanceof Error ? err.message : String(err)));
          }
        }
        await emitEvent(tx, event.workspaceId, {
          type: error ? 'enrollment.provider_stop_failed' : 'enrollment.provider_stopped',
          actor: 'system:outreach',
          entityType: 'enrollment',
          entityId: stop.enrollmentId,
          payload: { ...stop, ...(error ? { error } : {}) },
        });
      }
    }),
  );
  return () => offs.forEach((off) => off());
}
