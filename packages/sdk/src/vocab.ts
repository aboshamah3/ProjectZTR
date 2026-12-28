/** One selectable value with the words a person sees. */
export type Choice = { value: string | number; label: string; description?: string; disabledReason?: string };

const COUNTRY_DATA = `AF Afghanistan|AX Åland Islands|AL Albania|DZ Algeria|AS American Samoa|AD Andorra|AO Angola|AI Anguilla|AQ Antarctica|AG Antigua and Barbuda|AR Argentina|AM Armenia|AW Aruba|AU Australia|AT Austria|AZ Azerbaijan|BS Bahamas|BH Bahrain|BD Bangladesh|BB Barbados|BY Belarus|BE Belgium|BZ Belize|BJ Benin|BM Bermuda|BT Bhutan|BO Bolivia|BQ Bonaire, Sint Eustatius and Saba|BA Bosnia and Herzegovina|BW Botswana|BV Bouvet Island|BR Brazil|IO British Indian Ocean Territory|BN Brunei|BG Bulgaria|BF Burkina Faso|BI Burundi|CV Cabo Verde|KH Cambodia|CM Cameroon|CA Canada|KY Cayman Islands|CF Central African Republic|TD Chad|CL Chile|CN China|CX Christmas Island|CC Cocos (Keeling) Islands|CO Colombia|KM Comoros|CG Congo|CD Congo (Democratic Republic)|CK Cook Islands|CR Costa Rica|CI Côte d'Ivoire|HR Croatia|CU Cuba|CW Curaçao|CY Cyprus|CZ Czechia|DK Denmark|DJ Djibouti|DM Dominica|DO Dominican Republic|EC Ecuador|EG Egypt|SV El Salvador|GQ Equatorial Guinea|ER Eritrea|EE Estonia|SZ Eswatini|ET Ethiopia|FK Falkland Islands|FO Faroe Islands|FJ Fiji|FI Finland|FR France|GF French Guiana|PF French Polynesia|TF French Southern Territories|GA Gabon|GM Gambia|GE Georgia|DE Germany|GH Ghana|GI Gibraltar|GR Greece|GL Greenland|GD Grenada|GP Guadeloupe|GU Guam|GT Guatemala|GG Guernsey|GN Guinea|GW Guinea-Bissau|GY Guyana|HT Haiti|HM Heard Island and McDonald Islands|VA Holy See|HN Honduras|HK Hong Kong|HU Hungary|IS Iceland|IN India|ID Indonesia|IR Iran|IQ Iraq|IE Ireland|IM Isle of Man|IL Israel|IT Italy|JM Jamaica|JP Japan|JE Jersey|JO Jordan|KZ Kazakhstan|KE Kenya|KI Kiribati|KP North Korea|KR South Korea|KW Kuwait|KG Kyrgyzstan|LA Laos|LV Latvia|LB Lebanon|LS Lesotho|LR Liberia|LY Libya|LI Liechtenstein|LT Lithuania|LU Luxembourg|MO Macao|MG Madagascar|MW Malawi|MY Malaysia|MV Maldives|ML Mali|MT Malta|MH Marshall Islands|MQ Martinique|MR Mauritania|MU Mauritius|YT Mayotte|MX Mexico|FM Micronesia|MD Moldova|MC Monaco|MN Mongolia|ME Montenegro|MS Montserrat|MA Morocco|MZ Mozambique|MM Myanmar|NA Namibia|NR Nauru|NP Nepal|NL Netherlands|NC New Caledonia|NZ New Zealand|NI Nicaragua|NE Niger|NG Nigeria|NU Niue|NF Norfolk Island|MK North Macedonia|MP Northern Mariana Islands|NO Norway|OM Oman|PK Pakistan|PW Palau|PS Palestine|PA Panama|PG Papua New Guinea|PY Paraguay|PE Peru|PH Philippines|PN Pitcairn|PL Poland|PT Portugal|PR Puerto Rico|QA Qatar|RE Réunion|RO Romania|RU Russia|RW Rwanda|BL Saint Barthélemy|SH Saint Helena, Ascension and Tristan da Cunha|KN Saint Kitts and Nevis|LC Saint Lucia|MF Saint Martin (French part)|PM Saint Pierre and Miquelon|VC Saint Vincent and the Grenadines|WS Samoa|SM San Marino|ST Sao Tome and Principe|SA Saudi Arabia|SN Senegal|RS Serbia|SC Seychelles|SL Sierra Leone|SG Singapore|SX Sint Maarten (Dutch part)|SK Slovakia|SI Slovenia|SB Solomon Islands|SO Somalia|ZA South Africa|GS South Georgia and the South Sandwich Islands|SS South Sudan|ES Spain|LK Sri Lanka|SD Sudan|SR Suriname|SJ Svalbard and Jan Mayen|SE Sweden|CH Switzerland|SY Syria|TW Taiwan|TJ Tajikistan|TZ Tanzania|TH Thailand|TL Timor-Leste|TG Togo|TK Tokelau|TO Tonga|TT Trinidad and Tobago|TN Tunisia|TR Türkiye|TM Turkmenistan|TC Turks and Caicos Islands|TV Tuvalu|UG Uganda|UA Ukraine|AE United Arab Emirates|GB United Kingdom|US United States|UM United States Minor Outlying Islands|UY Uruguay|UZ Uzbekistan|VU Vanuatu|VE Venezuela|VN Vietnam|VG Virgin Islands (British)|VI Virgin Islands (U.S.)|WF Wallis and Futuna|EH Western Sahara|YE Yemen|ZM Zambia|ZW Zimbabwe`;

/** Every officially assigned ISO 3166-1 alpha-2 code with its English short name. */
export const COUNTRIES: readonly Choice[] = COUNTRY_DATA.split('|').map((row) => ({
  value: row.slice(0, 2),
  label: row.slice(3),
}));

const COUNTRY_ALIASES: Record<string, string> = {
  uk: 'GB',
  'great britain': 'GB',
  britain: 'GB',
  england: 'GB',
  usa: 'US',
  'united states of america': 'US',
  america: 'US',
  uae: 'AE',
  turkey: 'TR',
  'czech republic': 'CZ',
  'south korea': 'KR',
  'republic of korea': 'KR',
  russian: 'RU',
  'russian federation': 'RU',
  vietnam: 'VN',
  'viet nam': 'VN',
  'ivory coast': 'CI',
  swaziland: 'SZ',
  macedonia: 'MK',
  'cape verde': 'CV',
  'democratic republic of the congo': 'CD',
  'republic of the congo': 'CG',
  'the netherlands': 'NL',
  holland: 'NL',
  burma: 'MM',
  'east timor': 'TL',
};

const COUNTRY_CODES = new Set(COUNTRIES.map((c) => String(c.value)));
const COUNTRY_BY_NAME = new Map(COUNTRIES.map((c) => [c.label.toLowerCase(), String(c.value)]));

/** An alpha-2 code, an alias (UK, USA, UAE...) or an English name, in any case, to the alpha-2 code; null when unknown. */
export function normalizeCountry(input: string): string | null {
  const s = input.trim();
  if (!s) return null;
  const upper = s.toUpperCase();
  if (/^[A-Z]{2}$/.test(upper) && COUNTRY_CODES.has(upper)) return upper;
  const lower = s.toLowerCase();
  return COUNTRY_ALIASES[lower] ?? COUNTRY_BY_NAME.get(lower) ?? null;
}

/**
 * Canonical seniority values. Provider tables map them: prospeo.ts SENIORITY (c_suite, founder and owner,
 * vp, head, director, manager, senior, entry, intern, partner), people-data-labs.ts sends them lower-case as
 * job_title_levels, rocketreach.ts sends them as management_levels. Lusha takes its own numeric ids and
 * refuses named levels.
 */
export const SENIORITIES: readonly Choice[] = [
  { value: 'owner', label: 'Owner' },
  { value: 'founder', label: 'Founder' },
  { value: 'c_suite', label: 'C-suite' },
  { value: 'partner', label: 'Partner' },
  { value: 'vp', label: 'Vice president' },
  { value: 'head', label: 'Head of' },
  { value: 'director', label: 'Director' },
  { value: 'manager', label: 'Manager' },
  { value: 'senior', label: 'Senior' },
  { value: 'entry', label: 'Entry level' },
  { value: 'intern', label: 'Intern' },
];

/**
 * Department values. The multi-word values (human_resources, customer_success, real_estate, general_management)
 * are snake_case, so each b2b-databases adapter maps them to its vendor's words in its toFilters
 * (tools/b2b-databases/src/providers/*.ts; LeadOcean's from its own catalogue, a value it has no word for is
 * refused). Where a vendor's words are not known yet the adapter sends the value spaced.
 */
export const DEPARTMENTS: readonly Choice[] = [
  { value: 'sales', label: 'Sales' },
  { value: 'marketing', label: 'Marketing' },
  { value: 'engineering', label: 'Engineering' },
  { value: 'product', label: 'Product' },
  { value: 'design', label: 'Design' },
  { value: 'operations', label: 'Operations' },
  { value: 'finance', label: 'Finance' },
  { value: 'human_resources', label: 'Human resources' },
  { value: 'legal', label: 'Legal' },
  { value: 'customer_success', label: 'Customer success' },
  { value: 'support', label: 'Support' },
  { value: 'it', label: 'IT' },
  { value: 'data', label: 'Data' },
  { value: 'consulting', label: 'Consulting' },
  { value: 'education', label: 'Education' },
  { value: 'medical', label: 'Medical and health' },
  { value: 'real_estate', label: 'Real estate' },
  { value: 'media', label: 'Media and communications' },
  { value: 'general_management', label: 'General management' },
];

/**
 * Canonical headcount ranges. prospeo.ts maps them to its own buckets (toBuckets), lusha.ts to min and max
 * (sizeRange), people-data-labs.ts and rocketreach.ts pass them through as typed.
 */
export const EMPLOYEE_RANGES: readonly Choice[] = [
  { value: '1-10', label: '1 to 10 employees' },
  { value: '11-50', label: '11 to 50 employees' },
  { value: '51-200', label: '51 to 200 employees' },
  { value: '201-500', label: '201 to 500 employees' },
  { value: '501-1000', label: '501 to 1,000 employees' },
  { value: '1001-5000', label: '1,001 to 5,000 employees' },
  { value: '5001-10000', label: '5,001 to 10,000 employees' },
  { value: '10001+', label: 'More than 10,000 employees' },
];

export const CURRENCIES: readonly Choice[] = [
  { value: 'USD', label: 'US dollar (USD)' },
  { value: 'EUR', label: 'Euro (EUR)' },
  { value: 'GBP', label: 'British pound (GBP)' },
  { value: 'AED', label: 'UAE dirham (AED)' },
  { value: 'SAR', label: 'Saudi riyal (SAR)' },
  { value: 'EGP', label: 'Egyptian pound (EGP)' },
  { value: 'CAD', label: 'Canadian dollar (CAD)' },
  { value: 'AUD', label: 'Australian dollar (AUD)' },
  { value: 'NZD', label: 'New Zealand dollar (NZD)' },
  { value: 'CHF', label: 'Swiss franc (CHF)' },
  { value: 'SEK', label: 'Swedish krona (SEK)' },
  { value: 'NOK', label: 'Norwegian krone (NOK)' },
  { value: 'DKK', label: 'Danish krone (DKK)' },
  { value: 'PLN', label: 'Polish zloty (PLN)' },
  { value: 'TRY', label: 'Turkish lira (TRY)' },
  { value: 'INR', label: 'Indian rupee (INR)' },
  { value: 'SGD', label: 'Singapore dollar (SGD)' },
  { value: 'HKD', label: 'Hong Kong dollar (HKD)' },
  { value: 'JPY', label: 'Japanese yen (JPY)' },
  { value: 'CNY', label: 'Chinese yuan (CNY)' },
  { value: 'KRW', label: 'South Korean won (KRW)' },
  { value: 'BRL', label: 'Brazilian real (BRL)' },
  { value: 'MXN', label: 'Mexican peso (MXN)' },
  { value: 'ZAR', label: 'South African rand (ZAR)' },
  { value: 'NGN', label: 'Nigerian naira (NGN)' },
];
