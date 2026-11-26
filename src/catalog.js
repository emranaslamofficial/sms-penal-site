// Service / country / price catalog across every active provider, with the site margin applied.
import { smsbower } from './smsbower.js';
import { smsactivate } from './smsactivate.js';
import { getSettings } from './db.js';
import { countryIso, countrySlug } from './flags.js';
import { activeProviders } from './providers.js';

const cache = new Map();

async function cached(key, ttlMs, loader) {
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  if (hit?.pending) return hit.pending; // share one in-flight request
  const pending = loader()
    .then(value => { cache.set(key, { value, expires: Date.now() + ttlMs }); return value; })
    .catch(err => { cache.delete(key); throw err; });
  cache.set(key, { ...hit, pending, expires: 0 });
  return pending;
}

export function clearCache() { cache.clear(); }

/** Run async jobs with a small concurrency limit; failures resolve to null. */
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      try { out[k] = await fn(items[k]); } catch { out[k] = null; }
    }
  }));
  return out;
}

// ---------------------------------------------------------------- base lists (SMSBower catalog is the master list)
export const getServices = () =>
  cached('services', 60 * 60_000, async () => (await smsbower.getServices()).sort((a, b) => a.name.localeCompare(b.name)));

export const getCountries = () =>
  cached('countries', 60 * 60_000, async () =>
    (await smsbower.getCountries()).map(c => ({ ...c, iso: countryIso(c.id, c.name), slug: countrySlug(c.name) })));

const sbPrices = (service, ttl = 60_000) => cached(`sb:prices:${service}`, ttl, () => smsbower.getPrices(service));
const sbPartners = (service, country, ttl = 30_000) =>
  cached(`sb:partners:${service}:${country}`, ttl, () => smsbower.getProviderPrices(service, country));
const saOffers = (service, country, ttl = 3 * 60_000) =>
  cached(`sa:offers:${service}:${country}`, ttl, () => smsactivate.getOffers(service, country, 'high'));
// Country list per service: kept 30 min; if a refresh fails, the last good list is used.
const saCountriesGood = new Map();
const saCountries = service =>
  cached(`sa:countries:${service}`, 30 * 60_000, async () => {
    try {
      const ids = await smsactivate.getCountries(service);
      saCountriesGood.set(service, ids);
      return ids;
    } catch (err) {
      if (saCountriesGood.has(service)) return saCountriesGood.get(service);
      throw err;
    }
  });
const saDelivery = (service, country) =>
  cached(`sa:delivery:${service}:${country}`, 5 * 60_000, () => smsactivate.getDelivery(service, country).catch(() => ({})));

/** Gold-ranked SMSBower partners by country id */
async function getGold(service) {
  return cached(`gold:${service}`, 5 * 60_000, async () => {
    const [raw, countries] = await Promise.all([smsbower.getGoldPartners(service).catch(() => ({})), getCountries()]);
    const bySlug = new Map(countries.map(c => [c.slug, c.id]));
    const out = new Map();
    for (const [slug, partners] of Object.entries(raw)) {
      const id = bySlug.get(slug);
      if (id !== undefined && partners.length) out.set(id, partners);
    }
    return out;
  });
}

/** SMSBower USD cost / SMS Activate USD price -> selling price in minor units of the site currency. */
export function sellPrice(costUsd, settings = getSettings()) {
  const rate = Number(settings.usd_rate) || 1;
  const margin = Number(settings.margin_percent) || 0;
  return Math.max(1, Math.ceil(costUsd * (1 + margin / 100) * rate * 100));
}

async function lookup(service) {
  const [countries, services] = await Promise.all([getCountries(), getServices()]);
  return {
    country: id => countries.find(c => c.id === String(id)) || { id: String(id), name: `Country ${id}`, iso: null },
    service: services.find(s => s.code === service) || { code: service, name: service },
  };
}

// ---------------------------------------------------------------- per-server catalog
// The buy flow is: choose a server -> choose a service -> choose a country -> (optional) choose an offer.
// Everything below is scoped to one server (provider id: sb, sa_a, sa_d, sa_v).

function activeServer(serverId, settings = getSettings()) {
  const p = activeProviders(settings).find(x => x.id === serverId);
  if (!p) {
    const err = new Error('This provider is not available');
    err.status = 400;
    throw err;
  }
  return p;
}

const saServiceCodes = () => cached('sa:services', 30 * 60_000, async () => {
  const d = await smsactivate.getServiceCodes();
  return new Set(d);
});

/** Services a server sells. SMS Activate uses the same codes as SMSBower, so names come from that list. */
export async function getServicesFor(serverId) {
  const p = activeServer(serverId);
  const all = await getServices();
  if (p.source === 'smsbower') return all;
  const codes = await saServiceCodes().catch(() => null);
  return codes ? all.filter(s => codes.has(s.code)) : all;
}

/**
 * SMS Activate has no "all countries" price call and allows ~240 lookups per window, so a country
 * list is filled in gradually: prices already known are shown right away, the rest are queued as
 * low-priority lookups (most popular countries first) and appear on the next refresh.
 */
const SA_TTL = 3 * 60_000;
const saInFlight = new Set();

/** Cached offers for one pair, even if stale. -> { offers, fresh } or null */
function saKnown(service, country) {
  const hit = cache.get(`sa:offers:${service}:${country}`);
  return hit && 'value' in hit ? { offers: hit.value, fresh: hit.expires > Date.now() } : null;
}

/** Queue background lookups for countries whose prices are missing or stale. */
function fillSa(service, countries, priority = 'mid') {
  // 'mid' jobs are added to the front of the queue, so add them in reverse to keep the top countries first
  for (const c of priority === 'mid' ? [...countries].reverse() : countries) {
    const key = `${service}:${c}`;
    const known = saKnown(service, c);
    if ((known && known.fresh) || saInFlight.has(key)) continue;
    saInFlight.add(key);
    smsactivate.getOffers(service, c, priority)
      .then(value => cache.set(`sa:offers:${service}:${c}`, { value, expires: Date.now() + SA_TTL }))
      .catch(() => {})
      .finally(() => saInFlight.delete(key));
  }
}

/** SMS Activate country ids for a service, most relevant first (Gold, then biggest SMSBower stock). */
async function saCountryOrder(service) {
  const [ids, sb, gold] = await Promise.all([
    saCountries(service).catch(() => []),
    sbPrices(service).catch(() => []),
    getGold(service).catch(() => new Map()),
  ]);
  const weight = new Map(sb.map(p => [p.country, p.count]));
  const goldIds = [...gold.keys()];
  return [...ids].sort((a, b) => {
    const ga = goldIds.indexOf(a), gb = goldIds.indexOf(b);
    if ((ga === -1) !== (gb === -1)) return ga === -1 ? 1 : -1;
    if (ga !== gb) return ga - gb;
    return (weight.get(b) || 0) - (weight.get(a) || 0);
  });
}

/** Keep prices for popular services warm in the background (slowly, within the rate limit). */
export function warmSmsActivate() {
  const popular = ['wa', 'tg', 'go', 'fb', 'ig'];
  const run = async () => {
    if (!activeProviders().some(p => p.source === 'smsactivate')) return;
    for (const s of popular) fillSa(s, (await saCountryOrder(s)).slice(0, 15), 'low');
  };
  setTimeout(() => run().catch(() => {}), 3000);
  setInterval(() => run().catch(() => {}), SA_TTL).unref();
}

/**
 * Countries for a service on one server, cheapest first after the top countries.
 * rank = 'gold' -> SMSBower Gold partners only.
 */
export async function getOffers(service, rank = 'all', serverId = 'sb') {
  const settings = getSettings();
  const p = activeServer(serverId, settings);
  const [gold, find] = await Promise.all([
    p.source === 'smsbower' ? getGold(service).catch(() => new Map()) : new Map(),
    lookup(service),
  ]);
  const goldOrder = [...gold.keys()];
  const rows = [];
  let partial = false;

  if (p.source === 'smsbower') {
    if (rank === 'gold') {
      for (const id of goldOrder) {
        const partners = gold.get(id);
        rows.push({ country: id, cost: Math.min(...partners.map(x => x.cost)), count: partners.reduce((n, x) => n + x.count, 0) });
      }
    } else {
      for (const x of await sbPrices(service).catch(() => [])) rows.push({ country: x.country, cost: x.cost, count: x.count });
    }
  } else {
    const order = await saCountryOrder(service);
    fillSa(service, order);
    for (const country of order) {
      const known = saKnown(service, country);
      if (!known) { rows.push({ country, cost: null, count: 0, pending: true }); partial = true; continue; }
      const mine = known.offers.filter(o => o.upstream === p.upstream && o.count > 0);
      if (!mine.length) continue;
      // Same rule as buying: tiers with only 1-2 numbers left don't set the "from" price
      const withStock = mine.filter(o => o.count >= 3);
      rows.push({ country, cost: Math.min(...(withStock.length ? withStock : mine).map(o => o.cost)), count: mine.reduce((n, o) => n + o.count, 0) });
    }
  }

  const offers = rows.map(r => {
    const c = find.country(r.country);
    return {
      country: String(r.country),
      countryName: c.name,
      iso: c.iso,
      price: r.cost == null ? null : sellPrice(r.cost, settings),
      count: r.count,
      pending: !!r.pending,
      gold: gold.has(String(r.country)),
      rank: goldOrder.indexOf(String(r.country)),
    };
  });
  offers.sort((a, b) =>
    (a.pending - b.pending) ||
    (b.count > 0) - (a.count > 0) ||
    (a.rank === -1) - (b.rank === -1) || a.rank - b.rank ||
    (a.price ?? 0) - (b.price ?? 0));

  return { service: find.service, server: { id: p.id, name: p.name }, rank, partial, offers };
}

/**
 * Every offer for one service + country on one server, cheapest first.
 * -> [{ offerId, providerId, provider, price, cost, count, gold, delivery, partnerId }]
 * offerId: "sb:<partnerId>" for SMSBower partners, "<serverId>:<price>" for SMS Activate tiers.
 */
export async function getProviderOffers(service, country, serverId = 'sb', { fresh = false } = {}) {
  country = String(country);
  const settings = getSettings();
  const p = activeServer(serverId, settings);
  const out = [];

  if (p.source === 'smsbower') {
    const [list, gold] = await Promise.all([sbPartners(service, country, fresh ? 10_000 : 30_000).catch(() => []), getGold(service).catch(() => new Map())]);
    const goldIds = new Set((gold.get(country) || []).map(x => x.providerId));
    for (const x of list.filter(o => o.count > 0)) {
      out.push({ offerId: `sb:${x.providerId}`, providerId: 'sb', partnerId: x.providerId, cost: x.cost, count: x.count, gold: goldIds.has(x.providerId), delivery: null });
    }
  } else {
    // Delivery rates are nice-to-have: use them if already known, otherwise fetch in the background
    // so they never hold up the price list (they sit in the low-priority queue).
    const dHit = cache.get(`sa:delivery:${service}:${country}`);
    const delivery = dHit && 'value' in dHit ? dHit.value : {};
    if (!fresh && !(dHit && dHit.expires > Date.now())) saDelivery(service, country).catch(() => {});
    const list = await saOffers(service, country, fresh ? 10_000 : 3 * 60_000).catch(() => []);
    for (const o of list.filter(x => x.upstream === p.upstream && x.count > 0).sort((a, b) => a.cost - b.cost).slice(0, 12)) {
      out.push({ offerId: `${p.id}:${o.cost.toFixed(4)}`, providerId: p.id, partnerId: null, cost: o.cost, count: o.count, gold: false, delivery: delivery[o.cost.toFixed(4)] ?? null });
    }
  }

  return out
    .map(o => ({ ...o, provider: p.name, price: sellPrice(o.cost, settings) }))
    .sort((a, b) => a.price - b.price || b.count - a.count);
}

/**
 * Fresh quote right before buying, on one server. With an offerId the exact offer is used,
 * otherwise that server's cheapest offer (preferring ones with at least 3 numbers left).
 */
export async function getQuote(service, country, serverId, offerId) {
  const offers = await getProviderOffers(service, country, serverId, { fresh: true });
  const offer = offerId ? offers.find(o => o.offerId === offerId) : offers.find(o => o.count >= 3) || offers[0];
  if (!offer) return null;
  const find = await lookup(service);
  const c = find.country(country);
  return {
    offer,
    providerId: offer.providerId,
    costUsd: offer.cost,
    count: offer.count,
    price: offer.price,
    serviceName: find.service.name,
    countryName: c.name,
    countryIso: c.iso,
  };
}

// ---------------------------------------------------------------- email activations (SMSBower)
const DOMAIN_NAMES = { 'gmail.com': 'Gmail', 'outlook.com': 'Outlook', 'icloud.com': 'iCloud', 'hotmail.com': 'Hotmail', 'yahoo.com': 'Yahoo' };
export const domainLabel = d => DOMAIN_NAMES[d] || d.replace(/.[a-z]+$/i, '').replace(/^./, m => m.toUpperCase());

const mailServices = () => cached('mail:services', 60 * 60_000, () => smsbower.getMailServices());
const mailPrices = (ttl = 60_000) => cached('mail:prices', ttl, () => smsbower.getMailPrices());

function emailEnabled() {
  if (!activeProviders().some(p => p.id === 'sb')) {
    const err = new Error('Email activations are not available right now');
    err.status = 400;
    throw err;
  }
}

/** Email services with their cheapest price and total stock */
export async function getMailCatalog() {
  emailEnabled();
  const settings = getSettings();
  const [list, prices] = await Promise.all([mailServices(), mailPrices()]);
  return list.map(s => {
    const d = Object.values(prices[s.code] || {}).filter(x => x.count > 0);
    return { code: s.code, name: s.name, from: d.length ? sellPrice(Math.min(...d.map(x => x.cost)), settings) : null, count: d.reduce((n, x) => n + x.count, 0) };
  }).filter(s => s.count > 0);
}

/** Domains (Gmail, Outlook, iCloud...) for one email service */
export async function getMailDomains(service, { fresh = false } = {}) {
  emailEnabled();
  const settings = getSettings();
  const [list, prices] = await Promise.all([mailServices(), mailPrices(fresh ? 15_000 : 60_000)]);
  const svc = list.find(s => s.code === service) || { code: service, name: service };
  const domains = Object.entries(prices[service] || {})
    .map(([domain, p]) => ({ domain, label: domainLabel(domain), cost: p.cost, price: sellPrice(p.cost, settings), count: p.count }))
    .sort((a, b) => (b.count > 0) - (a.count > 0) || a.price - b.price);
  return { service: svc, domains };
}
