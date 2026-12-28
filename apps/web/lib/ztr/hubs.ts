/**
 * Whether the navbar entry `href` is the current destination: the path itself or any page under it
 * (`/settings/tools/x` is Settings, `/contacts?person=1` is Contacts), never a path that only shares
 * a prefix (`/dealsx`).
 */
export function isNavPathActive(pathname: string | null | undefined, href: string | undefined): boolean {
  if (!pathname || !href) return false;
  const path = href.split('?')[0]!;
  return pathname === path || pathname.startsWith(`${path}/`);
}
