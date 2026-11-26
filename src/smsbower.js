// SMSBower API client. Docs: https://smsbower.app/api/?page=client
// Every call is GET handler_api.php?api_key=...&action=...
// Errors come back as plain-text codes (BAD_KEY, NO_NUMBERS, ...), not HTTP status codes.
import { config } from './config.js';

const KNOWN_ERRORS = new Set([
  'BAD_KEY', 'BAD_ACTION', 'BAD_SERVICE', 'BAD_COUNTRY', 'BAD_STATUS', 'NO_ACTIVATION',
  'EARLY_CANCEL_DENIED', 'NO_NUMBERS', 'NO_BALANCE', 'WRONG_MAX_PRICE', 'BANNED', 'ERROR_SQL',
]);

export class SmsBowerError extends Error {
  constructor(code, raw) {
    super(code);
    this.code = code;
    this.raw = raw;
  }
}

// Messages that are safe to show to end users
export function userMessage(err) {
  switch (err?.code) {
    case 'NO_NUMBERS': return 'No numbers available for this country right now. Try another country.';
    case 'WRONG_MAX_PRICE': return 'Price changed. Please refresh and try again.';
    case 'EARLY_CANCEL_DENIED': return 'You can cancel only 2 minutes after buying the number.';
    case 'BAD_SERVICE': return 'This service is not available.';
    case 'BAD_COUNTRY': return 'This country is not available.';
    case 'NO_ACTIVATION': return 'Activation not found.';
    default: return 'Provider is temporarily unavailable. Please try again shortly.';
  }
}

function looksLikeError(text) {
  const head = text.split(':')[0].trim();
  return KNOWN_ERRORS.has(head) ? head : null;
}

// ---------------------------------------------------------------- real client
async function call(action, params = {}) {
  const url = new URL(config.apiUrl);
  url.searchParams.set('api_key', config.apiKey);
  url.searchParams.set('action', action);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  const text = (await res.text()).trim();
  const errCode = looksLikeError(text);
  if (errCode) throw new SmsBowerError(errCode, text);
  if (!res.ok) throw new SmsBowerError('HTTP_' + res.status, text);
  return text;
}

// ---- Email activations: JSON API at https://smsbower.page/api/mail/*  -> { status: 1, ... } or { status: 0, error }
async function mailCall(path, params = {}) {
  const url = new URL('/api/mail/' + path, new URL(config.apiUrl).origin);
  url.searchParams.set('api_key', config.apiKey);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  const text = (await res.text()).trim();
  let d;
  try { d = JSON.parse(text); } catch { throw new SmsBowerError('BAD_RESPONSE', `mail/${path}: ${text.slice(0, 200)}`); }
  if (d && (d.status === 0 || d.status === '0')) {
    const msg = String(d.error || 'error');
    const code = /no mails/i.test(msg) ? 'NO_NUMBERS'
      : /insufficient balance/i.test(msg) ? 'NO_BALANCE'
      : /not been received|not received/i.test(msg) ? 'WAIT'
      : /canceled|cancelled/i.test(msg) ? 'CANCELLED'
      : /no activation|not found|pass mail id/i.test(msg) ? 'NO_ACTIVATION'
      : /bad actual activation status/i.test(msg) ? 'BAD_STATUS'
      : 'MAIL_ERROR';
    throw new SmsBowerError(code, msg);
  }
  return d;
}

function parseJson(text, action) {
  try {
    return JSON.parse(text);
  } catch {
    throw new SmsBowerError('BAD_RESPONSE', `${action}: ${text.slice(0, 200)}`);
  }
}

const real = {
  async getBalance() {
    const text = await call('getBalance');
    const m = text.match(/^ACCESS_BALANCE:([\d.]+)/);
    if (!m) throw new SmsBowerError('BAD_RESPONSE', text);
    return Number(m[1]);
  },

  /** -> [{ code, name }] */
  async getServices() {
    const data = parseJson(await call('getServicesList'), 'getServicesList');
    const list = Array.isArray(data) ? data : data.services || [];
    return list.map(s => ({ code: String(s.code).trim(), name: String(s.name || s.code).trim() }));
  },

  /** -> [{ id, name }] (the API returns either an array or an object keyed by id) */
  async getCountries() {
    const data = parseJson(await call('getCountries'), 'getCountries');
    const list = Array.isArray(data) ? data : Object.values(data);
    return list
      .filter(c => c && c.id !== undefined)
      .map(c => ({ id: String(c.id), name: String(c.eng || c.name || c.rus || c.id).trim() }));
  },

  /**
   * Prices for one service in every country -> [{ country, cost, count }] (cost in USD).
   * Uses getPricesV2 (every price level per country) so `cost` is the real "from" price.
   * Plain getPrices only returns the most expensive level. Price levels with just 1-2 numbers
   * left often sell out before the order lands, so the cheapest level with 3+ numbers is used when there is one.
   */
  async getPrices(service) {
    try {
      const data = parseJson(await call('getPricesV2', { service }), 'getPricesV2');
      const out = [];
      for (const [country, services] of Object.entries(data || {})) {
        const levels = Object.entries(services?.[service] || {})
          .map(([price, count]) => ({ cost: Number(price), count: Number(count) || 0 }))
          .filter(l => l.cost > 0 && l.count > 0)
          .sort((a, b) => a.cost - b.cost);
        if (!levels.length) continue;
        const pick = levels.find(l => l.count >= 3) || levels[0];
        out.push({ country: String(country), cost: pick.cost, count: levels.reduce((n, l) => n + l.count, 0) });
      }
      if (out.length) return out;
    } catch (err) {
      if (err.code === 'BAD_SERVICE') throw err;
      // fall through to the older endpoint
    }
    const data = parseJson(await call('getPrices', { service }), 'getPrices');
    const out = [];
    for (const [country, services] of Object.entries(data || {})) {
      const p = services?.[service];
      if (!p) continue;
      const cost = Number(p.cost ?? p.price);
      const count = Number(p.count ?? 0);
      if (cost > 0) out.push({ country: String(country), cost, count });
    }
    return out;
  },

  /** Every partner's price for one service+country -> [{ providerId, cost, count }] */
  async getProviderPrices(service, country) {
    const data = parseJson(await call('getPricesV3', { service, country }), 'getPricesV3');
    const list = data?.[country]?.[service] || {};
    return Object.entries(list)
      .map(([id, p]) => ({ providerId: String(p.provider_id ?? id), cost: Number(p.price), count: Number(p.count) || 0 }))
      .filter(p => p.cost > 0);
  },

  /** Gold-ranked partners in the top countries -> { countrySlug: [{ providerId, cost, count }] } */
  async getGoldPartners(service) {
    const data = parseJson(await call('getTopCountriesByService', { service }), 'getTopCountriesByService');
    const out = {};
    for (const [slug, partners] of Object.entries(data || {})) {
      out[slug] = Object.entries(partners || {})
        .map(([id, p]) => ({ providerId: String(id), cost: Number(p.price), count: Number(p.count) || 0 }))
        .filter(p => p.cost > 0);
    }
    return out;
  },

  /** Email services -> [{ code, name }] */
  async getMailServices() {
    const data = parseJson(await call('getMailServicesList'), 'getMailServicesList');
    return (data.services || []).map(x => ({ code: String(x.code).trim(), name: String(x.name || x.code).trim() }));
  },

  /** Email prices for every service and domain -> { service: { domain: { cost, count } } } */
  async getMailPrices() {
    const d = await mailCall('getPriceRests');
    const out = {};
    for (const [svc, domains] of Object.entries(d.data || {})) {
      for (const [domain, p] of Object.entries(domains || {})) {
        const cost = Number(p.price), count = Number(p.count) || 0;
        if (cost > 0) (out[svc] ||= {})[domain] = { cost, count };
      }
    }
    return out;
  },

  /** Buy an email address. -> { activationId, phoneNumber (= the email), activationCost } */
  async buyMail(service, domain, maxPrice) {
    const d = await mailCall('getActivation', { service, domain, maxPrice });
    if (!d.mailId || !d.mail) throw new SmsBowerError('BAD_RESPONSE', JSON.stringify(d).slice(0, 200));
    return { activationId: String(d.mailId), phoneNumber: String(d.mail), activationCost: Number(maxPrice) || null };
  },

  /** -> { state: 'WAIT' | 'OK' | 'CANCEL', code? } */
  async getMailCode(mailId) {
    try {
      const d = await mailCall('getCode', { mailId });
      return d.code ? { state: 'OK', code: String(d.code) } : { state: 'WAIT' };
    } catch (err) {
      if (err.code === 'WAIT') return { state: 'WAIT' };
      if (err.code === 'CANCELLED') return { state: 'CANCEL' };
      throw err;
    }
  },

  /** status: 2 cancel, 5 wait for another code, 3 complete */
  async setMailStatus(id, status) { return mailCall('setStatus', { id, status }); },

  /** Buy a number. -> { activationId, phoneNumber, activationCost } */
  async getNumber(service, country, maxPrice, providerId) {
    const text = await call('getNumberV2', { service, country, maxPrice, providerIds: providerId });
    const data = parseJson(text, 'getNumberV2');
    if (!data.activationId || !data.phoneNumber) throw new SmsBowerError('BAD_RESPONSE', text);
    return {
      activationId: String(data.activationId),
      phoneNumber: String(data.phoneNumber),
      activationCost: Number(data.activationCost) || null,
    };
  },

  /** -> { state: 'WAIT' | 'RETRY' | 'OK' | 'CANCEL', code? } */
  async getStatus(id) {
    const text = await call('getStatus', { id });
    if (text.startsWith('STATUS_OK:')) return { state: 'OK', code: text.slice('STATUS_OK:'.length) };
    if (text.startsWith('STATUS_WAIT_RETRY')) return { state: 'RETRY', code: text.split(':').slice(1).join(':') };
    if (text.startsWith('STATUS_WAIT_CODE')) return { state: 'WAIT' };
    if (text.startsWith('STATUS_CANCEL')) return { state: 'CANCEL' };
    return { state: 'WAIT', raw: text };
  },

  /** status: 1 ready, 3 another code, 6 complete, 8 cancel. Returns the raw response. */
  async setStatus(id, status) {
    return call('setStatus', { id, status });
  },
};

// ---------------------------------------------------------------- mock client
// Simulates SMSBower: a code "arrives" ~15s after buying. Handy for testing the whole site for free.
const mockActivations = new Map();
let mockSeq = 100000;
const MOCK_SERVICES = [
  { code: 'wa', name: 'WhatsApp' }, { code: 'tg', name: 'Telegram' }, { code: 'go', name: 'Google / Gmail' },
  { code: 'fb', name: 'Facebook' }, { code: 'ig', name: 'Instagram' }, { code: 'tw', name: 'Twitter / X' },
  { code: 'ds', name: 'Discord' }, { code: 'tk', name: 'TikTok' },
];
const MOCK_COUNTRIES = [
  { id: '187', name: 'USA' }, { id: '16', name: 'United Kingdom' }, { id: '22', name: 'India' },
  { id: '6', name: 'Indonesia' }, { id: '66', name: 'Pakistan' }, { id: '43', name: 'Germany' },
];

const mock = {
  async getBalance() { return 25.5; },
  async getServices() { return MOCK_SERVICES; },
  async getCountries() { return MOCK_COUNTRIES; },
  async getPrices(service) {
    if (!MOCK_SERVICES.some(s => s.code === service)) throw new SmsBowerError('BAD_SERVICE');
    return MOCK_COUNTRIES.map((c, i) => ({ country: c.id, cost: 0.05 + i * 0.07, count: i === 4 ? 0 : 50 + i * 30 }));
  },
  async getProviderPrices(service, country) {
    const base = (await mock.getPrices(service)).find(p => p.country === String(country));
    if (!base || !base.count) return [];
    return [0, 1, 2, 3].map(i => ({ providerId: String(3000 + i * 17 + Number(country)), cost: +(base.cost * (1 + i * 0.6)).toFixed(3), count: 40 + i * 120 }));
  },
  async getGoldPartners(service) {
    const usa = await mock.getProviderPrices(service, '187');
    const uk = await mock.getProviderPrices(service, '16');
    return { usa: usa.slice(1, 3), 'united-kingdom': uk.slice(2, 3) };
  },
  async getMailServices() { return MOCK_SERVICES; },
  async getMailPrices() {
    const out = {};
    MOCK_SERVICES.forEach((s, i) => {
      out[s.code] = {
        'gmail.com': { cost: 0.009 + i * 0.001, count: 119000 },
        'outlook.com': { cost: 0.003 + i * 0.001, count: 35000 },
        'icloud.com': { cost: 0.004 + i * 0.001, count: i === 2 ? 0 : 113000 },
      };
    });
    return out;
  },
  async buyMail(service, domain, maxPrice) {
    const id = String(++mockSeq);
    mockActivations.set(id, { created: Date.now(), codes: [], status: 'WAIT', retryAt: null });
    return { activationId: id, phoneNumber: `user${Math.floor(100000 + Math.random() * 899999)}@${domain}`, activationCost: Number(maxPrice) };
  },
  async getMailCode(id) {
    const st = await mock.getStatus(id);
    return st.state === 'OK' ? { state: 'OK', code: st.code } : st.state === 'CANCEL' ? { state: 'CANCEL' } : { state: 'WAIT' };
  },
  async setMailStatus(id, status) {
    const map = { 2: 8, 5: 3, 3: 6 };
    return mock.setStatus(id, map[Number(status)] || status);
  },
  async getNumber(service, country, maxPrice) {
    if (country === '66') throw new SmsBowerError('NO_NUMBERS');
    const id = String(++mockSeq);
    mockActivations.set(id, { created: Date.now(), codes: [], status: 'WAIT', retryAt: null });
    return { activationId: id, phoneNumber: '1' + Math.floor(2000000000 + Math.random() * 7999999999), activationCost: Number(maxPrice) || 0.1 };
  },
  async getStatus(id) {
    const a = mockActivations.get(String(id));
    if (!a) throw new SmsBowerError('NO_ACTIVATION');
    if (a.status === 'CANCEL') return { state: 'CANCEL' };
    const since = Date.now() - (a.retryAt || a.created);
    if (since > 15_000 && a.status !== 'OK') {
      a.codes.push(String(Math.floor(100000 + Math.random() * 899999)));
      a.status = 'OK';
    }
    if (a.status === 'OK') return { state: 'OK', code: a.codes.at(-1) };
    if (a.retryAt) return { state: 'RETRY', code: a.codes.at(-1) };
    return { state: 'WAIT' };
  },
  async setStatus(id, status) {
    const a = mockActivations.get(String(id));
    if (!a) throw new SmsBowerError('NO_ACTIVATION');
    status = Number(status);
    if (status === 8) {
      if (Date.now() - a.created < config.cancelAfterSeconds * 1000) throw new SmsBowerError('EARLY_CANCEL_DENIED');
      a.status = 'CANCEL';
      return 'ACCESS_CANCEL';
    }
    if (status === 3) { a.status = 'WAIT'; a.retryAt = Date.now(); return 'ACCESS_RETRY_GET'; }
    if (status === 6) { a.status = 'DONE'; return 'ACCESS_ACTIVATION'; }
    if (status === 1) return 'ACCESS_READY';
    throw new SmsBowerError('BAD_STATUS');
  },
};

export const smsbower = config.mock ? mock : real;
