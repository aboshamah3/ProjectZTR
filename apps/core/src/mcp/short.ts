// Answers an assistant gets in short. The web app keeps the full ones: they come from the same actions.

type Row = Record<string, unknown>;

/** What an assistant needs to choose a tool; logos, brands and settings schemas made this half a megabyte. */
const TOOL_FIELDS = ['id', 'name', 'partOf', 'summary', 'state', 'reason'] as const;

const SHORT: Readonly<Record<string, (output: Row) => Row>> = {
  'tools.list': ({ modules, ...rest }) => ({
    ...rest,
    modules: Array.isArray(modules) ? modules.map((m: Row) => Object.fromEntries(TOOL_FIELDS.filter((f) => m[f] !== undefined).map((f) => [f, m[f]]))) : modules,
  }),
};

/** `output` of action `id` as an assistant gets it. */
export function shortFor(id: string, output: unknown): unknown {
  return Object.hasOwn(SHORT, id) && output !== null && typeof output === 'object' ? SHORT[id]!(output as Row) : output;
}
