'use client';

import { createContext, useContext, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useQueries } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Alert, AlertContent, AlertIcon, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Info } from 'pulsoicon-react';
import { PanelError } from '@/components/renderer/format';
import { api } from '@/lib/ztr/api';
import { actionKey, useAction, useRunAction } from '@/lib/ztr/query';
import { can, OWNER_OR_ADMIN_TEXT } from '@/lib/ztr/permissions';
import { useSession } from '@/providers/auth-provider';
import { errorText, money, newKey } from '../components/util';
import {
  ALWAYS_RULES,
  DEAREST_SEARCH_USD,
  MODE_TEXT,
  SENDING_TOOLS,
  dollarsToMicros,
  microsToDollars,
  peopleText,
  refusedField,
  sendingRuleText,
  type ApprovalMode,
  type Limits,
  type Policy,
} from './components/rules';

type Errors = Record<string, string | undefined>;

/**
 * True when the signed-in person may not change these rules (`policy:manage`, owners and admins):
 * every field is shown, locked, with no Save button. The server refuses such saves anyway.
 */
const ReadOnly = createContext(false);

/** Locks every control inside it while the page is read-only (a disabled fieldset). */
function Locked({ children, className }: { children: ReactNode; className?: string }) {
  const readOnly = useContext(ReadOnly);
  return (
    <fieldset disabled={readOnly} className={`m-0 min-w-0 border-0 p-0 ${className ?? ''}`}>
      {children}
    </fieldset>
  );
}

/** The form's Save button, left out while the page is read-only. */
function SaveRow({ children }: { children: ReactNode }) {
  return useContext(ReadOnly) ? null : <div>{children}</div>;
}

/** A labelled field with its own error line (server refusals land here too). */
function Field({ id, label, error, hint, children }: { id: string; label: string; error?: string | undefined; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && !error ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** Puts a refusal next to the field it names (or `fallback`), else a toast. */
function placeError(e: unknown, map: Record<string, string>, fallback: string, set: (f: Errors) => void) {
  const f = refusedField(e);
  const key = (f && map[f]) ?? fallback;
  set({ [key]: errorText(e) });
}

/** "Left today $8.00, this month $40.00.", and that nothing paid runs any more when one of them is used up. */
const leftText = ({ dayMicros, monthMicros }: NonNullable<Limits['remaining']>) =>
  `Left today ${money(dayMicros)}, this month ${money(monthMicros)}.${dayMicros === 0 || monthMicros === 0 ? ' The limit is reached: ZTR refuses paid calls.' : ''}`;

/** What was spent, limit or no limit: with nothing left, only this says by how much. Core tells it owners and admins only. */
function SpentSoFar() {
  const usage = useAction('usage.summary', {}, { enabled: !useContext(ReadOnly) });
  const text = usage.data
    ? `Spent today ${money(usage.data.day.costMicros)}, this month ${money(usage.data.month.costMicros)}.`
    : usage.isError
      ? 'What was spent could not be loaded.'
      : null;
  return text ? (
    <p className="text-sm text-secondary-foreground" data-testid="spending-spent">
      {text}
    </p>
  ) : null;
}

/** One rule: what holds now, then where it is changed. */
function RuleRow({ children, change }: { children: ReactNode; change?: ReactNode }) {
  return (
    <li className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-baseline sm:justify-between sm:gap-6">
      <span className="min-w-0 break-words text-secondary-foreground">{children}</span>
      {change ? <span className="shrink-0 text-muted-foreground">{change}</span> : null}
    </li>
  );
}

/** Leads to the form of a rule on this page. Read-only, it does not promise a change. */
function FormLink({ to, name }: { to: string; name: string }) {
  const text = useContext(ReadOnly) ? 'See it below' : 'Change it below';
  return (
    <a href={`#${to}`} aria-label={`${text}: ${name}`} className="text-primary-accent underline">
      {text}
    </a>
  );
}

/** One row for each connected sending tool. A rule that cannot be read leaves out only its own values. */
function SendingToolRows() {
  const readOnly = useContext(ReadOnly);
  const tools = useAction('tools.list', {});
  const mailboxes = useAction('mailboxes.list', {});
  const connected = SENDING_TOOLS.flatMap((id) => {
    const tool = tools.data?.modules.find((m) => m.id === id);
    const on = id === 'email' ? mailboxes.data?.mailboxes.some((m) => m.status === 'active') : tool?.state === 'active';
    return on ? [{ id, name: tool?.name ?? (id === 'email' ? 'Email' : id) }] : [];
  });
  const rules = useQueries({
    queries: connected.map(({ id }) => ({
      queryKey: actionKey('tools.sending_rules.get', { id }),
      queryFn: () => api.run('tools.sending_rules.get', { id }),
    })),
  });
  return (
    <>
      {connected.map(({ id, name }, i) => {
        const rule = rules[i];
        return (
          <RuleRow key={id} change={readOnly ? null : 'Ask your assistant (MCP)'}>
            {rule?.data ? `${name}: ${sendingRuleText(rule.data)}` : rule?.isError ? `${name}: its hours and message limit could not be loaded` : `${name}: loading…`}
          </RuleRow>
        );
      })}
      {tools.isError || mailboxes.isError ? <RuleRow>Some of your sending tools could not be loaded.</RuleRow> : null}
    </>
  );
}

/** The rules that count now, one row each, then the ones that always hold. */
function RulesNow({ limits }: { limits: Limits }) {
  const { spendingLimit: spending, remaining } = limits;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Your rules now</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-5 text-sm">
        <p className="text-muted-foreground">These rules are saved in ZTR. The app and your assistant see the same ones.</p>
        <ul className="flex flex-col divide-y divide-border" data-testid="rules-summary">
          <RuleRow change={<FormLink to="approvals" name="when your assistant asks" />}>{MODE_TEXT[limits.approvalMode].rule}</RuleRow>
          <RuleRow change={<FormLink to="approvals" name="people per launch" />}>{peopleText(limits)}</RuleRow>
          <RuleRow change={<FormLink to="spending" name="spending limit" />}>
            {spending.enabled
              ? `Spending: at most ${money(spending.perDayMicros)} a day and ${money(spending.perMonthMicros)} a month (UTC).${remaining ? ` ${leftText(remaining)}` : ''}`
              : 'No spending limit is on. ZTR does not stop paid calls.'}
          </RuleRow>
          <SendingToolRows />
        </ul>
        <div className="flex flex-col gap-1.5">
          <h3 className="text-sm font-medium text-mono">Always on</h3>
          <ul className="flex list-disc flex-col gap-1 ps-5 text-secondary-foreground" data-testid="always-rules">
            {ALWAYS_RULES.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </div>
      </CardContent>
    </Card>
  );
}

function ApprovalsForm({ limits }: { limits: Limits }) {
  const update = useRunAction('limits.update');
  const [mode, setMode] = useState<ApprovalMode>(limits.approvalMode);
  const [chat, setChat] = useState(limits.chatApprovals);
  const [recipients, setRecipients] = useState(String(limits.maxRecipients));
  const [errors, setErrors] = useState<Errors>({});
  useEffect(() => {
    setMode(limits.approvalMode);
    setChat(limits.chatApprovals);
    setRecipients(String(limits.maxRecipients));
  }, [limits.approvalMode, limits.chatApprovals, limits.maxRecipients]);

  function save(e: FormEvent) {
    e.preventDefault();
    const r = /^\d{1,6}$/.test(recipients) && Number(recipients) <= 100_000 ? Number(recipients) : null;
    if (r === null) {
      setErrors({ recipients: 'Use a whole number from 0 to 100000.' });
      return;
    }
    setErrors({});
    update.mutate(
      { input: { approvalMode: mode, chatApprovals: chat, maxRecipients: r }, idempotencyKey: newKey() },
      {
        onSuccess: () => toast.success('Approvals saved'),
        onError: (err) => placeError(err, { approvalMode: 'mode', chatApprovals: 'chat', maxRecipients: 'recipients' }, 'mode', setErrors),
      },
    );
  }

  return (
    <Card id="approvals" className="scroll-mt-20">
      <CardHeader>
        <CardTitle>Approvals</CardTitle>
      </CardHeader>
      <CardContent>
        <form onSubmit={save} aria-label="Approvals" noValidate>
          <Locked className="flex max-w-xl flex-col gap-4">
          <Field id="approval-mode" label="When your assistant needs your OK" error={errors.mode} hint={MODE_TEXT[mode].rule}>
            <Select value={mode} onValueChange={(v) => setMode(v as ApprovalMode)}>
              <SelectTrigger id="approval-mode" aria-invalid={errors.mode ? true : undefined}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(MODE_TEXT) as ApprovalMode[]).map((m) => (
                  <SelectItem key={m} value={m}>
                    {MODE_TEXT[m].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-3">
              <Switch id="chat-approvals" checked={chat} onCheckedChange={setChat} />
              <Label htmlFor="chat-approvals">Let me approve in my assistant’s chat</Label>
            </div>
            <p className="text-xs text-muted-foreground">Off: approvals are decided only here, in the web app.</p>
            {errors.chat ? (
              <p role="alert" className="text-xs text-destructive">
                {errors.chat}
              </p>
            ) : null}
          </div>
          <Field id="cap-recipients" label="People per launch without asking" error={errors.recipients}>
            <Input
              id="cap-recipients"
              inputMode="numeric"
              value={recipients}
              aria-invalid={errors.recipients ? true : undefined}
              onChange={(e) => setRecipients(e.target.value.replace(/\D/g, ''))}
            />
          </Field>
            <SaveRow>
              <Button type="submit" variant="primary" disabled={update.isPending}>
                Save approvals
              </Button>
            </SaveRow>
          </Locked>
        </form>
      </CardContent>
    </Card>
  );
}

function SpendingForm({ limits }: { limits: Limits }) {
  const update = useRunAction('limits.update');
  const stored = limits.spendingLimit;
  const [enabled, setEnabled] = useState(stored.enabled);
  const [day, setDay] = useState(microsToDollars(stored.perDayMicros));
  const [month, setMonth] = useState(microsToDollars(stored.perMonthMicros));
  const [errors, setErrors] = useState<Errors>({});
  useEffect(() => {
    setEnabled(stored.enabled);
    setDay(microsToDollars(stored.perDayMicros));
    setMonth(microsToDollars(stored.perMonthMicros));
  }, [stored.enabled, stored.perDayMicros, stored.perMonthMicros]);

  function save(e: FormEvent) {
    e.preventDefault();
    // Switched off, the amounts are out of sight: what is stored stays.
    const d = enabled ? dollarsToMicros(day) : stored.perDayMicros;
    const m = enabled ? dollarsToMicros(month) : stored.perMonthMicros;
    const next: Errors = {};
    if (d === null) next.day = 'Use an amount in dollars, such as 10 or 12.50.';
    if (m === null) next.month = 'Use an amount in dollars, such as 50.';
    if (enabled && d !== null && m !== null && d > m) next.day = 'The daily limit cannot be more than the monthly limit.';
    setErrors(next);
    if (Object.keys(next).length > 0 || d === null || m === null) return;
    update.mutate(
      { input: { spendingLimit: { enabled, perDayMicros: d, perMonthMicros: m } }, idempotencyKey: newKey() },
      {
        onSuccess: () => toast.success('Spending limit saved'),
        onError: (err) =>
          placeError(
            err,
            enabled ? { 'spendingLimit.enabled': 'enabled', 'spendingLimit.perDayMicros': 'day', 'spendingLimit.perMonthMicros': 'month' } : {},
            'enabled',
            setErrors,
          ),
      },
    );
  }

  return (
    <form onSubmit={save} aria-label="Spending limit" noValidate>
      <Locked className="flex max-w-xl flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-3">
            <Switch id="spending-limit" checked={enabled} onCheckedChange={setEnabled} aria-describedby="spending-limit-hint" />
            <Label htmlFor="spending-limit">Spending limit</Label>
          </div>
          <p id="spending-limit-hint" className="text-xs text-muted-foreground">
            Off: ZTR does not stop paid calls. Counts real money, not credits. A provider’s own renewals are not counted.
          </p>
          {errors.enabled ? (
            <p role="alert" className="text-xs text-destructive">
              {errors.enabled}
            </p>
          ) : null}
        </div>
        <SpentSoFar />
        {enabled ? (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field id="cap-day" label="Most per day (USD)" error={errors.day}>
                <Input id="cap-day" inputMode="decimal" value={day} aria-invalid={errors.day ? true : undefined} onChange={(e) => setDay(e.target.value)} />
              </Field>
              <Field id="cap-month" label="Most per month (USD)" error={errors.month}>
                <Input id="cap-month" inputMode="decimal" value={month} aria-invalid={errors.month ? true : undefined} onChange={(e) => setMonth(e.target.value)} />
              </Field>
            </div>
            {limits.remaining ? (
              <p className="text-sm text-secondary-foreground" data-testid="spending-left">
                {leftText(limits.remaining)}
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">
              Days and months are counted in UTC. A paid search or launch that would go over the limit is refused.
            </p>
          </>
        ) : (
          <p className="text-sm text-secondary-foreground" data-testid="spending-off">
            {limits.approvalMode === 'ask_every'
              ? 'You are still asked about each paid search.'
              : 'Your assistant can then run paid searches without asking you.'}
            {` One search can cost up to $${DEAREST_SEARCH_USD}, or more if you raised a tool’s own cost limit.`}
          </p>
        )}
        <SaveRow>
          <Button type="submit" variant="outline" disabled={update.isPending}>
            Save spending limit
          </Button>
        </SaveRow>
      </Locked>
    </form>
  );
}

function AssistantPermissions({ policy }: { policy: Policy }) {
  const update = useRunAction('policy.settings.update');
  const [secretEntry, setSecretEntry] = useState(policy.secretEntry);
  useEffect(() => {
    setSecretEntry(policy.secretEntry);
  }, [policy.secretEntry]);
  const onError = (e: unknown) => toast.error(errorText(e));

  return (
    <Locked className="flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <Switch
          id="assistant-keys"
          checked={secretEntry === 'direct'}
          disabled={update.isPending}
          onCheckedChange={(on) => {
            const before = secretEntry;
            const next = on ? 'direct' : 'secure_link';
            setSecretEntry(next);
            update.mutate({ input: { secretEntry: next }, idempotencyKey: newKey() }, { onError: (e) => (setSecretEntry(before), onError(e)) });
          }}
        />
        <Label htmlFor="assistant-keys">Let a connected assistant save API keys</Label>
      </div>
      <p className="text-sm text-secondary-foreground">
        On: when you give your assistant a key in its chat, it can connect the tool for you. The key is stored encrypted and no assistant can
        read it back. Off: only a person enters keys, here or through a one-time link the assistant hands you.
      </p>
    </Locked>
  );
}

/**
 * Settings → Sending & approvals: the rules that count now in plain words, then the forms for the
 * approvals, the spending limit and what an assistant may do. The hours and message limit of a
 * sending tool are only shown here: they are changed through the assistant. Every save goes to the
 * same actions an assistant uses (`policy.settings.update`, `limits.update`); the server decides what
 * a person or an assistant may change, and its refusal shows next to the field. A person without
 * `policy:manage` (a member) sees every rule locked, with one line saying who can change them.
 */
export default function SendingPage() {
  const { role, roleLoading } = useSession();
  const readOnly = !can(role, 'policy:manage');
  const policy = useAction('policy.settings.get', {});
  const limits = useAction('limits.get', {});
  const p = policy.data;
  const l = limits.data;
  return (
    <ReadOnly.Provider value={readOnly}>
    <div className="flex max-w-4xl flex-col gap-5">
      {readOnly && role !== null ? (
        <Alert variant="info" appearance="light" data-testid="sending-read-only">
          <AlertIcon>
            <Info animated={false} />
          </AlertIcon>
          <AlertContent>
            <AlertTitle>{OWNER_OR_ADMIN_TEXT}</AlertTitle>
          </AlertContent>
        </Alert>
      ) : null}
      {policy.error ? <PanelError error={policy.error} title="Couldn't load the sending rules" /> : null}
      {limits.error ? <PanelError error={limits.error} title="Couldn't load the limits" /> : null}
      {!p || !l || roleLoading ? (
        policy.isPending || limits.isPending || roleLoading ? <Skeleton className="h-48 w-full" data-testid="sending-loading" /> : null
      ) : (
        <>
          <RulesNow limits={l} />
          <ApprovalsForm limits={l} />
          <Card id="spending" className="scroll-mt-20">
            <CardHeader>
              <CardTitle>Spending limit</CardTitle>
            </CardHeader>
            <CardContent>
              <SpendingForm limits={l} />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Assistant permissions</CardTitle>
            </CardHeader>
            <CardContent>
              <AssistantPermissions policy={p} />
            </CardContent>
          </Card>
        </>
      )}
    </div>
    </ReadOnly.Provider>
  );
}
