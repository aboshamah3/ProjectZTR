/**
 * A return address from the URL, when it stays on this site; `fallback` otherwise. It is read the way
 * a browser reads it (tabs dropped, backslashes turned, `.` and `..` resolved) and compared after that,
 * so no spelling of `//elsewhere` gets through.
 */
export function safeReturnPath(raw: string | null, fallback: string): string {
  if (!raw || !raw.startsWith('/')) return fallback;
  const site = 'http://same-site.invalid';
  let url: URL;
  try {
    url = new URL(raw, site);
  } catch {
    return fallback;
  }
  if (url.origin !== site || url.pathname.startsWith('//')) return fallback;
  return `${url.pathname}${url.search}${url.hash}`;
}
