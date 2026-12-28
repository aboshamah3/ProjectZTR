// Column → person field mapping for CSV imports.
import { z } from 'zod';

export const PERSON_FIELDS = [
  'email',
  'phone',
  'name',
  'first_name',
  'last_name',
  'title',
  'company',
  'domain',
  'country',
  'timezone',
  'city',
  'linkedin_url',
] as const;
export type PersonField = (typeof PERSON_FIELDS)[number];
export const PersonFieldSchema = z.enum(PERSON_FIELDS);

/** Column titles (normalised: lower case, letters and digits only) recognised per field. */
const ALIASES: Record<PersonField, readonly string[]> = {
  email: ['email', 'emailaddress', 'mail', 'email1', 'workemail', 'businessemail', 'emailadresse', 'correo', 'courriel', 'eposta'],
  phone: ['phone', 'phonenumber', 'telephone', 'tel', 'mobile', 'mobilephone', 'cell', 'workphone', 'telefon', 'telefono'],
  name: ['name', 'fullname', 'contactname', 'contact', 'person', 'displayname'],
  first_name: ['firstname', 'first', 'givenname', 'forename', 'vorname', 'prenom'],
  last_name: ['lastname', 'last', 'surname', 'familyname', 'nachname', 'nom'],
  title: ['title', 'jobtitle', 'position', 'role', 'designation'],
  company: ['company', 'companyname', 'organization', 'organisation', 'account', 'accountname', 'employer', 'firma'],
  domain: ['domain', 'website', 'companywebsite', 'companydomain', 'url', 'web', 'site'],
  country: ['country', 'countrycode', 'land', 'pais', 'pays'],
  timezone: ['timezone', 'tz', 'time zone'],
  city: ['city', 'town', 'stadt', 'ciudad', 'ville'],
  linkedin_url: ['linkedin', 'linkedinurl', 'linkedinprofile', 'personlinkedinurl'],
};

const LOOKUP = new Map<string, PersonField>();
for (const field of PERSON_FIELDS) for (const a of ALIASES[field]) LOOKUP.set(a, field);

function normalise(column: string): string {
  return column
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/** The field a column title names, or null. */
export function fieldForColumn(column: string): PersonField | null {
  const n = normalise(column);
  if (n === '') return null;
  const exact = LOOKUP.get(n);
  if (exact) return exact;
  if (n.includes('email') || n.includes('mail')) return 'email';
  if (n.includes('phone') || n.includes('mobile')) return 'phone';
  if (n.includes('linkedin')) return 'linkedin_url';
  return null;
}

/** True when a cell reads like a column title of a known field. */
export function looksLikeHeader(cell: string): boolean {
  return fieldForColumn(cell) !== null;
}

const EMAIL_LIKE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_LIKE = /^\+?[\d\s().-]{7,}$/;

/**
 * Suggests a field per column from its title. Each field except `email` and `phone` is used at
 * most once (the first column wins). With `sample` rows, untitled columns whose values look like
 * addresses or phone numbers are suggested as `email` / `phone` (headerless files).
 */
export function suggestMapping(columns: string[], sample: string[][] = []): Record<string, PersonField | null> {
  const out: Record<string, PersonField | null> = {};
  const used = new Set<PersonField>();
  columns.forEach((column, i) => {
    let field = fieldForColumn(column);
    if (!field && sample.length > 0) {
      const values = sample.map((r) => (r[i] ?? '').trim()).filter((v) => v !== '');
      if (values.length > 0 && values.every((v) => EMAIL_LIKE.test(v))) field = 'email';
      else if (values.length > 0 && values.every((v) => PHONE_LIKE.test(v))) field = 'phone';
    }
    if (field && field !== 'email' && field !== 'phone') {
      if (used.has(field)) field = null;
      else used.add(field);
    }
    out[column] = field;
  });
  return out;
}
