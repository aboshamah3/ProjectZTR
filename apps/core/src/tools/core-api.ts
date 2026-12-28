// The tool API this core implements and the matcher for a manifest's `coreApi` range. Kept apart
// from ui-manifest.ts so install.ts can read it without an import cycle.

/**
 * The tool API this core implements; a manifest's `coreApi` range is matched against it.
 * 2.0.0: the rename (Tools, Campaign, List, Deal, Auto-send limit), its slot and host action IDs,
 * and the `tool.json` package format. A tool built for 1.x is paused as "needs an upgrade".
 * 2.1.0: `providers[].pricing.billing`. A tool built for 2.0.0 works as before.
 */
export const CORE_API = '2.1.0';

const parseVersion = (v: string): [number, number, number] | null => {
  const m = /^(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?$/.exec(v.trim());
  if (!m) return null;
  const n = (x: string | undefined) => (x === undefined || x === 'x' || x === '*' ? 0 : Number(x));
  return [n(m[1]), n(m[2]), n(m[3])];
};
const cmp = (a: [number, number, number], b: [number, number, number]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/**
 * Whether a manifest's `coreApi` range accepts `version` (default CORE_API). Understands the
 * forms manifests use: `^X[.Y[.Z]]`, `~X.Y[.Z]`, `X`, `X.x`, `X.Y.Z` and `>=X[.Y[.Z]]`. Anything
 * else does not match, so the tool is paused instead of loaded against an API it never named.
 */
export function coreApiSatisfied(range: string, version: string = CORE_API): boolean {
  const v = parseVersion(version);
  const r = range.trim();
  if (!v) return false;
  const op = /^(\^|~|>=)?\s*(.+)$/.exec(r);
  if (!op) return false;
  const base = parseVersion(op[2]!);
  if (!base) return false;
  const parts = op[2]!.split('.');
  const pinned = parts.filter((x) => x !== 'x' && x !== '*').length;
  switch (op[1]) {
    case '>=':
      return cmp(v, base) >= 0;
    case '^':
      return v[0] === base[0] && cmp(v, base) >= 0;
    case '~':
      return v[0] === base[0] && (pinned < 2 || v[1] === base[1]) && cmp(v, base) >= 0;
    default:
      // `X`, `X.x`, `X.Y.x`: everything under the pinned parts; `X.Y.Z`: exactly that version.
      return v.slice(0, pinned).every((x, i) => x === base[i]);
  }
}
