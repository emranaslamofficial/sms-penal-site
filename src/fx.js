// Automatic exchange rates for the display-currency switcher.
// Source: open.er-api.com (free, no key, updated once a day). Only rates are fetched; no user data is sent.
// The admin keeps control of WHICH currencies are offered (the codes in "currency_rates");
// this only refreshes their numbers. Turn it off in Admin -> Settings to type rates by hand.
import { getSettings, setSetting } from './db.js';

const SOURCE = 'https://open.er-api.com/v6/latest/';
const EVERY_MS = 6 * 60 * 60_000; // the source itself updates daily; 6 h keeps us close without hammering it
const ALIASES = { USDT: 'USD', USDC: 'USD' }; // stablecoins follow the US dollar

const round = v => (v >= 10 ? Math.round(v * 100) / 100 : Math.round(v * 10000) / 10000);

/** Fetch fresh rates and rewrite "currency_rates". Returns { updated, skipped, at }. */
export async function refreshRates() {
  const s = getSettings();
  const base = String(s.currency || 'PKR').toUpperCase();
  const res = await fetch(SOURCE + encodeURIComponent(base), { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`exchange rates: HTTP ${res.status}`);
  const data = await res.json();
  if (data.result !== 'success' || !data.rates) throw new Error('exchange rates: bad response');

  const updated = [], skipped = [];
  const lines = String(s.currency_rates || '').split(/[\n,]+/).map(l => l.trim()).filter(Boolean).map(line => {
    const m = line.toUpperCase().match(/^([A-Z]{2,6})\s*=\s*([\d.]+)$/);
    if (!m) return line;
    const per = data.rates[ALIASES[m[1]] || m[1]]; // how many X one unit of the site currency buys
    if (!(per > 0)) { skipped.push(m[1]); return line; }
    const rate = round(1 / per);                    // site-currency units for one X
    updated.push(`${m[1]}=${rate}`);
    return `${m[1]}=${rate}`;
  });

  setSetting('currency_rates', lines.join('\n'));
  const at = Date.now();
  setSetting('currency_rates_updated', String(at));
  return { updated, skipped, at, sourceTime: data.time_last_update_utc };
}

export function startFx() {
  const run = async () => {
    if (getSettings().currency_auto === '0') return;
    try {
      const r = await refreshRates();
      console.log(`[fx] rates updated: ${r.updated.join(', ')}${r.skipped.length ? ` (kept manual: ${r.skipped.join(', ')})` : ''}`);
    } catch (err) {
      console.warn('[fx]', err.message, '- keeping the previous rates');
    }
  };
  setTimeout(run, 5000);
  setInterval(run, EVERY_MS).unref();
}
