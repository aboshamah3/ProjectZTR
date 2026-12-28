// Which licences the software of others may have. One rule for `pnpm licences:check` (every production
// dependency) and for the packages of the tools (registry/notices.mjs). Exceptions with a reason:
// licences-allow.json.
export const ALLOWED = [
  'MIT', 'MIT-0', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD',
  'BlueOak-1.0.0', 'Unlicense', 'CC0-1.0', 'Python-2.0',
];

const allowed = new Set(ALLOWED);

/**
 * SPDX expression: "A OR B", "A AND B", parentheses. A trailing "+" is part of the id.
 * @param {string} expr
 * @returns {boolean}
 */
export function isAllowed(expr) {
  const tokens = expr.match(/\(|\)|[^\s()]+/g) ?? [];
  let i = 0;
  const parseOr = () => {
    let v = parseAnd();
    while (tokens[i] === 'OR') { i++; const r = parseAnd(); v = v || r; }
    return v;
  };
  const parseAnd = () => {
    let v = parseAtom();
    while (tokens[i] === 'AND') { i++; const r = parseAtom(); v = v && r; }
    return v;
  };
  const parseAtom = () => {
    const t = tokens[i++];
    if (t === '(') { const v = parseOr(); i++; return v; }
    return t !== undefined && allowed.has(t);
  };
  return tokens.length > 0 && parseOr();
}
