import type { Panel } from '@ztr/sdk';

type Schema = Record<string, unknown>;
type Props = Record<string, Schema>;

/** What starts a workflow rule, in words. */
const TRIGGER_LABELS: Record<string, string> = {
  'person.created': 'A contact is added',
  'person.updated': 'A contact changes',
  'reply.received': 'A reply arrives',
  'enquiry.received': 'An enquiry arrives',
  'deal.created': 'A deal is created',
  'deal.moved': 'A deal changes stage',
  'deal.won': 'A deal is won',
  'enrollment.created': 'A contact joins a campaign',
  'enrollment.completed': 'A contact finishes a campaign',
  'enrollment.exited': 'A contact leaves a campaign',
  'message.bounced': 'A message bounces',
  'import.completed': 'An import finishes',
  'webhook.in': 'A webhook comes in',
};

/**
 * Panel forms whose manifest schema a person cannot fill in as it is (the form renderer has no field
 * for it, or shows stored values). Changed here, not in the tool's package; the action and what it
 * accepts stay the same.
 */
const FORM_FIELDS: Readonly<Record<string, (props: Props) => Props>> = {
  'crm-sync-mapping': (props) =>
    Object.fromEntries(Object.entries(props).map(([k, p]) => [k, { ...p, title: String(p.title ?? k).replace(/(?: \(.*\))?: CRM property$/, '') }])),
  'workflow-rules-rule-form': ({ name, trigger, actionType, endpointId, enabled, maxRunsPerHour }) => ({
    name: { ...name },
    trigger: { ...trigger, 'x-labels': TRIGGER_LABELS, description: 'The rule runs every time this happens. To add conditions, ask your AI assistant.' },
    actionType: { ...actionType, 'x-labels': { webhook: 'Send it to a webhook endpoint' } },
    endpointId: {
      ...endpointId,
      title: 'Webhook endpoint',
      description: 'Add one under Webhook endpoints first.',
      'x-options': { kind: 'action', action: 'workflow_rules.endpoints.list', itemsKey: 'endpoints', valueKey: 'id', labelKey: 'name' },
    },
    enabled: { ...enabled },
    maxRunsPerHour: { ...maxRunsPerHour },
  }),
};

/** Columns that only hold an internal name, or nothing (a rule only sends webhooks, so it has no action). */
const INTERNAL_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  'workflow-rules-endpoints': ['secretCredential'],
  'workflow-rules-rules': ['actionId'],
};

/** The panel as the settings dialog shows it. */
export function dialogPanel(panel: Panel): Panel {
  const { view } = panel;
  const fields = FORM_FIELDS[panel.id];
  if (view.type === 'form' && view.schema && fields) {
    const schema = view.schema as Schema;
    const required = panel.id === 'workflow-rules-rule-form' ? [...((schema.required as string[] | undefined) ?? []), 'endpointId'] : schema.required;
    return { ...panel, view: { ...view, schema: { ...schema, ...(required ? { required } : {}), properties: fields((schema.properties ?? {}) as Props) } } } as Panel;
  }
  const hidden = INTERNAL_COLUMNS[panel.id];
  if (view.type === 'table' && hidden) return { ...panel, view: { ...view, columns: view.columns.filter((c) => !hidden.includes(c.key)) } };
  return panel;
}
