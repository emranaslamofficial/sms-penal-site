// Provider registry. Every number source the site sells from is a "provider" with the same interface,
// so orders, refunds and the worker don't care where a number came from.
//
//   sb     SMSBower (all of its partners together)
//   sa_a   SMS Activate, upstream provider_a
//   sa_d   SMS Activate, upstream provider_d
//   sa_v   SMS Activate, upstream provider_v
//
// SMS Activate's provider_b is left out on purpose: it is SMSBower stock resold at ~1.8x.
import { db, getSettings } from './db.js';
import { config } from './config.js';
import { smsbower, SmsBowerError } from './smsbower.js';
import { smsactivate, SmsActivateError, saConfigured } from './smsactivate.js';

export const PROVIDERS = [
  { id: 'sb', source: 'smsbower', upstream: null, label: 'SMSBower', defaultName: 'Provider A', letter: 'A', defaultTagline: 'Gold partners · 1,000+ services', oldName: 'Server 1' },
  { id: 'sa_a', source: 'smsactivate', upstream: 'provider_a', label: 'SMS Activate · provider_a', defaultName: 'Provider B', letter: 'B', defaultTagline: 'Biggest stock in Asia & Africa', oldName: 'Server 2' },
  { id: 'sa_d', source: 'smsactivate', upstream: 'provider_d', label: 'SMS Activate · provider_d', defaultName: 'Provider C', letter: 'C', defaultTagline: 'Cheap real USA numbers', oldName: 'Server 3' },
  { id: 'sa_v', source: 'smsactivate', upstream: 'provider_v', label: 'SMS Activate · provider_v', defaultName: 'Provider D', letter: 'D', defaultTagline: 'Lowest prices, huge stock', oldName: 'Server 4' },
];
export const byId = id => PROVIDERS.find(p => p.id === id);
export const byUpstream = up => PROVIDERS.find(p => p.source === 'smsactivate' && p.upstream === up);

for (const p of PROVIDERS) {
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(`provider_${p.id}_enabled`, '1');
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(`provider_${p.id}_name`, p.defaultName);
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(`provider_${p.id}_tagline`, p.defaultTagline);
  // "Server N" was the old default name; switch it to "Provider X" unless the admin renamed it
  db.prepare('UPDATE settings SET value = ? WHERE key = ? AND value = ?').run(p.defaultName, `provider_${p.id}_name`, p.oldName);
}

/** Is the source behind this provider set up (API key or mock)? */
export function connected(p) {
  return p.source === 'smsbower' ? true : saConfigured();
}

export function sourceMode(p) {
  if (p.source === 'smsbower') return config.mock ? 'mock' : 'live';
  return config.saMock ? 'mock' : config.saApiKey ? 'live' : 'not_configured';
}

/** Providers users can buy from right now, with their display names. */
export function activeProviders(settings = getSettings()) {
  return PROVIDERS
    .filter(p => connected(p) && settings[`provider_${p.id}_enabled`] !== '0')
    .map(p => ({ ...p, name: settings[`provider_${p.id}_name`] || p.defaultName, tagline: settings[`provider_${p.id}_tagline`] ?? p.defaultTagline }));
}

export const EMAIL_PROVIDER = 'sbmail'; // SMSBower email activations

export function providerName(id, settings = getSettings()) {
  if (id === EMAIL_PROVIDER) return 'Email';
  const p = byId(id);
  return p ? settings[`provider_${p.id}_name`] || p.defaultName : id;
}

// ---------------------------------------------------------------- adapters
// Each adapter: buy, status, cancel, retry, finish. Errors carry .code so the order logic can react.

const sbAdapter = {
  async buy(service, country, offer) {
    return smsbower.getNumber(service, country, offer.cost, offer.partnerId || undefined);
  },
  async status(activationId) {
    return smsbower.getStatus(activationId); // { state: WAIT|RETRY|OK|CANCEL, code }
  },
  async cancel(activationId) {
    try {
      await smsbower.setStatus(activationId, 8);
    } catch (err) {
      if (err instanceof SmsBowerError && err.code === 'NO_ACTIVATION') return; // already gone -> still refund
      throw err;
    }
  },
  async retry(activationId) { await smsbower.setStatus(activationId, 3); },
  async finish(activationId) { await smsbower.setStatus(activationId, 6); },
};

const saAdapter = {
  async buy(service, country, offer) {
    return smsactivate.getNumber(service, country, offer.cost);
  },
  async status(activationId) {
    return smsactivate.getStatus(activationId);
  },
  async cancel(activationId) {
    try {
      await smsactivate.cancel(activationId);
    } catch (err) {
      if (err instanceof SmsActivateError && err.code === 'NOT_FOUND') return;
      throw err;
    }
  },
  async retry(activationId) { await smsactivate.resend(activationId); },
  async finish() { /* SMS Activate closes orders on its own */ },
};

// SMSBower email activations: 2 = cancel, 5 = wait for another code, 3 = complete
const mailAdapter = {
  async buy(service, domain, offer) { return smsbower.buyMail(service, domain, offer.cost); },
  async status(id) { return smsbower.getMailCode(id); },
  async cancel(id) {
    try { await smsbower.setMailStatus(id, 2); }
    catch (err) { if (['NO_ACTIVATION', 'CANCELLED'].includes(err.code)) return; throw err; }
  },
  async retry(id) { await smsbower.setMailStatus(id, 5); },
  async finish(id) { await smsbower.setMailStatus(id, 3); },
};

export function adapterFor(providerId) {
  if (providerId === EMAIL_PROVIDER) return mailAdapter;
  const p = byId(providerId || 'sb');
  return p?.source === 'smsactivate' ? saAdapter : sbAdapter;
}

/** Balances of every connected source, for the admin panel. */
export async function sourceBalances() {
  const out = {};
  try { out.smsbower = { balance: await smsbower.getBalance(), mode: sourceMode(PROVIDERS[0]) }; }
  catch (e) { out.smsbower = { error: e.code || e.message, mode: sourceMode(PROVIDERS[0]) }; }
  const sa = PROVIDERS[1];
  if (!connected(sa)) out.smsactivate = { mode: 'not_configured' };
  else {
    try { out.smsactivate = { balance: await smsactivate.getBalance(), mode: sourceMode(sa) }; }
    catch (e) { out.smsactivate = { error: e.code || e.message, mode: sourceMode(sa) }; }
  }
  return out;
}
