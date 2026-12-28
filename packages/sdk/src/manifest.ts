import { z } from 'zod';
import { toJsonSchema } from './json-schema.js';
import type { JsonSchema } from './json-schema.js';
import { ZtrError } from './errors.js';
import { lenient } from './lenient.js';
import { refineSchemaAnnotations } from './options.js';
import { BusinessProfile, PANEL_WARNING_MAX, Panel, panelActionIds } from './panels.js';
import { ProspectingBlock, prospectingActionIds } from './prospecting.js';
import { InboxBlock, inboxActionRefs } from './inbox.js';
import { OutreachBlock, outreachActionRefs } from './outreach.js';

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DIGEST_IMAGE = /@sha256:[0-9a-f]{64}$/;
const Risk = z.enum(['low', 'medium', 'high']);
const Mode = z.enum(['code', 'api', 'sidecar']);
const EffectEnum = z.enum(['read', 'write', 'outbound', 'spend', 'discloses_pii', 'admin']);

/**
 * Webhook signature schemes core verifies (`apps/core/src/ingress/webhooks.ts` registers one
 * verifier per name). A manifest's `webhooks[].verify` names one of them.
 */
export const WEBHOOK_VERIFIERS = [
  'hmac-sha256',
  'hub-signature-256',
  'stripe-signature',
  'telegram-secret-token',
  'calendly-signature',
  'retell-signature',
  'svix',
] as const;
export type WebhookVerifierName = (typeof WEBHOOK_VERIFIERS)[number];

/**
 * Provider egress token: `ctx.fetch` may reach any public host over http or https. Every hop
 * (redirects included, at most 5) is re-checked against the private/loopback/link-local/metadata
 * block and the connection goes to the checked address. Only for a provider with `mode: code` or
 * one that declares `baseUrlSetting` (a user-configured base URL); never a sidecar.
 */
export const PUBLIC_EGRESS = 'public:*';

/**
 * The groups Settings → Tools shows, in this order, with their labels. A manifest names one in
 * `category`; a tool without one falls under `automate` (DEFAULT_TOOL_CATEGORY).
 */
export const TOOL_CATEGORIES = [
  { id: 'find-contacts', label: 'Find contacts' },
  { id: 'find-emails', label: 'Find and verify emails' },
  { id: 'send', label: 'Send messages' },
  { id: 'write', label: 'Write and research' },
  { id: 'book', label: 'Book meetings' },
  { id: 'payments', label: 'Payments' },
  { id: 'sync', label: 'Sync data' },
  { id: 'automate', label: 'Automate and report' },
] as const;
export type ToolCategory = (typeof TOOL_CATEGORIES)[number]['id'];
export const TOOL_CATEGORY_IDS = TOOL_CATEGORIES.map((c) => c.id) as [ToolCategory, ...ToolCategory[]];
export const DEFAULT_TOOL_CATEGORY: ToolCategory = 'automate';

/**
 * The order of the groups inside "Send messages" on the Tools page. A tool that is not listed follows,
 * by name; the groups of every other category are sorted by name. An id without a tool does no harm.
 */
export const SEND_GROUP_ORDER: readonly string[] = [
  'email',
  'sequencers',
  'mailbox-providers',
  'email-deliverability',
  'linkedin-outreach',
  'whatsapp',
  'telegram',
  'voice',
];

/**
 * Tools that are part of a module (tool id -> the id of that module). A part is no module of its own for anybody
 * who installs, updates, removes or counts modules, and its card on the Tools page is in the module's group. It
 * keeps its own id, package, key and connections.
 */
export const PART_OF_MODULE: Readonly<Record<string, string>> = { voyciv: 'sequencers' };

/** The module a tool belongs to: the one it is part of, else itself. */
export function moduleOf(toolId: string): string {
  return Object.hasOwn(PART_OF_MODULE, toolId) ? PART_OF_MODULE[toolId]! : toolId;
}

/** The tools that are part of a module; none for most modules, and none for a part. */
export function partsOf(moduleId: string): string[] {
  return Object.keys(PART_OF_MODULE).filter((id) => PART_OF_MODULE[id] === moduleId);
}

/** Every tool of the module `toolId` belongs to: the module itself first, then its parts. Locks are taken in this order. */
export function moduleMembers(toolId: string): string[] {
  const id = moduleOf(toolId);
  return [id, ...partsOf(id)];
}

/** A tool's id and how it stands, as `tools.list` says it. */
interface MemberState {
  id: string;
  state: string;
  reason?: string | null | undefined;
}

/**
 * A tool that only came with its module: it waits for its key or its setup while another tool of the same module
 * is in use. Nobody is asked to set it up. One that has its key and waits for a check ("run check") is not unused.
 */
export function isUnusedMember(tool: MemberState, all: readonly MemberState[]): boolean {
  if (tool.state !== 'needs_key' && !(tool.state === 'installed' && tool.reason !== 'run check')) return false;
  const others = moduleMembers(tool.id).filter((id) => id !== tool.id);
  return all.some((t) => others.includes(t.id) && (t.state === 'active' || t.state === 'paused'));
}

/** The id of the Tools page group a tool's card is shown in: its module's. */
export const toolGroupId = moduleOf;

/** Sorts the groups of one category: SEND_GROUP_ORDER first, then by name. `id` is the group's own tool. */
export function compareToolGroups(a: { id: string; name: string }, b: { id: string; name: string }): number {
  const rank = (id: string): number => {
    const i = SEND_GROUP_ORDER.indexOf(id);
    return i === -1 ? SEND_GROUP_ORDER.length : i;
  };
  return rank(a.id) - rank(b.id) || a.name.localeCompare(b.name, 'en');
}

/** A logo file inside the tool package: `logos/<name>.svg` or `.png` (no other folder, no `..`). */
export const LOGO_PATH = /^logos\/[a-z0-9][a-z0-9._-]{0,63}\.(svg|png)$/;
const LogoPath = z.string().regex(LOGO_PATH, 'logo must be logos/<name>.svg or logos/<name>.png');

/** One price: the most one call may cost, in USD. `0` means the call is free. */
const Price = z.object({ maxUsd: z.number().nonnegative().finite() }).strict();

/**
 * What a provider's prices are paid with: `money` (each call is billed), `credits` (they come out of a
 * plan the person already pays for) or `none` (nothing is billed). See `providerBilling`.
 */
export const PROVIDER_BILLING = ['money', 'credits', 'none'] as const;
export type ProviderBilling = (typeof PROVIDER_BILLING)[number];

/**
 * What a provider's calls may cost: `default` for every method, `methods` per capability method
 * (`start`, `status`, `count`, `cancel`, …) where it differs. Nothing is free by its name: a method
 * without its own entry costs the default. Core reserves the price against the spend caps before
 * each call (see `methodMaxMicros`).
 */
export const ProviderPricing = z
  .object({
    default: Price,
    methods: z.record(z.string().regex(/^[a-z][A-Za-z0-9]{0,63}$/, 'a pricing method is a capability method name'), Price).optional(),
    /** Where the prices come from (vendor price list, plan, assumptions). */
    note: z.string().min(1).max(300).optional(),
    /** Since tool API 2.1.0. Absent: `money`. */
    billing: z.enum(PROVIDER_BILLING).optional(),
  })
  .strict()
  .refine((p) => p.billing !== 'none' || [p.default, ...Object.values(p.methods ?? {})].every((x) => x.maxUsd === 0), {
    message: 'billing "none" needs every price to be 0',
    path: ['billing'],
  });
export type ProviderPricing = z.infer<typeof ProviderPricing>;

/**
 * How a vendor bills for what this provider uses, as Settings → Tools shows it ("From $49/mo",
 * "Pay per use", "Free plan"). Public list prices only, checked on the vendor's own pricing page
 * (`url`, `checkedOn`): never the per-call maximum in `pricing`, which is core's spend guard.
 * `amount` is the entry price in `currency` per `unit` ("mo", "user/mo", "1,000 credits"); required
 * for `subscription` and `per_seat`, optional for `usage`.
 */
export const LIST_PRICE_MODELS = ['free', 'free_plan', 'subscription', 'per_seat', 'usage', 'included', 'contact'] as const;
export const ListPrice = z
  .object({
    model: z.enum(LIST_PRICE_MODELS),
    amount: z.number().nonnegative().finite().optional(),
    currency: z.enum(['USD', 'EUR', 'GBP']).optional(),
    unit: z.string().min(1).max(40).optional(),
    /** The vendor's public pricing page; https only. */
    url: z
      .url({ protocol: /^https$/, message: 'listPrice.url must be an https URL' })
      .regex(/^https:\/\//, 'listPrice.url must be an https URL')
      .optional(),
    /** The day the price was read from `url` (YYYY-MM-DD). */
    checkedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    /** Billing conditions shown only inside the opened card (credits, limits, what the free plan lacks). */
    note: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine((p) => !(p.model === 'subscription' || p.model === 'per_seat') || p.amount !== undefined, {
    message: 'a subscription or per-seat listPrice needs an amount',
    path: ['amount'],
  });
export type ListPrice = z.infer<typeof ListPrice>;

const Provider = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    name: z.string().min(1),
    mode: Mode,
    auth: z
      .object({
        type: z.enum(['api_key', 'none']),
        /** Fields may carry `x-options` (see `options.ts`); they are validated here. */
        credentialSchema: z.record(z.string(), z.unknown()).superRefine(refineSchemaAnnotations('auth.credentialSchema')).optional(),
      })
      .strict()
      .optional(),
    egress: z.array(z.string()),
    /**
     * Name of the tool setting that holds a user-configured base URL (a self-hosted instance).
     * Declaring it allows the `public:*` egress token on a non-code provider.
     */
    baseUrlSetting: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/).optional(),
    image: z.string().regex(DIGEST_IMAGE, 'image must be digest-pinned (@sha256:<64 hex>)').optional(),
    memoryMb: z.number().int().positive().optional(),
    risk: Risk.optional(),
    license: z.string().optional(),
    requires: z.array(z.string()).optional(),
    /** Exactly one provider is marked when a manifest has more than one; never a sidecar. */
    recommended: z.boolean().optional(),
    /**
     * Marks our pick of the tool's group on the Tools page: this line is the reason shown with "Our pick".
     * A `recommended` provider without it is only the default at install. At most one pick per shown
     * group (`toolGroupId`); a test in `registry/` holds the table.
     */
    recommendedReason: z.string().min(1).max(120).optional(),
    /** The vendor's sign-up page ("Get a key"); https only. */
    signupUrl: z
      .url({ protocol: /^https$/, message: 'signupUrl must be an https URL' })
      .regex(/^https:\/\//, 'signupUrl must be an https URL')
      .optional(),
    /**
     * The vendor this provider belongs to (lowercase slug). Providers of one vendor share one key
     * (credential `vendor.<vendor>`). Default: the provider's id (see `providerVendor`).
     */
    vendor: z.string().regex(/^[a-z][a-z0-9-]*$/, 'vendor must be a lowercase slug').optional(),
    /** A deeper, direct API-key page of the vendor; https only. The card prefers it over `signupUrl`. */
    keyUrl: z
      .url({ protocol: /^https$/, message: 'keyUrl must be an https URL' })
      .regex(/^https:\/\//, 'keyUrl must be an https URL')
      .optional(),
    /** One line on the provider card: what this provider is best for. */
    bestFor: z.string().min(1).max(120).optional(),
    /** One line on the provider card: what it costs. */
    priceNote: z.string().min(1).max(120).optional(),
    /** The vendor's plain name on a Settings → Tools card ("Apollo", not "Apollo (your own key)"). */
    shortName: z.string().min(1).max(40).optional(),
    /** One plain line on the card, verb first, 5 to 9 words: what it helps the person do. */
    tagline: z.string().min(1).max(80).optional(),
    /** The vendor's public entry price (see `ListPrice`). */
    listPrice: ListPrice.optional(),
    /**
     * The most each call may cost (see `ProviderPricing`). Optional so manifests installed before
     * it existed still load; core then uses `limits.default.maxCostUsdPerRun`, and refuses a call
     * to a provider with neither.
     */
    pricing: ProviderPricing.optional(),
    /**
     * The prospecting filter fields (property keys of the source's filters schema) this provider
     * supports. Absent: all of them.
     */
    filterFields: z.array(z.string()).max(40).optional(),
    /** The provider's (vendor's) logo inside the package (`logos/<name>.svg`); a letter tile without one. */
    logo: LogoPath.optional(),
  })
  .strict()
  .refine((p) => p.mode !== 'sidecar' || p.image !== undefined, {
    message: 'a sidecar provider requires a digest-pinned image',
    path: ['image'],
  })
  .refine((p) => !(p.mode === 'sidecar' && p.recommended === true), {
    message: 'a sidecar provider cannot be the recommended provider',
    path: ['recommended'],
  })
  .refine((p) => p.egress.every((e) => !e.toLowerCase().startsWith('public:') || e === PUBLIC_EGRESS), {
    message: `the only public egress token is "${PUBLIC_EGRESS}"`,
    path: ['egress'],
  })
  .refine(
    (p) => !p.egress.includes(PUBLIC_EGRESS) || (p.mode !== 'sidecar' && (p.mode === 'code' || p.baseUrlSetting !== undefined)),
    {
      message: `"${PUBLIC_EGRESS}" egress needs mode "code" or a baseUrlSetting (a user-configured base URL)`,
      path: ['egress'],
    },
  );

const Limits = z
  .object({
    perDay: z.number().int().positive().optional(),
    perRun: z.number().int().positive().optional(),
    maxCostUsdPerRun: z.number().positive().optional(),
  })
  .strict();

/**
 * How one emitted event shows on a person's timeline. `title` may use `{{field}}` from the event
 * payload (a missing field renders as an empty string, see renderTimelineTitle); `link` names the
 * hub the entry opens. Every `type` must be in `events.emits`.
 */
export const TimelineEntry = z
  .object({
    type: z.string().min(1),
    title: z.string().min(1).max(200),
    icon: z.string().min(1).max(50).optional(),
    link: z.enum(['inbox', 'campaign', 'deal']).optional(),
  })
  .strict();
export type TimelineEntry = z.infer<typeof TimelineEntry>;

/**
 * Renders a timeline title: each `{{field}}` takes the payload's top-level value. A missing,
 * null or non-scalar field renders as an empty string, never `undefined`, and the result is
 * trimmed of the spaces a missing field leaves behind.
 */
export function renderTimelineTitle(title: string, payload: unknown): string {
  const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {};
  return title
    .replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_m, field: string) => {
      const v = p[field];
      return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
    })
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const ManifestShape = z
  .object({
    manifestVersion: z.literal(1),
    id: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/),
    name: z.string().min(1),
    summary: z.string().min(1),
    version: z.string().regex(SEMVER),
    coreApi: z.string().min(1),
    kind: z.enum(['embedded', 'connector', 'hybrid']),
    /** The Settings → Tools group it shows in (TOOL_CATEGORIES); absent: `automate`. */
    category: z.enum(TOOL_CATEGORY_IDS).optional(),
    /** The tool's own icon inside the package (`logos/<name>.svg`); a letter tile without one. */
    logo: LogoPath.optional(),
    license: z.string().min(1),
    provides: z.array(z.string().regex(/^[a-z][a-z0-9.]*@\d+$/)),
    providers: z.array(Provider).min(1),
    entry: z.string().min(1),
    settings: z.object({ $ref: z.string() }).strict().optional(),
    migrations: z.string().optional(),
    prompts: z.string().optional(),
    risk: Risk,
    sourceRights: z.enum(['user_attested', 'first_party', 'provider_licensed']).optional(),
    limits: z.object({ default: Limits }).strict().optional(),
    events: z
      .object({ emits: z.array(z.string()), consumes: z.array(z.string()), timeline: z.array(TimelineEntry).optional() })
      .strict()
      .optional(),
    webhooks: z
      .array(z.object({ slug: z.string().min(1), verify: z.enum(WEBHOOK_VERIFIERS) }).strict())
      .optional(),
    actions: z.array(
      z
        .object({
          id: z.string().min(1),
          title: z.string().min(1),
          effects: z.array(EffectEnum),
          mcp: z.enum(['listed', 'hidden']).optional(),
        })
        .strict(),
    ),
    ui: z.array(Panel),
    /** Sources the Prospecting hub shows as tabs (see `ProspectingSource`). */
    prospecting: ProspectingBlock.optional(),
    /** Channels the Inbox hub shows as tabs beside Email (see `InboxChannel`). */
    inbox: InboxBlock.optional(),
    /** Campaign step kinds this tool runs (see `OutreachStep`). */
    outreach: OutreachBlock.optional(),
    wizard: z
      .object({ recommendedFor: z.array(BusinessProfile), order: z.number().int().optional() })
      .strict()
      .optional(),
  })
  .strict();

type ManifestShape = z.infer<typeof ManifestShape>;

function checkPanels(m: ManifestShape, ctx: z.core.$RefinementCtx<ManifestShape>): void {
  const declared = new Set(m.actions.map((a) => a.id));
  const tabs = new Map<string, { title: string; slot: string }>();
  m.ui.forEach((panel, i) => {
    if (panel.group !== undefined && panel.slot !== 'person.detail.tabs') {
      ctx.addIssue({
        code: 'custom',
        path: ['ui', i, 'group'],
        message: `panel "${panel.id}": group is only allowed on person.detail.tabs`,
      });
    }
    if (panel.warning !== undefined && panel.warning.length > PANEL_WARNING_MAX) {
      ctx.addIssue({
        code: 'custom',
        path: ['ui', i, 'warning'],
        message: `panel "${panel.id}": warning is longer than ${PANEL_WARNING_MAX} characters`,
      });
    }
    if (panel.tab) {
      const seen = tabs.get(panel.tab.id);
      if (!seen) tabs.set(panel.tab.id, { title: panel.tab.title, slot: panel.slot });
      else if (seen.title !== panel.tab.title || seen.slot !== panel.slot) {
        ctx.addIssue({
          code: 'custom',
          path: ['ui', i, 'tab'],
          message: `panel "${panel.id}": tab "${panel.tab.id}" is already used with title "${seen.title}" in slot ${seen.slot}`,
        });
      }
    }
    for (const id of panelActionIds(panel)) {
      if (!declared.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['ui', i, 'view'],
          message: `panel "${panel.id}" references undeclared action "${id}"`,
        });
      }
    }
  });
}

/**
 * Prospecting sources: unique ids, no `save` on a signal source (signals attach to contacts you
 * already have), and every action a source names is declared in `actions[]`.
 */
function checkProspecting(m: ManifestShape, ctx: z.core.$RefinementCtx<ManifestShape>): void {
  if (!m.prospecting) return;
  const declared = new Set(m.actions.map((a) => a.id));
  const ids = new Set<string>();
  m.prospecting.sources.forEach((source, i) => {
    if (ids.has(source.id)) {
      ctx.addIssue({ code: 'custom', path: ['prospecting', 'sources', i, 'id'], message: `prospecting source "${source.id}" is declared twice` });
    }
    ids.add(source.id);
    if (source.resultKind === 'signal' && source.actions.save !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['prospecting', 'sources', i, 'actions', 'save'],
        message: `prospecting source "${source.id}": a signal source has no save action`,
      });
    }
    for (const id of prospectingActionIds(source)) {
      if (!declared.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['prospecting', 'sources', i, 'actions'],
          message: `prospecting source "${source.id}" references undeclared action "${id}"`,
        });
      }
    }
  });
}

/**
 * Inbox channels: unique ids, no `reply` on a read-only channel, and every action a channel names
 * is declared in `actions[]`.
 */
/** Every `events.timeline[].type` is an event the tool emits, and is listed once. */
function checkTimeline(m: ManifestShape, ctx: z.core.$RefinementCtx<ManifestShape>): void {
  const timeline = m.events?.timeline;
  if (!timeline) return;
  const emits = new Set(m.events?.emits ?? []);
  const seen = new Set<string>();
  timeline.forEach((entry, i) => {
    if (!emits.has(entry.type)) {
      ctx.addIssue({
        code: 'custom',
        path: ['events', 'timeline', i, 'type'],
        message: `timeline type "${entry.type}" is not in events.emits`,
      });
    }
    if (seen.has(entry.type)) {
      ctx.addIssue({ code: 'custom', path: ['events', 'timeline', i, 'type'], message: `timeline type "${entry.type}" is listed twice` });
    }
    seen.add(entry.type);
  });
}

function checkInbox(m: ManifestShape, ctx: z.core.$RefinementCtx<ManifestShape>): void {
  if (!m.inbox) return;
  const declared = new Set(m.actions.map((a) => a.id));
  const ids = new Set<string>();
  m.inbox.channels.forEach((channel, i) => {
    const at = ['inbox', 'channels', i];
    if (ids.has(channel.id)) {
      ctx.addIssue({ code: 'custom', path: [...at, 'id'], message: `inbox channel "${channel.id}" is declared twice` });
    }
    ids.add(channel.id);
    if (channel.readOnly && channel.actions.reply !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: [...at, 'actions', 'reply'],
        message: `inbox channel "${channel.id}": a read-only channel has no reply action`,
      });
    }
    for (const { field, id } of inboxActionRefs(channel)) {
      if (!declared.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: [...at, 'actions', field],
          message: `inbox channel "${channel.id}": actions.${field} references undeclared action "${id}"`,
        });
      }
    }
  });
}

/**
 * Outreach steps: each kind declared once, and `eligibility` and `prepare` are declared in
 * `actions[]` as read-only actions (review runs them before anything is approved).
 */
function checkOutreach(m: ManifestShape, ctx: z.core.$RefinementCtx<ManifestShape>): void {
  if (!m.outreach) return;
  const declared = new Map(m.actions.map((a) => [a.id, a]));
  const kinds = new Set<string>();
  m.outreach.steps.forEach((step, i) => {
    const at = ['outreach', 'steps', i];
    if (kinds.has(step.kind)) {
      ctx.addIssue({ code: 'custom', path: [...at, 'kind'], message: `outreach step "${step.kind}" is declared twice` });
    }
    kinds.add(step.kind);
    for (const { field, id } of outreachActionRefs(step)) {
      const action = declared.get(id);
      if (!action) {
        ctx.addIssue({ code: 'custom', path: [...at, field], message: `outreach step "${step.kind}": ${field} references undeclared action "${id}"` });
      } else if (action.effects.length === 0 || !action.effects.every((e) => e === 'read')) {
        ctx.addIssue({ code: 'custom', path: [...at, field], message: `outreach step "${step.kind}": ${field} action "${id}" must be read-only` });
      }
    }
  });
}

/** A manifest with more than one provider marks exactly one `recommended` (sidecars are refused per provider). */
function checkRecommended(m: ManifestShape, ctx: z.core.$RefinementCtx<ManifestShape>): void {
  const marked = m.providers.filter((p) => p.recommended === true).length;
  if (m.providers.length > 1 && marked === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['providers'],
      message: 'a manifest with more than one provider must mark exactly one as recommended',
    });
  }
  if (marked > 1) {
    ctx.addIssue({ code: 'custom', path: ['providers'], message: `exactly one provider may be recommended, ${marked} are` });
  }
}

export const ManifestV1 = ManifestShape.superRefine((m, ctx) => {
  checkPanels(m, ctx);
  checkProspecting(m, ctx);
  checkInbox(m, ctx);
  checkOutreach(m, ctx);
  checkTimeline(m, ctx);
  checkRecommended(m, ctx);
});
export type ManifestV1 = z.infer<typeof ManifestV1>;

/**
 * Reader for tool.json files already installed on disk. Same shape and per-provider rules as
 * ManifestV1, without the "exactly one recommended" rule, so tools installed before that field
 * existed still load and can be upgraded; and an unknown field is dropped (`lenient`), so tools made
 * for a newer tool API still load. Our build checks with ManifestV1; core reads a downloaded package
 * with `lenient(ManifestV1)`.
 */
export const InstalledManifestV1 = lenient(
  ManifestShape.superRefine((m, ctx) => {
    checkPanels(m, ctx);
    checkProspecting(m, ctx);
    checkInbox(m, ctx);
    checkOutreach(m, ctx);
    checkTimeline(m, ctx);
  }),
);

/** The provider's vendor slug: its declared `vendor`, else its own id. */
export function providerVendor(p: { id: string; vendor?: string | undefined }): string {
  return p.vendor ?? p.id;
}

/**
 * The recommended provider's id: the marked one, or the only one. For an installed manifest
 * that predates the field, the first provider that is not a sidecar (else the first).
 */
export function recommendedProviderId(manifest: Pick<ManifestV1, 'providers'>): string {
  const ps = manifest.providers;
  const chosen = ps.find((p) => p.recommended === true) ?? ps.find((p) => p.mode !== 'sidecar') ?? ps[0];
  if (!chosen) throw new ZtrError('invalid_input', 'a manifest needs at least one provider');
  return chosen.id;
}

const usdToMicros = (usd: number): number => Math.round(usd * 1_000_000);

/**
 * The most one call of `method` on provider `providerId` may cost, in micro-USD: the provider's
 * price for that method, else its default price, else (a manifest from before `pricing`) the
 * tool's `limits.default.maxCostUsdPerRun`. `null` when none is declared: core refuses the call.
 */
export function methodMaxMicros(m: Pick<ManifestV1, 'providers' | 'limits'>, providerId: string, method?: string): number | null {
  const pricing = m.providers.find((p) => p.id === providerId)?.pricing;
  if (pricing) {
    const own = method !== undefined && Object.prototype.hasOwnProperty.call(pricing.methods ?? {}, method) ? pricing.methods![method] : undefined;
    return usdToMicros((own ?? pricing.default).maxUsd);
  }
  const usd = m.limits?.default.maxCostUsdPerRun;
  return usd !== undefined ? usdToMicros(usd) : null;
}

/** What provider `providerId` is paid with: its declared `pricing.billing`, else `money`. */
export function providerBilling(m: Pick<ManifestV1, 'providers'>, providerId: string): ProviderBilling {
  return m.providers.find((p) => p.id === providerId)?.pricing?.billing ?? 'money';
}

export function manifestJsonSchema(): JsonSchema {
  return toJsonSchema(ManifestV1, 'input');
}
