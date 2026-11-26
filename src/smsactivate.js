// SMS Activate (smsactivate.uk) API client. Docs: https://smsactivate.uk/docs
// JSON REST API, key in the X-API-KEY header. Offers and delivery rates are public.
// Their offers list several upstream providers (provider_a, provider_b, ...). There is no
// "provider" parameter when buying, so a specific offer is bought by pinning min_price = max_price.
import { config } from './config.js';

export class SmsActivateError extends Error {
  constructor(code, raw, status) {
    super(code);
    this.code = code;
    this.raw = raw;
    this.status = status;
  }
}

export const saConfigured = () => !!config.saApiKey || config.saMock;

// ---------------------------------------------------------------- request queue
// SMS Activate limits public lookups (x-ratelimit-limit: 240 for offers, 120 for countries). They go
// through this queue at 2/s. "high" jobs (a user opening a country, a purchase quote) jump ahead of "low"
// jobs (filling in a country list in the background). A 429 pauses the queue for as long as
// SMS Activate asks (retry-after).
const queue = { high: [], mid: [], low: [] }; // high: user waiting, mid: list on screen, low: warm-up
let pausedUntil = 0;
const SPACING_MS = 500;

function schedule(fn, priority = 'high') {
  const q = queue[priority] ? priority : 'high';
  // The list a user opened last goes to the front of 'mid', so it fills before older lists
  return new Promise((resolve, reject) => { queue[q][q === 'mid' ? 'unshift' : 'push']({ fn, resolve, reject, priority: q }); });
}

setInterval(() => {
  if (Date.now() < pausedUntil) return;
  const job = queue.high.shift() || queue.mid.shift() || queue.low.shift();
  if (!job) return;
  job.fn().then(job.resolve, err => {
    if (err?.code === 'RATE_LIMIT') {
      pausedUntil = Date.now() + Math.min(60, Math.max(2, err.retryAfter || 10)) * 1000;
      queue[job.priority].unshift(job); // try again after the pause
    } else job.reject(err);
  });
}, SPACING_MS).unref();

/** How many background lookups are still waiting (used to tell users prices are still loading). */
export const queueSize = () => queue.high.length + queue.mid.length + queue.low.length;

// ---------------------------------------------------------------- real client
async function call(method, path, body, { auth = true, timeout = 20_000 } = {}) {
  const headers = { Accept: 'application/json' };
  if (auth) {
    if (!config.saApiKey) throw new SmsActivateError('NOT_CONFIGURED', 'SMSACTIVATE_API_KEY is not set');
    headers['X-API-KEY'] = config.saApiKey;
  }
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(config.saApiUrl + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    const msg = String(data?.detail || data?.message || data?.error || text || '').slice(0, 300);
    const code = res.status === 429 ? 'RATE_LIMIT'
      : res.status === 401 || res.status === 403 ? 'BAD_KEY'
      : res.status === 404 ? 'NOT_FOUND'
      : res.status === 409 ? 'CONFLICT'
      : res.status === 503 ? 'UNCERTAIN'
      : /minute|too early|not eligible/i.test(msg) ? 'EARLY_CANCEL_DENIED'
      : /balance/i.test(msg) ? 'NO_BALANCE'
      : /unavailable|no numbers|not available|price/i.test(msg) ? 'NO_NUMBERS'
      : 'HTTP_' + res.status;
    const e = new SmsActivateError(code, msg, res.status);
    e.retryAfter = Number(res.headers.get('retry-after')) || null;
    throw e;
  }
  return data;
}

const real = {
  async getBalance() {
    const d = await call('GET', '/balance');
    return Number(d?.balance);
  },

  /** -> [{ upstream: 'provider_d', cost, count, singleSms }] for operator "any" */
  async getOffers(service, country, priority = 'high') {
    const d = await schedule(() => call('GET', `/offers/${encodeURIComponent(service)}/${Number(country)}`, null, { auth: false, timeout: 15000 }), priority);
    const group = (Array.isArray(d) ? d : []).find(g => g.name === 'any') || (Array.isArray(d) ? d[0] : null);
    return (group?.offers || [])
      .map(o => ({ upstream: String(o.provider || 'provider'), cost: Number(o.price), count: Number(o.count) || 0, singleSms: !!o.single_sms }))
      .filter(o => o.cost > 0 && o.count > 0);
  },

  /** Delivery % per price tier over the last 30 days -> { '0.3600': 92, ... } */
  async getDelivery(service, country) {
    const d = await schedule(() => call('GET', `/offers/${encodeURIComponent(service)}/${Number(country)}/delivery`, null, { auth: false, timeout: 6000 }), 'low');
    const out = {};
    for (const [price, t] of Object.entries(d?.tiers || {})) out[Number(price).toFixed(4)] = Number(t.delivery_pct);
    return out;
  },

  /** Country ids that currently have numbers for a service */
  async getCountries(service) {
    const d = await schedule(() => call('GET', `/countries/${encodeURIComponent(service)}`, null, { auth: false, timeout: 10000 }));
    return (d?.countries || []).map(String);
  },

  /** Service codes that currently have availability */
  async getServiceCodes() {
    const d = await call('GET', '/services', null, { auth: false, timeout: 10000 });
    return (d?.services || []).map(String);
  },

  /** Buy the offer at exactly this price. -> { activationId, phoneNumber, activationCost } */
  async getNumber(service, country, price) {
    const p = Number(price);
    const d = await call('POST', '/get_numbers', { service, country: Number(country), min_price: p, max_price: p });
    if (!d?.id || !d?.phone) throw new SmsActivateError('BAD_RESPONSE', JSON.stringify(d).slice(0, 200));
    return { activationId: String(d.id), phoneNumber: String(d.phone).replace(/^\+/, ''), activationCost: Number(d.price) || p };
  },

  /** -> { state: 'WAIT' | 'OK' | 'CANCEL', code?, text? } */
  async getStatus(id) {
    const d = await call('GET', `/status/${encodeURIComponent(id)}`);
    const st = String(d?.status || '').toLowerCase();
    const code = d?.sms_code ? String(d.sms_code) : '';
    if (code && (st === 'received' || st === 'completed' || st === 'active')) return { state: 'OK', code, text: d.raw_sms || '' };
    if (['cancelled', 'canceled', 'expired', 'refunded'].includes(st)) return { state: 'CANCEL' };
    return { state: 'WAIT' };
  },

  async cancel(id) { return call('POST', `/cancel/${encodeURIComponent(id)}`); },
  async resend(id) { return call('POST', `/resend/${encodeURIComponent(id)}`); },
};

// ---------------------------------------------------------------- mock client
// Deterministic fake offers for provider_a / provider_d / provider_v, codes "arrive" after ~15s.
const mockOrders = new Map();
let mockSeq = 500000;
const UPSTREAMS = [['provider_a', 0.95], ['provider_d', 0.7], ['provider_v', 0.45]];

function seed(str) { let x = 7; for (const c of String(str)) x = (x * 31 + c.charCodeAt(0)) % 9973; return x; }

const mock = {
  async getBalance() { return 12.75; },
  async getOffers(service, country) {
    if (String(country) === '66') return [];
    const s = seed(service + country);
    const base = 0.05 + (s % 40) / 100;
    const out = [];
    UPSTREAMS.forEach(([up, f], i) => {
      if ((s + i) % 5 === 0) return; // some providers missing for some pairs
      for (let t = 0; t < 3; t++) {
        out.push({ upstream: up, cost: +(base * f * (1 + t * 0.25)).toFixed(4), count: 30 + ((s * (i + 3) * (t + 1)) % 900), singleSms: false });
      }
    });
    return out;
  },
  async getDelivery(service, country) {
    const offers = await mock.getOffers(service, country);
    const out = {};
    offers.forEach((o, i) => { if (i % 2 === 0) out[o.cost.toFixed(4)] = 70 + ((seed(service) + i * 7) % 30); });
    return out;
  },
  async getCountries() { return ['187', '16', '22', '6', '43', '4', '36']; },
  async getServiceCodes() { return ['wa', 'tg', 'go', 'fb', 'ig', 'tw']; },
  async getNumber(service, country, price) {
    const id = String(++mockSeq);
    mockOrders.set(id, { created: Date.now(), code: null, retryAt: null, status: 'active' });
    return { activationId: id, phoneNumber: '44' + Math.floor(7000000000 + Math.random() * 999999999), activationCost: Number(price) };
  },
  async getStatus(id) {
    const o = mockOrders.get(String(id));
    if (!o) throw new SmsActivateError('NOT_FOUND', 'order not found', 404);
    if (o.status === 'cancelled') return { state: 'CANCEL' };
    if (Date.now() - (o.retryAt || o.created) > 15_000 && !o.code) o.code = String(Math.floor(100000 + Math.random() * 899999));
    return o.code ? { state: 'OK', code: o.code, text: `Your verification code is ${o.code}` } : { state: 'WAIT' };
  },
  async cancel(id) {
    const o = mockOrders.get(String(id));
    if (!o) throw new SmsActivateError('NOT_FOUND', 'order not found', 404);
    if (Date.now() - o.created < config.cancelAfterSeconds * 1000) throw new SmsActivateError('EARLY_CANCEL_DENIED', 'too early', 400);
    o.status = 'cancelled';
    return { message: 'Number cancelled and balance refunded' };
  },
  async resend(id) {
    const o = mockOrders.get(String(id));
    if (!o) throw new SmsActivateError('NOT_FOUND', 'order not found', 404);
    o.code = null; o.retryAt = Date.now();
    return { message: 'Resend request successful. Waiting for new SMS.' };
  },
};

// Public endpoints (offers/delivery/countries) are real even without a key, so prices
// can be shown as soon as a key is added. Mock mode replaces everything.
export const smsactivate = config.saMock ? mock : real;
