/**
 * Package -> action names this host will run. Anything else is refused before the piece
 * code is imported or executed. Widen only with a reviewed manifest entry.
 */
export const ALLOWED: Record<string, string[]> = {
  '@activepieces/piece-hunter': ['verify-email'],
};

export function isAllowed(pkg: string, action: string): boolean {
  return Object.prototype.hasOwnProperty.call(ALLOWED, pkg) && ALLOWED[pkg]!.includes(action);
}

export function isAllowedPackage(pkg: string): boolean {
  return Object.prototype.hasOwnProperty.call(ALLOWED, pkg);
}
