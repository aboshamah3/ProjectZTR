// Campaign step kinds. `email` and `wait` are core's; every other kind is declared
// by a channel tool in its manifest (`outreach.steps[]`). Core reads the installed manifests from disk
// and never imports a tool: it validates a tool step's config against the schema the tool points at,
// and review (`review.ts`) runs the step's `eligibility` and `prepare` actions by id.
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { asc } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, type OutreachStep, type ToolStepKind } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { readInstalledManifest, toolDir, type ToolRuntime } from '../tools/install.js';
import { showsInUi } from '../tools/ui-manifest.js';
import { isToolStep, type StepInput } from './campaigns.js';

/** The tool a person installs for a step kind; named in the "install … to use this step" refusal. */
export const STEP_KIND_TOOL_NAME: Readonly<Record<ToolStepKind, string>> = {
  whatsapp_template: 'WhatsApp',
  telegram_message: 'Telegram',
  call: 'Voice',
  linkedin_task: 'LinkedIn outreach',
};

export type JsonSchemaObject = Record<string, unknown>;

/** One declared tool step of an installed tool, whatever the tool's state. */
export interface DeclaredStep extends OutreachStep {
  toolId: string;
  toolName: string;
  state: string;
  shown: boolean;
  configSchema: JsonSchemaObject | null;
}

export const StepTypeView = z.object({
  kind: z.string(),
  title: z.string(),
  toolId: z.string().nullable(),
  channel: z.string(),
  state: z.string(),
  warning: z.string().nullable(),
  configSchema: z.record(z.string(), z.unknown()).nullable(),
});
export type StepTypeView = z.infer<typeof StepTypeView>;

const CORE_TYPES: StepTypeView[] = [
  { kind: 'email', title: 'Email', toolId: null, channel: 'email', state: 'active', warning: null, configSchema: null },
  { kind: 'wait', title: 'Wait', toolId: null, channel: 'none', state: 'active', warning: null, configSchema: null },
];

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The JSON Schema `ref` points at inside the tool directory: `<file>#<JSON pointer>`. A missing,
 * unreadable or escaping reference yields null.
 */
export async function resolveConfigSchema(dir: string, ref: string): Promise<JsonSchemaObject | null> {
  const [path, pointer = ''] = ref.split('#', 2);
  const root = resolve(dir);
  const file = resolve(root, path ?? '');
  if (!file.startsWith(root + sep)) return null;
  let node: unknown;
  try {
    node = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
  for (const raw of pointer.split('/').slice(1)) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isRecord(node) || !Object.prototype.hasOwnProperty.call(node, key)) return null;
    node = node[key];
  }
  return isRecord(node) ? node : null;
}

/** Every step declared by an installed tool, in install order (RLS scopes `tool_install` to the workspace). */
export async function declaredSteps(tx: Tx, rt: ToolRuntime): Promise<DeclaredStep[]> {
  const t = schema.toolInstall;
  const rows = await tx.select().from(t).orderBy(asc(t.createdAt), asc(t.toolId));
  const out: DeclaredStep[] = [];
  for (const row of rows) {
    const dir = toolDir(rt, row.toolId, row.version);
    const manifest = await readInstalledManifest(dir).catch(() => null);
    if (!manifest?.outreach) continue;
    for (const step of manifest.outreach.steps) {
      out.push({
        ...step,
        toolId: row.toolId,
        toolName: manifest.name,
        state: row.state,
        shown: showsInUi(row),
        configSchema: await resolveConfigSchema(dir, step.configSchemaRef),
      });
    }
  }
  return out;
}

/** The tool step for `kind`: an active tool's first, else the first installed one; null when no tool declares it. */
export function pickStep(steps: DeclaredStep[], kind: string): DeclaredStep | null {
  const of = steps.filter((s) => s.kind === kind);
  return of.find((s) => s.state === 'active') ?? of[0] ?? null;
}

/**
 * `campaigns.step_types`: email and wait always, then one row per declared step of every installed
 * tool shown in the app (a `needs_key` tool's step is listed with its state, so the editor can offer
 * "Connect" in place). Tools a person paused are left out.
 */
export async function listStepTypes(tx: Tx, rt: ToolRuntime): Promise<StepTypeView[]> {
  const tools = (await declaredSteps(tx, rt)).filter((s) => s.shown);
  return [
    ...CORE_TYPES.map((t) => ({ ...t })),
    ...tools.map((s) => ({
      kind: s.kind,
      title: s.title,
      toolId: s.toolId,
      channel: s.channel,
      state: s.state,
      warning: s.warning,
      configSchema: s.configSchema,
    })),
  ];
}

/**
 * Save-time check of the tool steps of a campaign: the tool that declares the kind must be installed
 * (any state: a paused tool's campaign still saves and loads), and `config` must match its schema.
 * Throws `invalid_input` naming the step.
 */
export async function validateToolSteps(tx: Tx, rt: ToolRuntime, steps: StepInput[]): Promise<void> {
  if (!steps.some(isToolStep)) return;
  const declared = await declaredSteps(tx, rt);
  for (const [idx, s] of steps.entries()) {
    if (!isToolStep(s)) continue;
    const step = idx + 1;
    const decl = pickStep(declared, s.kind);
    if (!decl) {
      throw new ZtrError('invalid_input', `install ${STEP_KIND_TOOL_NAME[s.kind]} to use this step`, { step, kind: s.kind, reason: 'tool_not_installed' });
    }
    if (!decl.configSchema) {
      throw new ZtrError('invalid_input', `step ${step}: the ${decl.toolName} tool's step settings cannot be read; reinstall the tool`, { step, kind: s.kind });
    }
    let validator: z.ZodType;
    try {
      validator = z.fromJSONSchema(decl.configSchema as Parameters<typeof z.fromJSONSchema>[0]);
    } catch {
      throw new ZtrError('invalid_input', `step ${step}: the ${decl.toolName} tool's step settings schema is not usable`, { step, kind: s.kind });
    }
    const parsed = validator.safeParse(s.config);
    if (!parsed.success) {
      throw new ZtrError('invalid_input', `step ${step} (${decl.title}): ${parsed.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('; ')}`, {
        step,
        kind: s.kind,
        issues: parsed.error.issues,
      });
    }
  }
}
