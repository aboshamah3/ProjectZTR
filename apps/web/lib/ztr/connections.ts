'use client';

// Connecting a tool's providers from the web app: one key per vendor, saved once as
// `vendor.<vendor>` with `credentials.set` (core then connects and checks that vendor in every
// installed tool), then `tools.connect` without a key so this tool gets the connection even when
// it was skipped. Values go through `api.run` directly, never a react-query
// mutation, so nothing typed is kept in a cache.

import type { ActionMap } from '@ztr/client';
import { api } from './api';
import { credentialFields, credentialPayload, type FieldValues } from './credential-fields';
import { withSettingText } from './setting-text';
import { REAPPROVAL_REQUIRED } from './tool-state';
import { newKey } from '@/app/(hubs)/settings/components/util';

export type ToolView = ActionMap['tools.status']['output'];
export type ProviderView = ToolView['providers'][number];
export type ConnectionView = ToolView['connections'][number];
type VendorToolResult = NonNullable<ActionMap['credentials.set']['output']['tools']>[number];

/** The one credential a vendor's key is saved under, shared by every tool that uses the vendor. */
export function vendorKeyName(vendor: string): string {
  return `vendor.${vendor}`;
}

/** The page where a person gets a key: the vendor's direct API-key page, else its sign-up page. */
export function keyPageUrl(p: Pick<ProviderView, 'keyUrl' | 'signupUrl'>): string | null {
  return p.keyUrl ?? p.signupUrl ?? null;
}

/** The connection of `providerId` in `connections[]`, or null when it is not connected. */
export function connectionOf(connections: readonly ConnectionView[] | undefined, providerId: string): ConnectionView | null {
  return connections?.find((c) => c.providerId === providerId) ?? null;
}

/** Plain words for why a connection is not working, and the one thing to do. */
export interface PlainReason {
  title: string;
  todo: string;
  /** What fixes it on the provider card: its settings fields, or accepting its risk. */
  fix?: 'settings' | 'risk' | 'key';
}

/** Core's state reason while a `risk: high` provider waits for a person (core risk.ts `riskAckReason`, `riskAckRequiredError`). */
const RISK_ACK = /risk acknowledgement required|is high risk: a person/i;
/** A tool's check refusing before it calls out: a setting is missing ("set the Twenty address (the `twentyUrl` setting) first"). */
const MISSING_SETTING = /\bset\b[^.]*\bsettings?\b/i;
/** The stored name of the missing setting in such a message ("(settings: vapiAssistantId)", "(the `twentyUrl` setting)"): not for people. */
const SETTING_KEYS = /\s*\((?:settings?: [^)]*|the `[^`]+` setting)\)/gi;

/**
 * Turns a check's message (core's `message` / `lastError`, often the vendor's own words) into what
 * a person reads: what happened, then the one thing to do. Unknown messages keep the vendor's words.
 */
/**
 * The vendor's plain name for a sentence: "Apollo" for "Apollo (your own key)". The
 * bracketed note belongs on the card title, not inside "did not accept this key".
 */
export function plainVendorName(name: string): string {
  const plain = name.replace(/\s*\([^)]*\)\s*$/, '').trim();
  return plain === '' ? name : plain;
}

/** Core's prefix when the key check passed but the provider's free test call failed (lifecycle.ts). */
const TEST_CALL_FAILED = 'the key signs in, but a test call failed:';

/** "First sentence." and the rest of `text`. */
function firstSentence(text: string): { head: string; rest: string } {
  const at = text.search(/\.\s/);
  return at < 0 ? { head: text, rest: '' } : { head: text.slice(0, at + 1), rest: text.slice(at + 2).trim() };
}

/**
 * Where a provider's settings can be typed: `dialog` (Settings → Tools, behind the card's Settings
 * button), `card` (its provider card has a settings form), `tool` (only the tool page's Settings form).
 */
export type SettingsPlace = 'dialog' | 'card' | 'tool';

/** `settingsAt`: where the missing setting can be typed; unknown points at the tool's page. */
export function plainReason(message: string | null | undefined, name: string, settingsAt?: SettingsPlace): PlainReason {
  const vendorName = plainVendorName(name);
  const m = (message ?? '').trim();
  const t = m.toLowerCase();
  // The vendor explains itself ("Apollo accepted the key, but it may not use ... . In Apollo, ..."):
  // keep its words rather than blaming the paste.
  const said = t.startsWith(TEST_CALL_FAILED) ? m.slice(TEST_CALL_FAILED.length).trim() : m;
  if (RISK_ACK.test(m)) {
    return {
      title: `${vendorName} is a high-risk provider: a person must accept the risk before it can be used.`,
      todo: `Tick "I accept this risk" on the ${vendorName} card and click "Accept the risk", then connect it.`,
      fix: 'risk',
    };
  }
  // The key is fine; the provider needs a setting of its own first.
  if (MISSING_SETTING.test(m) && !/\b(401|403)\b|invalid (api )?key|unauthori[sz]ed/i.test(m)) {
    return {
      title: `${vendorName} needs a setting: ${m.replace(SETTING_KEYS, '').replace(/\.$/, '')}.`,
      todo:
        settingsAt === 'dialog'
          ? `Click Settings, fill it in and save.`
          : settingsAt === 'card'
          ? `Fill in the ${vendorName} settings on its card, then click "Save and connect".`
          : settingsAt === 'tool'
            ? `Fill in the missing setting in this tool's Settings form, then click Check.`
            : `Open this tool's page and fill in the ${vendorName} settings there.`,
      fix: 'settings',
    };
  }
  if (/accepted the key/i.test(said)) {
    const { head, rest } = firstSentence(said);
    return { title: head, todo: rest || 'Check the key and try again.' };
  }
  // The key signed in, so it is not a wrong paste: the test search itself was refused or failed.
  if (t.startsWith(TEST_CALL_FAILED)) {
    return {
      title: `${vendorName} accepted the key, but a test search failed.`,
      todo: `${vendorName} answered: ${said || 'no reason given'}. Check what this key and your ${vendorName} plan may do, then click Connect again.`,
    };
  }
  if (m === '' || /api key required|key required|missing: api key|no key/.test(t)) {
    return { title: 'No key yet.', todo: `Paste your ${vendorName} key and click Connect.`, fix: 'key' };
  }
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|invalid (api )?key|wrong key|not valid|invalid token|authentication|api key/.test(t)) {
    return {
      title: `${vendorName} did not accept this key.`,
      todo: `Copy the key again from your ${vendorName} account (the whole key, no spaces) and paste it here.`,
    };
  }
  if (/\b402\b|credit|quota|balance|payment|plan limit|insufficient|out of/.test(t)) {
    return { title: `Your ${vendorName} account is out of credits.`, todo: `Top up or upgrade your ${vendorName} plan, then click Check.` };
  }
  if (/\b429\b|rate limit|too many/.test(t)) {
    return { title: `${vendorName} is busy right now.`, todo: 'Wait a minute, then try again.' };
  }
  if (/timeout|timed out|unreachable|econn|enotfound|network|\b50\d\b|unavailable|could not reach/.test(t)) {
    return { title: `Could not reach ${vendorName}.`, todo: 'Try again in a minute. Your key is saved.' };
  }
  if (m === REAPPROVAL_REQUIRED) return { title: 'This tool asks for new permissions.', todo: 'Press Connect to allow them.' };
  if (t === 'paused by user') return { title: 'Paused.', todo: 'Resume the tool to use it again.' };
  return { title: `${vendorName} said: ${m}`, todo: 'Check the key and try again.' };
}

/** What a Connect click led to. */
export interface ConnectOutcome {
  /** The tool as `tools.status` shows it now (connections included). */
  view: ToolView;
  /** This provider's connection now. */
  connection: ConnectionView | null;
  /** Other tools the same vendor key now powers (from the vendor key save), this tool left out. */
  alsoActive: string[];
  /** This tool keeps using a key of its own for the provider, so the vendor key does not apply here. */
  ownKey: boolean;
}

/**
 * Connects `provider` to tool `toolId`. With `values` (what the person typed): saves them as the
 * vendor key first. Then `tools.connect` without a key; `makeDefault` makes it the tool's default.
 * `allowNewPermissions`: the person pressed Connect next to these names, which an updated tool waits for.
 */
export async function connectToolProvider(args: {
  toolId: string;
  provider: Pick<ProviderView, 'id' | 'vendor' | 'credentialSchema'>;
  values?: FieldValues | undefined;
  /** This provider's own settings, saved on its connection (not the default's). */
  settings?: Record<string, unknown> | undefined;
  makeDefault?: boolean | undefined;
  allowNewPermissions?: readonly string[] | undefined;
}): Promise<ConnectOutcome> {
  const { toolId, provider, values, settings, makeDefault } = args;
  const choices = { ...(makeDefault ? { makeDefault: true } : {}), ...(args.allowNewPermissions ? { allowNewPermissions: [...args.allowNewPermissions] } : {}) };
  if (values && settings) {
    // A key typed together with settings (a provider's own address): one `tools.connect` saves the
    // key and the settings and checks only this provider, against the address in the form.
    // `credentials.set` first would check the new key in every connection of the vendor with its
    // saved settings, sending it to the previous address. Core saves the key under the vendor name
    // (or the tool's own key name when the tool has one, so nothing shadows it). One transaction:
    // an error saves nothing; a failing check keeps key and address with the connection `failed`.
    const fields = credentialFields(provider.credentialSchema);
    const typed = Object.fromEntries(fields.map((f) => [f.name, (values[f.name] ?? '').trim()]).filter(([, v]) => v !== ''));
    const view = await api.run(
      'tools.connect',
      { id: toolId, providerId: provider.id, values: typed, settings, ...choices },
      { idempotencyKey: newKey() },
    );
    return { view, connection: view.connection ?? connectionOf(view.connections, provider.id), alsoActive: [], ownKey: false };
  }
  let fanOut: VendorToolResult[] = [];
  let activated: string[] = [];
  if (values) {
    const saved = await api.run(
      'credentials.set',
      { name: vendorKeyName(provider.vendor), kind: 'api_key', ...credentialPayload('api_key', credentialFields(provider.credentialSchema), values) },
      { idempotencyKey: newKey() },
    );
    fanOut = saved.tools ?? [];
    activated = saved.activated ?? [];
  }
  const view = await api.run(
    'tools.connect',
    { id: toolId, providerId: provider.id, ...(settings ? { settings } : {}), ...choices },
    { idempotencyKey: newKey() },
  );
  return {
    view,
    connection: view.connection ?? connectionOf(view.connections, provider.id),
    alsoActive: activated.filter((t) => t !== toolId),
    ownKey: fanOut.some((r) => r.toolId === toolId && r.providerId === provider.id && r.ownKey),
  };
}

/** The key a tool keeps of its own for one provider; while it exists it wins over the vendor key. */
function toolKeyName(toolId: string, providerId: string): string {
  return `tool.${toolId}.${providerId}`;
}

/**
 * Removes the tool's own key for `providerId` (`tool.<id>.<provider>`), so the vendor key serves
 * the tool from now on. The caller then runs `connectToolProvider` without values to check it.
 */
export async function dropToolOwnKey(toolId: string, providerId: string): Promise<void> {
  await api.run('credentials.delete', { name: toolKeyName(toolId, providerId) }, { idempotencyKey: newKey() });
}

/** Removes one provider's connection from a tool (its saved key stays). */
export function disconnectToolProvider(toolId: string, providerId: string): Promise<ToolView> {
  return api.run('tools.disconnect', { id: toolId, providerId }, { idempotencyKey: newKey() });
}

/** Makes `providerId` the provider the tool uses first. */
export function setDefaultToolProvider(toolId: string, providerId: string): Promise<ToolView> {
  return api.run('tools.set_default', { id: toolId, providerId }, { idempotencyKey: newKey() });
}

/**
 * `tools.acknowledge_risk`: the signed-in person accepts the risk of a `risk: high` provider. Core
 * records it only for a person in the web app (never a key or an agent); idempotent.
 */
export async function acknowledgeProviderRisk(toolId: string, providerId: string): Promise<void> {
  await api.run('tools.acknowledge_risk', { id: toolId, providerId }, { idempotencyKey: newKey() });
}

type Schema = Record<string, unknown>;
const isSchemaObj = (v: unknown): v is Schema => typeof v === 'object' && v !== null && !Array.isArray(v);
const compact = (s: string) => s.replace(/-/g, '').toLowerCase();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Settings whose owner no name rule finds, declared here (tool id, setting key, provider ids).
 * Manifests declare settings per tool; a manifest field would need every tool repacked. Each entry
 * matches the provider code that reads the setting (tools/<tool>/src). Several owners: each reads the
 * value saved on its own connection, and the tool's other providers never do.
 */
const SETTING_OWNERS: Readonly<Record<string, Readonly<Record<string, string | readonly string[]>>>> = {
  whatsapp: { phoneNumberId: 'meta-cloud', fromNumber: 'twilio' },
  booking: {
    builtinReplyTo: 'builtin-freebusy',
    builtinWorkdayStartHour: 'builtin-freebusy',
    builtinWorkdayEndHour: 'builtin-freebusy',
    builtinSlotMinutes: 'builtin-freebusy',
    builtinDays: 'builtin-freebusy',
  },
  'intent-signals': { hiringActorId: 'apify', technologyActorId: 'apify' },
  // Automated invites only: the manual task list never sends one.
  'linkedin-outreach': { dailyInviteCap: ['unipile', 'heyreach'] },
  // Profile search only; HarvestAPI searches posts.
  'linkedin-sourcing': { maxRecordsPerRun: ['apify', 'bright-data'] },
};

/** Provider ids too generic to match a setting by name ("manual" in a title is not the Manual provider). */
const GENERIC_IDS = new Set(['manual', 'builtin', 'bot', 'api', 'default', 'custom']);

/**
 * Whether tool setting `key` of tool `toolId` belongs to provider `p`. In order: the declared
 * owner (`SETTING_OWNERS`), its `baseUrlSetting` (both for every provider id); then, except for
 * generic ids (`GENERIC_IDS`), a key named after it (`unipileDsn`, `heyreachAccountId`,
 * `vapiAssistantId`) or a field whose title names it or its id ("Twenty address (only when you
 * choose Twenty)").
 */
export function ownsSetting(
  p: Pick<ProviderView, 'id' | 'name' | 'vendor'> & { baseUrlSetting?: string | null },
  key: string,
  prop: unknown,
  toolId?: string,
): boolean {
  const declared = toolId ? SETTING_OWNERS[toolId]?.[key] : undefined;
  if (declared !== undefined) return typeof declared === 'string' ? declared === p.id : declared.includes(p.id);
  if (p.baseUrlSetting === key) return true;
  if (GENERIC_IDS.has(p.id)) return false;
  for (const pre of Array.from(new Set([compact(p.id), compact(p.vendor)]))) {
    if (pre !== '' && key.toLowerCase().startsWith(pre) && (key.length === pre.length || /[A-Z_]/.test(key[pre.length]!))) return true;
  }
  const title = isSchemaObj(prop) && typeof prop.title === 'string' ? prop.title : '';
  if (title === '') return false;
  // By its name ("Twenty") or its id ("Calling number (Retell)" for "Retell AI").
  return [plainVendorName(p.name), p.id].some((w) => new RegExp(`(^|[^A-Za-z])${escapeRe(w)}($|[^A-Za-z])`, 'i').test(title));
}

function withProperties(schema: Schema, toolId: string | undefined, keep: (key: string, prop: unknown) => boolean): Schema | null {
  const props = isSchemaObj(schema.properties) ? schema.properties : {};
  const picked = Object.fromEntries(
    Object.entries(props)
      .filter(([k, v]) => keep(k, v))
      .map(([k, v]) => [k, withSettingText(toolId, k, v)]),
  );
  if (Object.keys(picked).length === 0) return null;
  const required = Array.isArray(schema.required) ? schema.required.filter((r) => typeof r === 'string' && r in picked) : [];
  return { type: 'object', properties: picked, ...(required.length ? { required } : {}), additionalProperties: false };
}

/** The settings only provider `p` reads (saved on its own connection), or null when it has none. */
export function providerSettingsSchema(schema: unknown, p: Parameters<typeof ownsSetting>[0], toolId?: string): Schema | null {
  return isSchemaObj(schema) ? withProperties(schema, toolId, (k, v) => ownsSetting(p, k, v, toolId)) : null;
}

/** The tool's settings no provider owns: they apply whichever provider runs. Null when there is none. */
export function sharedSettingsSchema(schema: unknown, providers: readonly Parameters<typeof ownsSetting>[0][], toolId?: string): Schema | null {
  if (!isSchemaObj(schema)) return null;
  const out = withProperties(schema, toolId, (k, v) => !providers.some((p) => ownsSetting(p, k, v, toolId)));
  return out && typeof schema.title === 'string' ? { title: schema.title, ...out } : out;
}

/** The limits a connection without a value of its own takes from the default connection (core tools/router.ts, `SHARED_LIMITS`). */
const SHARED_LIMITS = ['maxCostUsdPerRun', 'maxRecordsPerRun', 'dailyInviteCap'];

/**
 * A provider's `own` settings, where an unsaved limit starts from the one that counts: the default
 * connection's. A form then shows that one, and any other number typed there is a change to save, also
 * the tool's standard value.
 */
export function withDefaultLimits(own: Schema | null, connections: readonly Pick<ConnectionView, 'default' | 'settings'>[] | undefined): Schema | null {
  const saved = connections?.find((c) => c.default)?.settings as Schema | null | undefined;
  const props = own && isSchemaObj(own.properties) ? own.properties : {};
  const limits = SHARED_LIMITS.filter((k) => isSchemaObj(props[k]) && saved?.[k] != null);
  if (limits.length === 0) return own;
  return { ...own, properties: { ...props, ...Object.fromEntries(limits.map((k) => [k, { ...(props[k] as Schema), default: saved![k] }])) } };
}

/**
 * What to write so `stored` becomes `next`, for the settings in `schema`: only the ones that changed
 * (an untouched default stays unsaved). An emptied setting is `null`, which removes it in core; core
 * keeps every setting that is not named.
 */
export function settingsPatch(schema: Schema | null, next: Readonly<Schema>, stored: Readonly<Schema> | null | undefined): Schema {
  const out: Schema = {};
  for (const [k, prop] of Object.entries(schema && isSchemaObj(schema.properties) ? schema.properties : {})) {
    const saved = stored?.[k];
    const current = saved ?? (isSchemaObj(prop) ? prop.default : undefined);
    if (next[k] === undefined) {
      if (saved !== undefined && saved !== null) out[k] = null;
    } else if (JSON.stringify(next[k]) !== JSON.stringify(current)) out[k] = next[k];
  }
  return out;
}

/**
 * Saves what the settings dialog of `providerId` holds. `own` goes to that provider's connection
 * (made when it has none: a provider may need a setting before it can connect). `shared` goes to
 * every connection: core keeps settings per connection and tools read the default's, so all of them
 * hold the same value and it stays when another provider becomes the default. Each write is a
 * `tools.connect`, which merges, checks the connection and leaves the default as it is. A save never
 * allows the new permissions of an updated tool: it keeps waiting until Connect is pressed. Resolves to
 * the tool as the last write returned it, or null when nothing changed.
 */
export async function saveToolSettings(args: {
  toolId: string;
  providerId: string;
  connections: readonly ConnectionView[];
  own: Schema | null;
  shared: Schema | null;
  values: Readonly<Schema>;
}): Promise<ToolView | null> {
  const { toolId, providerId, connections, own, shared, values } = args;
  const storedAt = (id: string) => connectionOf(connections, id)?.settings as Schema | null | undefined;
  const ownPatch = settingsPatch(own, values, storedAt(providerId));
  const ids = [...connections].sort((a, b) => Number(b.default) - Number(a.default)).map((c) => c.providerId);
  if (!ids.includes(providerId) && (ids.length === 0 || Object.keys(ownPatch).length > 0)) ids.push(providerId);
  const anyActive = connections.some((c) => c.state === 'active');
  let view: ToolView | null = null;
  for (const id of ids) {
    const settings = { ...settingsPatch(shared, values, storedAt(id)), ...(id === providerId ? ownPatch : {}) };
    if (Object.keys(settings).length === 0) continue;
    const makeDefault = id === providerId && !anyActive && Object.keys(ownPatch).length > 0;
    view = await api.run('tools.connect', { id: toolId, providerId: id, settings, ...(makeDefault ? { makeDefault: true } : {}) }, { idempotencyKey: newKey() });
  }
  return view;
}
