// Canonical forms of contact points: the matching key everything downstream (dedupe,
// suppression fingerprints, imports) relies on. Keep these rules small and stable.
import { domainToASCII } from 'node:url';
import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';

const LOCAL_PART = /^[^\s@"(),:;<>[\]\\]+$/;
const DOMAIN_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * Trim, strip a trailing dot, lowercase, punycode the domain. Keeps `+tag` and dots: no
 * provider-specific rules. Returns null when the input is not an address.
 */
export function canonicalEmail(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  while (s.endsWith('.')) s = s.slice(0, -1);
  s = s.toLowerCase();
  const at = s.indexOf('@');
  if (at <= 0 || at !== s.lastIndexOf('@')) return null;
  const local = s.slice(0, at);
  const domainRaw = s.slice(at + 1);
  if (!LOCAL_PART.test(local) || local.length > 64) return null;
  if (domainRaw.length === 0 || /\s/.test(domainRaw)) return null;
  const domain = domainToASCII(domainRaw);
  if (!domain || domain.length > 253) return null;
  const labels = domain.split('.');
  if (labels.length < 2 || !labels.every((l) => DOMAIN_LABEL.test(l))) return null;
  return `${local}@${domain}`;
}

/** E.164 via libphonenumber-js; null when not parseable or not a valid number. */
export function canonicalPhone(raw: string, defaultCountry?: string): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const country = defaultCountry ? (defaultCountry.toUpperCase() as CountryCode) : undefined;
  try {
    const parsed = parsePhoneNumberFromString(raw.trim(), country);
    if (!parsed || !parsed.isValid()) return null;
    return parsed.number;
  } catch {
    return null;
  }
}

/** LinkedIn's member ids (`ACoAA…`, `ACwAA…`) are case-sensitive; vanity names are not. */
const LINKEDIN_MEMBER_ID = /^AC[A-Za-z0-9_-]{20,}$/;

/**
 * A LinkedIn person profile URL as `linkedin.com/in/<name>`: any linkedin.com host (www, country,
 * mobile), with or without scheme, query, fragment, trailing slash or a sub-page (`/en`,
 * `/details/…`). The vanity name is percent-decoded and lowercased; a member id keeps its case.
 * Null for anything that is not a person profile (company pages, posts, Sales Navigator links).
 */
export function canonicalLinkedinUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (s === '') return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host !== 'linkedin.com' && !host.endsWith('.linkedin.com')) return null;
  const m = /^\/in\/([^/]+)(?:\/.*)?$/.exec(url.pathname);
  if (!m) return null;
  let name: string;
  try {
    name = decodeURIComponent(m[1]!).trim();
  } catch {
    return null;
  }
  if (name === '' || /[\s/?#]/.test(name)) return null;
  if (!LINKEDIN_MEMBER_ID.test(name)) name = name.toLowerCase();
  return `linkedin.com/in/${name}`;
}

/** Lowercased, punycoded domain without a trailing dot; null when not a domain. */
export function canonicalDomain(raw: string): string | null {
  const probe = canonicalEmail(`x@${raw}`);
  return probe ? probe.slice(2) : null;
}
