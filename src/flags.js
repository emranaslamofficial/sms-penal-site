// Map SMSBower country names to ISO 3166 two-letter codes (used for flag images).
const display = new Intl.DisplayNames(['en'], { type: 'region' });
const norm = s => String(s).toLowerCase().replace(/\(.*?\)/g, '').replace(/\band\b|&/g, '').replace(/[^a-z]/g, '');

// Old/reserved codes that Intl still names but that have no flag of their own
const SKIP = new Set([
  'UK', 'FX', 'DD', 'YU', 'ZR', 'TP', 'BU', 'CS', 'SU', 'AN', 'NT', 'EU', 'EZ', 'UN', 'QO', 'ZZ', 'XA', 'XB', 'XK',
  'VD', 'YD', 'RH', 'NH', 'DY', 'HV', 'FQ', 'JT', 'MI', 'NQ', 'PC', 'PU', 'PZ', 'WK', 'CT',
]);
const byName = { usa: 'us', uk: 'gb', kosovo: 'xk' };
for (let a = 65; a <= 90; a++) {
  for (let b = 65; b <= 90; b++) {
    const code = String.fromCharCode(a, b);
    if (SKIP.has(code)) continue;
    try {
      const name = display.of(code);
      const key = norm(name);
      if (name && name !== code && !byName[key]) byName[key] = code.toLowerCase();
    } catch { /* not a region */ }
  }
}

// SMSBower names that don't match the standard English names (keyed by SMSBower country id)
const ALIASES = {
  0: 'ru', 14: 'hk', 18: 'cd', 20: 'mo', 25: 'la', 27: 'ci', 62: 'tr', 63: 'cz', 79: 'pg', 85: 'md',
  104: 'tt', 106: 'sz', 108: 'ba', 121: 'bn', 134: 'kn', 146: 're', 150: 'cg', 164: 'lc', 166: 'vc',
  169: 'ag', 178: 'st', 183: 'mk', 188: 'ps', 1002: 'kr', 1333: 'sy',
};

export function countryIso(id, name) {
  return ALIASES[id] || byName[norm(name)] || null;
}

/** Slug SMSBower uses as the key in getTopCountriesByService, e.g. "united-states-virtual". */
export function countrySlug(name) {
  return String(name).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
