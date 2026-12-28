'use client';

import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { ActionMap } from '@ztr/client';
import { Skeleton } from '@/components/ui/skeleton';
import { PanelError } from '@/components/renderer/format';
import { SecretField } from '@/components/credentials/secret-field';
import { AiKeyForm, MODEL_RETIRED } from '@/components/ai/ai-key-form';
import { api } from '@/lib/ztr/api';
import { useSavedCredential } from '@/lib/ztr/credentials';
import { can } from '@/lib/ztr/permissions';
import { actionKey, useAction } from '@/lib/ztr/query';
import { useSession } from '@/providers/auth-provider';
import { errorText, formatDate, money, newKey } from '../../components/util';

/** The workspace AI key's credential name (core `AI_CREDENTIAL`). */
const AI_CREDENTIAL = 'ai.default';
const AI_FIELDS = [{ name: 'api_key', label: 'API key', required: true, secret: true }];

/** A price per million tokens: "$2", "$0.10". */
const dollars = (n: number) => (Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`);

/** A limit in as few digits as it has: "$10", "$12.50". */
const limitText = (micros: number) => dollars(micros / 1_000_000);

/** What was spent: money, and beside it what a provider's plan credits paid, when there is any. */
function Spent({ label, spent, testId }: { label: string; spent: { costMicros: number; creditsMicros: number }; testId: string }) {
  return (
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-lg font-semibold" data-testid={testId}>
        {money(spent.costMicros)}
      </dd>
      {spent.creditsMicros > 0 ? <dd className="text-xs text-muted-foreground">and {money(spent.creditsMicros)} in plan credits</dd> : null}
    </div>
  );
}

/**
 * Whether the provider, asked with the saved key, no longer has the saved model. Only somebody who may
 * manage keys can ask. A provider that does not answer or refuses says nothing about the model, so that
 * is not an error here.
 */
function useModelRetired(current: ActionMap['ai.status']['output'] | undefined): boolean {
  const { role } = useSession();
  const input = { provider: current?.vendor ?? '', ...(current?.baseUrl ? { baseUrl: current.baseUrl } : {}) };
  const models = useQuery({
    // The model is in the key: the answer is about the one that was saved when the provider was asked.
    queryKey: [...actionKey('ai.models', input), current?.model ?? null],
    queryFn: () => api.run('ai.models', input).catch(() => null),
    enabled: !!current?.configured && !!current.vendor && can(role, 'credentials:manage'),
    // The provider's own server is asked each time, so not on every return to the window.
    staleTime: 5 * 60_000,
  });
  return models.data?.savedModelGone === true;
}

/**
 * The optional AI inside the app (drafts, replies, setup questions): provider, model and key, and
 * what the workspace spent on every tool, this AI included. Not needed to use ProjectZTR through your own AI assistant.
 */
export function InAppAi() {
  const status = useAction('ai.status', {});
  const usage = useAction('usage.summary', {});
  const current = status.data;
  const qc = useQueryClient();
  const { saved } = useSavedCredential(AI_CREDENTIAL);
  const retired = useModelRetired(current);

  async function removeKey() {
    try {
      await api.run('credentials.delete', { name: AI_CREDENTIAL }, { idempotencyKey: newKey() });
      toast.success('AI key removed');
    } catch (e) {
      toast.error(errorText(e));
    }
    await qc.invalidateQueries({ queryKey: ['action'] });
  }

  return (
    <div className="flex flex-col gap-5" data-testid="in-app-ai">
      <p className="text-sm text-secondary-foreground">
        Optional. Only needed for AI that runs inside the app (drafts, replies, setup questions, tools that run on AI). Your own AI assistant
        connected under AI assistant does not need it. You pay the provider for what it uses.
      </p>
      {status.error ? <PanelError error={status.error} title="Couldn't load the AI status" /> : null}
      {current?.configured ? (
        <div className="flex flex-col gap-1 text-sm text-secondary-foreground">
          <p data-testid="ai-current">
            Using {current.vendorName ?? current.provider}
            {current.model ? ` · ${current.model}` : ''}
            {current.checkedAt ? ` · checked ${formatDate(current.checkedAt)}` : ''}.
          </p>
          {retired ? (
            <p className="text-destructive" role="status">
              {MODEL_RETIRED}
            </p>
          ) : null}
          {current.price ? (
            <p data-testid="ai-price">
              Counted at {dollars(current.price.inputPerMTok)} in, {dollars(current.price.outputPerMTok)} out per million tokens
              {current.price.estimated ? ', estimated' : ''}.
            </p>
          ) : null}
        </div>
      ) : null}
      {current ? (
        <SecretField
          fields={AI_FIELDS}
          saved={current.configured}
          hint={saved?.hint}
          status={current.status ?? 'unchecked'}
          onSave={async () => null}
          onRemove={removeKey}
          removeText="The AI key is deleted. AI drafting and tools that run on it stop until a new key is saved."
          renderForm={(done, cancel) => (
            <AiKeyForm currentVendor={current.vendor} currentModel={current.model} currentBaseUrl={current.baseUrl} onSaved={done} onCancel={cancel} />
          )}
        />
      ) : status.isPending ? (
        <Skeleton className="h-20 w-full" />
      ) : null}
      <section className="flex flex-col gap-3" aria-label="Spent in this workspace">
        <h3 className="text-sm font-medium text-mono">Spent in this workspace</h3>
        <p className="text-sm text-secondary-foreground">
          All paid tools and the in-app AI together. The spending limit is under{' '}
          <Link href="/settings/sending" className="text-primary-accent hover:underline">
            Sending &amp; approvals
          </Link>
          .
        </p>
        {usage.isLoading ? <Skeleton className="h-16 w-full" /> : null}
        {usage.error ? <PanelError error={usage.error} title="Couldn't load usage" /> : null}
        {usage.data ? (
          <>
            <dl className="grid gap-4 text-sm sm:grid-cols-2">
              <Spent label="Spent today" spent={usage.data.day} testId="usage-day" />
              <Spent label="Spent this month" spent={usage.data.month} testId="usage-month" />
            </dl>
            <p className="text-sm text-secondary-foreground" data-testid="usage-limit">
              {usage.data.spendingLimit.enabled
                ? `Limit: ${limitText(usage.data.spendingLimit.perDayMicros)} a day, ${limitText(usage.data.spendingLimit.perMonthMicros)} a month.`
                : 'No spending limit is on.'}
            </p>
          </>
        ) : null}
      </section>
    </div>
  );
}
