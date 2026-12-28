'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardToolbar } from '@/components/ui/card';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import type { JsonSchema } from '@ztr/sdk';
import { CredentialForm } from '@/components/credentials/credential-form';
import { SchemaForm } from '@/components/renderer/schema-form';
import { errorText, newKey } from '@/app/(hubs)/settings/components/util';
import { api } from '@/lib/ztr/api';
import { credentialFields, hintFor, type CredentialHint, type FieldValues } from '@/lib/ztr/credential-fields';
import {
  acknowledgeProviderRisk,
  connectToolProvider,
  connectionOf,
  disconnectToolProvider,
  dropToolOwnKey,
  keyPageUrl,
  plainReason,
  plainVendorName,
  providerSettingsSchema,
  setDefaultToolProvider,
  vendorKeyName,
  withDefaultLimits,
  type ConnectionView,
  type PlainReason,
  type ProviderView,
  type SettingsPlace,
  type ToolView,
} from '@/lib/ztr/connections';
import { useAction } from '@/lib/ztr/query';
import { REAPPROVAL_REQUIRED, RISK_TEXT, permissionList } from '@/lib/ztr/tool-state';

/** Core's refusal while a `risk: high` provider is not accepted (`details.reason`, core risk.ts). */
const RISK_ACK_REQUIRED = 'risk_ack_required';

/** Prefix of a setting typed in the key form (the base URL), so it is never taken for a key part. */
const SETTING_FIELD = 'setting:';

/** The key form's values split into the key's own fields and the provider settings typed with it. */
function splitSettingFields(values: FieldValues): { key: FieldValues; settings?: Record<string, unknown> } {
  const key: FieldValues = {};
  const settings: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    if (k.startsWith(SETTING_FIELD)) {
      if (v.trim() !== '') settings[k.slice(SETTING_FIELD.length)] = v.trim();
    } else key[k] = v;
  }
  return Object.keys(settings).length > 0 ? { key, settings } : { key };
}

const isSchemaProp = (schema: Record<string, unknown>, key: string): boolean =>
  typeof schema.properties === 'object' && schema.properties !== null && key in (schema.properties as Record<string, unknown>);

const refusedFor = (e: unknown, reason: string): boolean =>
  typeof e === 'object' && e !== null && (e as { details?: { reason?: unknown } }).details?.reason === reason;

/** After this long a check that has not answered says "still checking" (the result still lands). */
const SLOW_CHECK_MS = 8000;

type Note = { tone: 'ok' | 'error' | 'info'; text: string; todo?: string; fix?: PlainReason['fix']; useVendorKey?: boolean };

const STATUS: Record<ConnectionView['state'] | 'none', { label: string; variant: 'success' | 'warning' | 'destructive' | 'secondary' | 'outline' }> = {
  active: { label: 'Connected', variant: 'success' },
  // Never connected, only missing its key: neutral, not a problem.
  needs_key: { label: 'Not connected', variant: 'outline' },
  failed: { label: 'Not working', variant: 'destructive' },
  paused: { label: 'Paused', variant: 'secondary' },
  none: { label: 'Not connected', variant: 'outline' },
};

/** Providers in the order a person reads them: the recommended one first, then as the tool lists them. */
function orderedProviders(providers: readonly ProviderView[], recommendedId: string | null | undefined): ProviderView[] {
  const rec = providers.find((p) => p.id === recommendedId) ?? providers.find((p) => p.recommended);
  return rec ? [rec, ...providers.filter((p) => p !== rec)] : [...providers];
}

/** What a provider's `footer` may offer; an action that does not apply right now is null. */
export interface ProviderControls {
  /** The person has not accepted this provider's risk yet: nothing else is offered first. */
  gated: boolean;
  /** The connection waits for a setting. */
  needsSettings: boolean;
  /** A change is running. */
  busy: boolean;
  /** Core's own words for a failed connection. */
  error: string | null;
  /** When the connection was last checked. */
  checkedAt: Date | null;
  check: (() => void) | null;
  makeDefault: (() => void) | null;
  deleteKey: (() => void) | null;
  disconnect: (() => void) | null;
}

/**
 * One card per provider of a tool: name, what it is best for, what it costs, its
 * status, "Get a key", one key field and Connect. Connect saves the key once for the vendor
 * (`vendor.<vendor>`), connects this tool and shows the check's answer in plain words. Connected
 * cards offer "Make default" and "Disconnect". Every change updates the cards in place.
 */
export function ProviderCards({
  toolId,
  providers,
  connections,
  recommendedProviderId,
  openProviderId,
  onChange,
  slowAfterMs = SLOW_CHECK_MS,
  disabled = false,
  settingsSchema,
  submitLabel = 'Connect',
  onlyProviderId,
  layout = 'cards',
  rowTitle,
  footer,
  onChecking,
  newPermissions,
}: {
  toolId: string;
  providers: readonly ProviderView[];
  /** `connections[]` from `tools.status` / `tools.list`. */
  connections: readonly ConnectionView[] | undefined;
  recommendedProviderId?: string | null | undefined;
  /**
   * The provider the person asked to connect ("Connect Apollo", "Fix Apollo"): its key field opens
   * at once (focused) when it needs a key and none is saved, even while another provider works.
   */
  openProviderId?: string | null | undefined;
  /** The tool as core returns it after a change. */
  onChange?: ((view: ToolView) => void) | undefined;
  slowAfterMs?: number;
  disabled?: boolean;
  /**
   * The tool's settings JSON Schema (`tools.list` `settingsSchema`). Each card shows the settings
   * its provider owns and saves them on that provider's connection. Omitted: read from `tools.list`.
   */
  settingsSchema?: unknown;
  /** The key form's submit label (Settings says "Check & connect"). */
  submitLabel?: string;
  /**
   * Show only this provider's card (the Settings directory opens one provider at a time). The other
   * providers still count for the default, the one primary button and what disconnecting changes.
   */
  onlyProviderId?: string | null | undefined;
  /**
   * `cards`: a grid of cards, each with its logo, name, status and, behind "Settings", its own
   * settings. `bare` (inside the directory's provider card, which already shows those): only the
   * connection. `row` (one tool of a vendor that serves several, whose key is entered once above):
   * `rowTitle`, a Connect button when there is something to connect, and `footer`, on one line.
   */
  layout?: 'cards' | 'bare' | 'row';
  rowTitle?: ReactNode;
  /** `bare` and `row`: what follows the connection (the Settings button and the menu), given what can be done. */
  footer?: ((c: ProviderControls) => ReactNode) | undefined;
  /** A check started by "Check again" runs (true) or has answered (false). */
  onChecking?: ((busy: boolean) => void) | undefined;
  /**
   * What an updated tool waits for (`tools.status` `newPermissions`), null when it waits for nothing. `cards` names
   * them itself; around `bare` and `row` the caller does. Pressing Connect allows exactly these.
   */
  newPermissions?: readonly string[] | null | undefined;
}) {
  const qc = useQueryClient();
  // Names only: tells whether a vendor's key is already saved (values never come back).
  const creds = useAction('credentials.list', {});
  const savedNames = useMemo(() => new Set((creds.data?.credentials ?? []).map((c) => c.name)), [creds.data]);
  const hintOf = (name: string): CredentialHint | undefined =>
    (creds.data?.credentials.find((c) => c.name === name)?.hint ?? undefined) as CredentialHint | undefined;
  const list = useAction('tools.list', {}, { enabled: settingsSchema === undefined });
  const toolSchema = settingsSchema !== undefined ? settingsSchema : (list.data?.modules.find((m) => m.id === toolId)?.settingsSchema ?? null);
  const ownOf = (p: ProviderView) => providerSettingsSchema(toolSchema, p, toolId);
  const inCards = layout === 'cards';
  const settingsAt = (p: ProviderView): SettingsPlace => (!inCards ? 'dialog' : ownOf(p) ? 'card' : 'tool');
  // Each connection's saved settings come only with tools.status (tools.list and the tools.connect
  // answer carry none): read it when a card has settings, so saved values stay in the fields.
  const withSettings = layout !== 'row' && providers.some((p) => ownOf(p) !== null);
  const status = useAction('tools.status', { id: toolId }, { enabled: withSettings });
  const savedSettings = (providerId: string): Record<string, unknown> | undefined =>
    (status.data?.connections?.find((x) => x.providerId === providerId)?.settings as Record<string, unknown> | null | undefined) ?? undefined;

  // The latest connections an action returned, until the refetched props catch up.
  const propKey = JSON.stringify(connections ?? []);
  const [local, setLocal] = useState<{ from: string; conns: ConnectionView[] } | null>(null);
  const conns: readonly ConnectionView[] = local && local.from === propKey ? local.conns : (connections ?? []);

  const ordered = orderedProviders(providers, recommendedProviderId);
  const shown = onlyProviderId ? ordered.filter((p) => p.id === onlyProviderId) : ordered;
  const anyActive = conns.some((c) => c.state === 'active');
  const multiple = providers.length > 1;
  const waits = newPermissions != null;

  // A `risk: high` provider: the signed-in person ticks "I accept this risk" and clicks "Accept the
  // risk" (core `tools.acknowledge_risk`, a person only) before anything else on its card. Never
  // ticked for them. Shown until accepted here, and again while core says it waits for it.
  const [riskTicked, setRiskTicked] = useState<Record<string, boolean>>({});
  const [riskAccepted, setRiskAccepted] = useState<Record<string, boolean>>({});
  const gated = (p: ProviderView): boolean => {
    if (p.risk !== 'high' || riskAccepted[p.id]) return false;
    const c = connectionOf(conns, p.id);
    return c === null || plainReason(c.message, p.name).fix === 'risk';
  };
  const [settingsOpen, setSettingsOpen] = useState<Record<string, boolean>>({});

  // One key field open at a time. Untouched: the asked-for provider's when it needs a key; else,
  // while nothing works yet, the recommended (first) provider's only, so a field never invites a key
  // for a provider that is not the one to start with; once one works, the first keyed provider that
  // is not connected and has no saved key (so the second provider is one paste and one click too).
  // A row never opens a field: its vendor's key is entered once, above the rows.
  const [openId, setOpenId] = useState<string | null>(null);
  const [openTouched, setOpenTouched] = useState(false);
  // A connection that only waits for new permissions has its key already, also when that is the tool's own one.
  const waiting = (p: ProviderView) => waits && connectionOf(conns, p.id) !== null;
  const wantsKey = (p: ProviderView) => layout !== 'row' && !waiting(p) && p.needsKey && !gated(p) && connectionOf(conns, p.id)?.state !== 'active' && !savedNames.has(vendorKeyName(p.vendor));
  const asked = openProviderId ? (ordered.find((p) => p.id === openProviderId) ?? null) : null;
  const askedOpen = !creds.isLoading && asked && wantsKey(asked) ? asked.id : null;
  const firstWanting = anyActive ? ordered.find(wantsKey) : ordered.slice(0, 1).find(wantsKey);
  const autoOpen = askedOpen ?? (!creds.isLoading ? (firstWanting?.id ?? null) : null);
  const oneClick = (p: ProviderView) => !gated(p) && connectionOf(conns, p.id)?.state !== 'active' && (!p.needsKey || waiting(p) || savedNames.has(vendorKeyName(p.vendor)));
  const firstOneClick = asked && oneClick(asked) ? asked : ordered.find(oneClick);
  const at = (id: string) => ordered.findIndex((p) => p.id === id);
  // Untouched: the auto-opened field, unless a one-click Connect (key saved, or no key) comes first.
  const shownOpen = openTouched
    ? openId
    : askedOpen
      ? askedOpen
      : autoOpen && (!firstOneClick || at(autoOpen) < at(firstOneClick.id))
        ? autoOpen
        : null;
  // The page's one primary button: while nothing works, the open key field's Connect, else the
  // first one-click Connect; once a provider works, only what the person opened or asked for.
  const leads = !anyActive || openTouched || asked !== null;
  const primaryId = !leads || shownOpen ? null : (firstOneClick?.id ?? null);

  const [notes, setNotes] = useState<Record<string, Note | undefined>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [slow, setSlow] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => (timer.current ? clearTimeout(timer.current) : undefined), []);

  const note = (id: string, n: Note | undefined) => setNotes((prev) => ({ ...prev, [id]: n }));
  // Disconnecting a working provider asks first and says what it changes (the standard dialog).
  const [confirmOff, setConfirmOff] = useState<ProviderView | null>(null);
  // Deleting a vendor key asks first: every tool that uses the vendor stops using it.
  const [confirmDelete, setConfirmDelete] = useState<ProviderView | null>(null);
  async function deleteKey(p: ProviderView) {
    setBusy(p.id);
    note(p.id, undefined);
    try {
      await api.run('credentials.delete', { name: vendorKeyName(p.vendor) }, { idempotencyKey: newKey() });
      note(p.id, { tone: 'ok', text: `The ${plainVendorName(p.name)} key is deleted.` });
      void qc.invalidateQueries({ queryKey: ['action'] });
    } catch (e) {
      note(p.id, { tone: 'error', text: errorText(e) });
    } finally {
      setBusy(null);
    }
  }
  const makeDefault = (p: ProviderView) =>
    void change(p, () => setDefaultToolProvider(toolId, p.id), `${plainVendorName(p.name)} is now used first.`);
  const disconnect = (p: ProviderView) =>
    void change(p, () => disconnectToolProvider(toolId, p.id), `${plainVendorName(p.name)} is disconnected. Its key stays saved.`);

  function applied(view: ToolView) {
    setLocal({ from: propKey, conns: view.connections });
    onChange?.(view);
    void qc.invalidateQueries({ queryKey: ['action'] });
  }

  /**
   * Connects `p`, saving `values` as the vendor key first and `settings` on its own connection. It is the
   * person's yes to the new permissions named here, except when a settings form is saved (`onlySettings`).
   * Resolves to an inline error for the key field, or null.
   */
  async function connect(p: ProviderView, values?: FieldValues, settings?: Record<string, unknown>, onlySettings = false): Promise<string | null> {
    setBusy(p.id);
    note(p.id, undefined);
    timer.current = setTimeout(() => setSlow(p.id), slowAfterMs);
    try {
      const r = await connectToolProvider({ toolId, provider: p, values, settings, makeDefault: !anyActive, ...(waits && !onlySettings ? { allowNewPermissions: newPermissions } : {}) });
      applied(r.view);
      const c = r.connection;
      // The tool's own key wins over the vendor key: the check that ran here did not read the new one.
      if (r.ownKey) {
        note(p.id, {
          tone: 'info',
          text: `This tool still uses a key of its own for ${plainVendorName(p.name)}, so the new key is saved but not used here yet.`,
          todo: 'Click "Use the new key here" to switch this tool to it.',
          useVendorKey: true,
        });
        setOpenId(null);
        setOpenTouched(true);
        return null;
      }
      if (c?.state === 'active') {
        const also = r.alsoActive.length;
        note(p.id, {
          tone: 'ok',
          text: `Connected. ${plainVendorName(p.name)} accepted the key.`,
          ...(also > 0 ? { todo: `The same key now also works in ${also} other tool${also === 1 ? '' : 's'}.` } : {}),
        });
        setOpenId(null);
        setOpenTouched(true);
        setSettingsOpen((prev) => ({ ...prev, [p.id]: false }));
        return null;
      }
      if (waits && onlySettings) {
        note(p.id, { tone: 'ok', text: 'Settings saved.' });
        setSettingsOpen((prev) => ({ ...prev, [p.id]: false }));
        return null;
      }
      const why = plainReason(c?.message ?? r.view.lastError, p.name, settingsAt(p));
      const msg = `${why.title} ${why.todo}`;
      // The key is saved and fine; what is missing is on the card (its settings), not in the key field.
      if (values && why.fix) {
        note(p.id, { tone: 'error', text: why.title, todo: why.todo, fix: why.fix });
        setOpenId(null);
        setOpenTouched(true);
        return null;
      }
      if (!values) note(p.id, { tone: 'error', text: why.title, todo: why.todo, fix: why.fix });
      else {
        // The key is saved now, so the field would close on its own: keep it open for the retry.
        setOpenId(p.id);
        setOpenTouched(true);
      }
      return msg;
    } catch (e) {
      // The tool asks for something else by now: show the list as it is.
      if (refusedFor(e, 'new_permissions')) void qc.invalidateQueries({ queryKey: ['action'] });
      if (refusedFor(e, RISK_ACK_REQUIRED)) {
        // Core still waits for the person's acceptance: show the risk control again.
        setRiskAccepted((prev) => ({ ...prev, [p.id]: false }));
        setOpenId(null);
        setOpenTouched(true);
        const why = plainReason('risk acknowledgement required', p.name, settingsAt(p));
        note(p.id, { tone: 'error', text: why.title, todo: why.todo, fix: why.fix });
        return null;
      }
      const msg = errorText(e);
      if (!values) note(p.id, { tone: 'error', text: msg });
      else {
        setOpenId(p.id);
        setOpenTouched(true);
      }
      return msg;
    } finally {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      setSlow(null);
      setBusy(null);
    }
  }

  /** The person accepted `p`'s risk: core records it (person only), then the card's controls show. */
  async function acceptRisk(p: ProviderView) {
    setBusy(p.id);
    note(p.id, undefined);
    try {
      await acknowledgeProviderRisk(toolId, p.id);
      setRiskAccepted((prev) => ({ ...prev, [p.id]: true }));
      note(p.id, { tone: 'info', text: `Risk accepted for ${plainVendorName(p.name)}.`, todo: 'Now connect it below.' });
      void qc.invalidateQueries({ queryKey: ['action'] });
    } catch (e) {
      note(p.id, { tone: 'error', text: errorText(e) });
    } finally {
      setBusy(null);
    }
  }

  /** Drops this tool's own key for `p`, then connects it on the vendor key and shows the check's answer. */
  async function applyVendorKey(p: ProviderView) {
    setBusy(p.id);
    note(p.id, undefined);
    try {
      await dropToolOwnKey(toolId, p.id);
    } catch (e) {
      note(p.id, { tone: 'error', text: errorText(e) });
      setBusy(null);
      return;
    }
    await connect(p);
  }

  async function change(p: ProviderView, run: () => Promise<ToolView>, done: string) {
    setBusy(p.id);
    note(p.id, undefined);
    try {
      applied(await run());
      note(p.id, { tone: 'ok', text: done });
    } catch (e) {
      note(p.id, { tone: 'error', text: errorText(e) });
    } finally {
      setBusy(null);
    }
  }

  /** Runs the provider's check again and shows its answer on the card. */
  async function test(p: ProviderView) {
    onChecking?.(true);
    setBusy(p.id);
    note(p.id, undefined);
    try {
      const view = await api.run('tools.check', { id: toolId, providerId: p.id }, { idempotencyKey: newKey() });
      applied(view);
      const c = connectionOf(view.connections, p.id);
      if (c?.state === 'active') note(p.id, { tone: 'ok', text: `Connection works. ${plainVendorName(p.name)} answered the check.` });
      else {
        const why = plainReason(c?.message ?? view.lastError, p.name, settingsAt(p));
        note(p.id, { tone: 'error', text: why.title, todo: why.todo, fix: why.fix });
      }
    } catch (e) {
      note(p.id, { tone: 'error', text: errorText(e) });
    } finally {
      setBusy(null);
      onChecking?.(false);
    }
  }

  if (providers.length === 0) return <p className="text-sm text-muted-foreground">This tool declares no provider.</p>;

  // Two columns only when the cards' own box is wide enough (a container query, not the window):
  // in a narrow column such as Prospecting's 20rem side panel, two columns made each card about 130 px.
  return (
    <div className="@container">
      {inCards && waits ? (
        <p className="mb-4 text-sm text-secondary-foreground" role="status" data-testid="provider-new-permissions">
          {`This tool asks for new permissions${permissionList(newPermissions)}. Press Connect to allow them.`}
        </p>
      ) : null}
      <div className={inCards ? 'grid gap-4 @xl:grid-cols-2' : undefined} data-testid="provider-cards">
        {shown.map((p) => {
          const c = connectionOf(conns, p.id);
          const st = STATUS[c?.state ?? 'none'];
          const active = c?.state === 'active';
          const keySaved = p.needsKey && savedNames.has(vendorKeyName(p.vendor));
          const open = p.needsKey && shownOpen === p.id;
          const masked = keySaved ? hintFor(hintOf(vendorKeyName(p.vendor))) : null;
          const getKey = p.needsKey ? keyPageUrl(p) : null;
          const n = notes[p.id];
          const working = busy === p.id;
          const off = disabled || (busy !== null && !working);
          const gate = gated(p);
          const own = withDefaultLimits(ownOf(p), status.data?.connections);
          const canSave = !p.needsKey || keySaved || active;
          // The provider's own settings: always while it does not work yet (its Save connects), else on "Settings".
          // While the tool waits for new permissions Save does not connect, so Connect stands there first.
          const showSettings = inCards && own !== null && !gate && !open && canSave && ((!active && !waits) || settingsOpen[p.id] === true);
          // The line above the cards, or the panel around a row or a bare card, says that the tool waits for new permissions.
          const saidAround = c?.message === REAPPROVAL_REQUIRED && (waits || !inCards);
          const why = c && !active && !n && !gate && !saidAround ? plainReason(c.message, p.name, settingsAt(p)) : null;
          // A provider with its own address: the address sits next to the key, so the person sees the
          // host the key will be checked against (core refuses a changed address only for keys and agents).
          const urlKey = p.baseUrlSetting && own && isSchemaProp(own, p.baseUrlSetting) ? p.baseUrlSetting : null;
          const urlProp = urlKey ? ((own!.properties as Record<string, { title?: unknown }>)[urlKey] ?? {}) : null;
          const saved = savedSettings(p.id) ?? (c?.settings as Record<string, unknown> | null | undefined) ?? undefined;
          const keyFields = [
            ...(urlKey
              ? [{ name: `${SETTING_FIELD}${urlKey}`, label: typeof urlProp?.title === 'string' ? urlProp.title : urlKey, required: true, secret: false }]
              : []),
            ...credentialFields(p.credentialSchema),
          ];
          const savedUrl = urlKey && typeof saved?.[urlKey] === 'string' ? (saved[urlKey] as string) : undefined;
          // With the key field open, the reason shows under the field instead.
          const whyText = why ? `${why.title} ${why.todo}` : null;
          const getKeyLink = getKey ? (
            <a className="text-sm text-primary-accent underline" href={getKey} target="_blank" rel="noopener noreferrer" data-testid="provider-get-key">
              Get a key
            </a>
          ) : null;
          const body = (
              <CardHeader className="min-h-12 py-3">
                <CardTitle className="flex min-w-0 items-center gap-2.5 text-sm">
                  <span
                    className={
                      p.logo
                        ? 'inline-flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-white p-1 dark:border-transparent dark:bg-zinc-100'
                        : 'inline-flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-[0.625rem] font-semibold text-secondary-foreground'
                    }
                    aria-hidden
                  >
                    {p.logo ? (
                      // eslint-disable-next-line @next/next/no-img-element -- data: and same-origin logos
                      <img src={p.logo} alt="" className="size-full object-contain" data-testid="provider-logo" />
                    ) : (
                      plainVendorName(p.name).slice(0, 2).toUpperCase()
                    )}
                  </span>
                  <span className="min-w-0 break-words">{p.name}</span>
                </CardTitle>
                <CardToolbar className="flex-wrap gap-1.5">
                  {multiple && p.recommended ? (
                    <Badge variant="primary" appearance="light" data-testid="provider-recommended">
                      Recommended
                    </Badge>
                  ) : null}
                  {c?.default && multiple ? (
                    <Badge variant="info" appearance="light" data-testid="provider-default">
                      Default
                    </Badge>
                  ) : null}
                  <Badge variant={st.variant} appearance="light" data-testid="provider-status">
                    {st.label}
                  </Badge>
                </CardToolbar>
              </CardHeader>
          );
          const checked = c?.checkedAt ? new Date(c.checkedAt as unknown as string) : null;
          // What happened and, for a risky provider, its acceptance: the same on a card and in a row.
          const messages = (
            <>
                {why && !open ? (
                  <div className="text-sm" role={c?.state === 'failed' ? 'alert' : 'status'} data-testid="provider-reason">
                    <p className={c?.state === 'failed' ? 'text-destructive' : 'text-secondary-foreground'}>{why.title}</p>
                    <p className="text-secondary-foreground">{why.todo}</p>
                  </div>
                ) : null}
                {n ? (
                  <div className="text-sm" role={n.tone === 'error' ? 'alert' : 'status'} data-testid="provider-note">
                    <p className={n.tone === 'error' ? 'text-destructive' : n.tone === 'ok' ? 'text-green-600' : 'text-secondary-foreground'}>{n.text}</p>
                    {n.todo ? <p className="text-secondary-foreground">{n.todo}</p> : null}
                    {n.useVendorKey ? (
                      <Button size="sm" variant="outline" className="mt-2" disabled={off || working} onClick={() => void applyVendorKey(p)}>
                        Use the new key here
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {slow === p.id ? (
                  <p className="text-sm text-secondary-foreground" role="status" data-testid="provider-slow">
                    Still checking with {plainVendorName(p.name)}. This card updates as soon as it answers.
                  </p>
                ) : null}
                {gate ? (
                  <div className="flex flex-col gap-2 rounded-md border border-destructive/40 p-3" data-testid="provider-risk">
                    <p className="text-sm text-destructive">{RISK_TEXT.high}</p>
                    <div className="flex items-center gap-2">
                      <Checkbox
                        id={`risk-${toolId}-${p.id}`}
                        checked={riskTicked[p.id] === true}
                        disabled={off || working}
                        onCheckedChange={(v) => setRiskTicked((prev) => ({ ...prev, [p.id]: v === true }))}
                      />
                      <Label htmlFor={`risk-${toolId}-${p.id}`}>I accept this risk</Label>
                    </div>
                    <div>
                      <Button size="sm" variant="outline" disabled={off || working || riskTicked[p.id] !== true} onClick={() => void acceptRisk(p)}>
                        Accept the risk
                      </Button>
                    </div>
                  </div>
                ) : null}
            </>
          );
          const content = (
            <>
                {inCards && p.bestFor ? <p className="text-sm text-secondary-foreground">Best for: {p.bestFor}</p> : null}
                {inCards && p.priceNote ? <p className="text-xs text-muted-foreground">{p.priceNote}</p> : null}
                {inCards && !p.bestFor && multiple && p.recommendedReason ? <p className="text-sm text-secondary-foreground">{p.recommendedReason}</p> : null}
                {/* No "Recommended" here: the Tools page card says which one is our pick. */}
                {layout === 'bare' && multiple && c?.default ? (
                  <div className="flex flex-wrap gap-1.5">
                    <Badge variant="info" appearance="light" size="sm" data-testid="provider-default">
                      Used first
                    </Badge>
                  </div>
                ) : null}

                {messages}
                {gate ? null : showSettings && own ? (
                  <div className="flex flex-col gap-2" data-testid="provider-settings">
                    <p className="text-sm font-medium">{plainVendorName(p.name)} settings</p>
                    <SchemaForm
                      schema={own as JsonSchema}
                      value={saved}
                      submitLabel={active ? 'Save and check' : waits ? 'Save' : 'Save and connect'}
                      pending={off || working}
                      submitVariant={primaryId === p.id ? 'primary' : 'outline'}
                      optionsScope={{ toolId, providerId: p.id, ...(c?.checkedAt ? { connectionRev: c.checkedAt } : {}) }}
                      vendorLabel={plainVendorName(p.name)}
                      onSubmit={async (settings) => {
                        await connect(p, undefined, settings, true);
                      }}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      {p.needsKey ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={off || working}
                          onClick={() => {
                            setOpenId(p.id);
                            setOpenTouched(true);
                          }}
                        >
                          {active ? 'Change key' : 'Use a different key'}
                        </Button>
                      ) : null}
                      {active || waits ? (
                        <Button size="sm" variant="ghost" disabled={off || working} onClick={() => setSettingsOpen((prev) => ({ ...prev, [p.id]: false }))}>
                          Close settings
                        </Button>
                      ) : null}
                      {c ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="ms-auto text-destructive hover:text-destructive"
                          disabled={off || working}
                          onClick={() => (active ? setConfirmOff(p) : disconnect(p))}
                        >
                          Disconnect
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : open ? (
                  <CredentialForm
                    fields={keyFields}
                    initialValues={savedUrl !== undefined ? { [`${SETTING_FIELD}${urlKey}`]: savedUrl } : undefined}
                    submitLabel={submitLabel}
                    pendingLabel="Checking..."
                    error={c?.state === 'failed' ? whyText : null}
                    footer={getKeyLink}
                    autoFocus={openTouched || (askedOpen !== null && shownOpen === askedOpen)}
                    submitVariant={leads ? 'primary' : 'outline'}
                    onCancel={
                      openTouched
                        ? () => {
                            setOpenId(null);
                            setOpenTouched(true);
                          }
                        : undefined
                    }
                    onSave={(values) => {
                      const { key, settings } = splitSettingFields(values);
                      return connect(p, key, settings);
                    }}
                  />
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    {active ? (
                      <>
                        {masked ? (
                          <p className="w-full text-xs text-muted-foreground" data-testid="provider-key-masked">
                            Key <span className="font-mono">{masked}</span>
                          </p>
                        ) : null}
                        {inCards && !c?.default ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={off || working}
                            onClick={() => makeDefault(p)}
                          >
                            Make default
                          </Button>
                        ) : null}
                        {p.needsKey ? (
                          <Button
                            size="sm"
                            variant={inCards ? 'ghost' : 'outline'}
                            disabled={off || working}
                            onClick={() => {
                              setOpenId(p.id);
                              setOpenTouched(true);
                            }}
                          >
                            {inCards ? 'Change key' : 'Replace key'}
                          </Button>
                        ) : null}
                        {inCards && own ? (
                          <Button size="sm" variant="ghost" disabled={off || working} onClick={() => setSettingsOpen((prev) => ({ ...prev, [p.id]: true }))}>
                            Settings
                          </Button>
                        ) : null}
                      </>
                    ) : p.needsKey && !keySaved && !waiting(p) ? (
                      <>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={off}
                          onClick={() => {
                            setOpenId(p.id);
                            setOpenTouched(true);
                          }}
                        >
                          Connect
                        </Button>
                        {getKeyLink}
                      </>
                    ) : (
                      <>
                        {keySaved ? (
                          <p className="w-full text-xs text-muted-foreground" data-testid="provider-key-saved">
                            Your {plainVendorName(p.name)} key is already saved
                            {masked ? <span className="ms-1 font-mono">({masked})</span> : null}.
                          </p>
                        ) : null}
                        <Button
                          size="sm"
                          variant={primaryId === p.id && (inCards || c?.state !== 'failed') ? 'primary' : 'outline'}
                          disabled={off || working}
                          onClick={() => void connect(p)}
                        >
                          {working ? 'Checking...' : !inCards && c?.state === 'failed' ? 'Try again' : 'Connect'}
                        </Button>
                        {keySaved ? (
                          <Button
                            size="sm"
                            variant={inCards ? 'ghost' : 'outline'}
                            disabled={off || working}
                            onClick={() => {
                              setOpenId(p.id);
                              setOpenTouched(true);
                            }}
                          >
                            {inCards ? 'Use a different key' : 'Replace key'}
                          </Button>
                        ) : null}
                        {waits && inCards && own ? (
                          <Button size="sm" variant="ghost" disabled={off || working} onClick={() => setSettingsOpen((prev) => ({ ...prev, [p.id]: true }))}>
                            Settings
                          </Button>
                        ) : null}
                      </>
                    )}
                    {c ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="ms-auto text-destructive hover:text-destructive"
                        disabled={off || working}
                        onClick={() => (active ? setConfirmOff(p) : disconnect(p))}
                      >
                        Disconnect
                      </Button>
                    ) : null}
                  </div>
                )}
            </>
          );
          const idle = !off && !working;
          const controls: ProviderControls = {
            gated: gate,
            needsSettings: why?.fix === 'settings' || (n?.tone === 'error' && n.fix === 'settings'),
            busy: !idle,
            error: c?.state === 'failed' ? (c.message ?? null) : null,
            checkedAt: checked && !Number.isNaN(checked.getTime()) ? checked : null,
            check: c && !gate && c.message !== REAPPROVAL_REQUIRED ? () => void test(p) : null,
            makeDefault: active && multiple && !c?.default ? () => makeDefault(p) : null,
            deleteKey: keySaved ? () => setConfirmDelete(p) : null,
            disconnect: c ? () => (active ? setConfirmOff(p) : disconnect(p)) : null,
          };
          if (layout === 'row') {
            return (
              <div key={p.id} className="flex flex-col gap-2 px-3 py-2.5" data-testid={`provider-card-${p.id}`} aria-label={p.name}>
                <div className="flex min-w-0 items-center gap-3">
                  <div className="min-w-0 flex-1">{rowTitle}</div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {!gate && !active && (keySaved || waiting(p)) ? (
                      <Button size="sm" variant="outline" disabled={!idle} onClick={() => void connect(p)}>
                        {working ? 'Checking...' : c?.state === 'failed' ? 'Try again' : 'Connect'}
                      </Button>
                    ) : null}
                    {footer?.(controls)}
                  </div>
                </div>
                {gate || n || slow === p.id || c?.state === 'failed' ? messages : null}
              </div>
            );
          }
          if (layout === 'bare') {
            return (
              <div key={p.id} className="flex flex-col gap-3" data-testid={`provider-card-${p.id}`} aria-label={p.name}>
                {content}
                {footer ? <div className="flex items-center gap-2 border-t border-border pt-3">{footer(controls)}</div> : null}
              </div>
            );
          }
          return (
            <Card key={p.id} data-testid={`provider-card-${p.id}`} aria-label={p.name}>
              {body}
              <CardContent className="flex flex-col gap-3 py-4">{content}</CardContent>
            </Card>
          );
        })}
      </div>
      <AlertDialog open={confirmDelete !== null} onOpenChange={(o) => (o ? null : setConfirmDelete(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete the {confirmDelete ? plainVendorName(confirmDelete.name) : ''} key?</AlertDialogTitle>
            <AlertDialogDescription data-testid="delete-key-impact">
              {confirmDelete
                ? `The saved ${plainVendorName(confirmDelete.name)} key is deleted. Every tool that uses ${plainVendorName(confirmDelete.name)} stops using it until a new key is saved.`
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirmDelete) void deleteKey(confirmDelete);
                setConfirmDelete(null);
              }}
            >
              Delete key
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={confirmOff !== null} onOpenChange={(o) => (o ? null : setConfirmOff(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect {confirmOff ? plainVendorName(confirmOff.name) : ''}?</AlertDialogTitle>
            <AlertDialogDescription data-testid="disconnect-impact">
              {confirmOff ? disconnectImpact(confirmOff, conns, providers) : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirmOff) disconnect(confirmOff);
                setConfirmOff(null);
              }}
            >
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** What disconnecting working provider `p` changes: the tool goes on through another one, or stops. */
function disconnectImpact(p: ProviderView, conns: readonly ConnectionView[], providers: readonly ProviderView[]): string {
  const other = conns.find((c) => c.providerId !== p.id && c.state === 'active');
  const name = plainVendorName(p.name);
  if (other) {
    const otherName = plainVendorName(providers.find((x) => x.id === other.providerId)?.name ?? other.providerId);
    return `This tool keeps working through ${otherName}. ${name} is no longer used. Its key stays saved.`;
  }
  return `Nothing else is connected here, so this tool stops working: searches, sends or syncs that use it wait until you connect a provider again. Its key stays saved.`;
}
