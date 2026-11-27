import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { db, tx, now, changeBalance, getSettings, setSetting, SETTING_KEYS } from './db.js';
import { loadUser, requireUser, requireAdmin, hashPassword, verifyPassword, createSession, destroySession, rateLimit, ensureAdmin } from './auth.js';
import { getServicesFor, getOffers, getProviderOffers, clearCache, warmSmsActivate, getMailCatalog, getMailDomains } from './catalog.js';
import { buyNumber, buyEmail, cancelOrder, requestAnotherCode, finishOrder, publicOrder, handleWebhook, startWorker, runWorkerOnce, userMessage } from './orders.js';
import { refreshRates, startFx } from './fx.js';
import { PROVIDERS, activeProviders, connected, sourceMode, sourceBalances, providerName } from './providers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
if (config.trustProxy) app.set('trust proxy', true);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

// ---------------------------------------------------------------- webhook (before JSON/CSRF checks)
// Set this URL in your SMSBower profile: https://YOUR-DOMAIN/api/webhook/smsbower?token=WEBHOOK_SECRET
app.post('/api/webhook/smsbower', express.json({ limit: '50kb' }), (req, res) => {
  const ip = String(req.ip || '').replace(/^::ffff:/, '');
  if (!config.mock && config.webhookIps.length && !config.webhookIps.includes(ip)) {
    console.warn(`[webhook] rejected from ${ip}`);
    return res.status(403).send('forbidden');
  }
  if (config.webhookSecret && req.query.token !== config.webhookSecret) return res.status(403).send('forbidden');
  try {
    handleWebhook(req.body);
  } catch (err) {
    console.error('[webhook]', err);
  }
  res.status(200).send('OK'); // SMSBower retries unless it gets HTTP 200
});

app.use(express.json({ limit: '20kb' }));
app.use(loadUser);

// Serverless (Vercel): there is no background timer, so the jobs run while people use the site.
//  - active orders are checked when the dashboard polls them (at most every 4 s)
//  - exchange rates are refreshed on page load when they are older than 6 hours
if (config.serverless) {
  let lastTick = 0, lastFx = 0;
  const capped = (p, ms) => Promise.race([p.catch(() => {}), new Promise(r => setTimeout(r, ms))]);
  app.use('/api', async (req, _res, next) => {
    const t = Date.now();
    if (req.method === 'GET' && req.path === '/orders' && t - lastTick > 4000) {
      lastTick = t;
      await capped(runWorkerOnce(), 8000);
    }
    if (req.method === 'GET' && req.path === '/me' && t - lastFx > 60_000) {
      lastFx = t;
      const s = getSettings();
      if (s.currency_auto !== '0' && t - Number(s.currency_rates_updated || 0) > 6 * 3600_000) await capped(refreshRates(), 4000);
    }
    next();
  });
}

// Basic CSRF protection: state-changing API calls must be JSON (HTML forms can't send that cross-site)
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET' && !req.is('application/json')) return res.status(415).json({ error: 'JSON required' });
  next();
});

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const toMinor = v => Math.round(Number(v) * 100);
const isEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 200;

/** "Title | Subtitle | Button | Link" per line -> banner objects. Links are limited to in-app pages or https URLs. */
function parsePromos(text) {
  return String(text || '').split('\n').map(line => line.split('|').map(x => x.trim())).filter(p => p[0])
    .slice(0, 8)
    .map(([title, subtitle = '', button = '', link = '']) => ({
      title: title.slice(0, 80),
      subtitle: subtitle.slice(0, 200),
      button: button.slice(0, 30),
      link: /^#[a-z]{2,20}$/.test(link) || /^https:\/\/[^\s"'<>]+$/i.test(link) ? link : '#buy',
    }));
}

const CURRENCY_SYMBOLS = { PKR: 'Rs', USD: '$', USDT: '₮', EUR: '€', INR: '₹', AED: 'AED', GBP: '£', SAR: 'SAR' };

/** "USD=280" lines -> [{ code, rate, symbol }], with the site currency first at rate 1 */
function parseCurrencies(s) {
  const base = String(s.currency || 'PKR').toUpperCase();
  const list = [{ code: base, rate: 1, symbol: CURRENCY_SYMBOLS[base] || base }];
  for (const line of String(s.currency_rates || '').split(/[\n,]+/)) {
    const m = line.trim().toUpperCase().match(/^([A-Z]{2,6})\s*=\s*([\d.]+)$/);
    if (!m || m[1] === base || !(Number(m[2]) > 0) || list.some(c => c.code === m[1])) continue;
    list.push({ code: m[1], rate: Number(m[2]), symbol: CURRENCY_SYMBOLS[m[1]] || m[1] });
  }
  return list.slice(0, 10);
}

function publicSettings() {
  const s = getSettings();
  return {
    siteName: s.site_name,
    currency: s.currency,
    currencies: parseCurrencies(s),
    minDeposit: toMinor(s.min_deposit),
    paymentInstructions: s.payment_instructions,
    paymentMethods: s.payment_methods.split(',').map(x => x.trim()).filter(Boolean),
    servers: activeProviders(s).map(p => ({ id: p.id, name: p.name, letter: p.letter, tagline: p.tagline })),
    support: {
      whatsapp: (s.support_whatsapp || '').replace(/\D/g, ''),
      telegram: (s.support_telegram || '').replace(/^@/, '').replace(/[^\w]/g, ''),
      email: s.support_email || '',
    },
    announcement: s.announcement || '',
    promos: parsePromos(s.promo_banners),
    orderTtlMinutes: config.orderTtlMinutes,
    mock: config.mock,
  };
}

// ---------------------------------------------------------------- auth
app.post('/api/auth/register', rateLimit('register', 10, 60 * 60_000), (req, res) => {
  const email = String(req.body.email || '').toLowerCase().trim();
  const name = String(req.body.name || '').trim().slice(0, 80);
  const password = String(req.body.password || '');
  if (!isEmail(email)) return res.status(400).json({ error: 'Enter a valid email' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) return res.status(400).json({ error: 'Email already registered' });
  const r = db.prepare('INSERT INTO users (email, name, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(email, name, hashPassword(password), now());
  createSession(res, Number(r.lastInsertRowid));
  res.json({ ok: true });
});

app.post('/api/auth/login', rateLimit('login', 15, 15 * 60_000), (req, res) => {
  const email = String(req.body.email || '').toLowerCase().trim();
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !verifyPassword(String(req.body.password || ''), user.password_hash)) {
    return res.status(400).json({ error: 'Wrong email or password' });
  }
  if (user.banned) return res.status(403).json({ error: 'Account suspended' });
  createSession(res, user.id);
  res.json({ ok: true, role: user.role });
});

app.post('/api/auth/logout', (req, res) => {
  destroySession(req, res);
  res.json({ ok: true });
});

app.post('/api/auth/password', requireUser, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!verifyPassword(String(req.body.current || ''), user.password_hash)) return res.status(400).json({ error: 'Current password is wrong' });
  const next = String(req.body.password || '');
  if (next.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(next), user.id);
  res.json({ ok: true });
});

app.get('/api/config', (_req, res) => res.json(publicSettings()));

app.get('/api/me', requireUser, (req, res) => {
  const { id, email, name, role, balance } = req.user;
  const createdAt = db.prepare('SELECT created_at FROM users WHERE id = ?').get(id).created_at;
  res.json({ user: { id, email, name, role, balance, createdAt }, settings: publicSettings() });
});

app.post('/api/me/profile', requireUser, (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 80);
  db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, req.user.id);
  res.json({ ok: true });
});

// Personal statistics for the user dashboard
app.get('/api/stats', requireUser, (req, res) => {
  const uid = req.user.id;
  const q = (sql, ...p) => db.prepare(sql).get(uid, ...p);
  const totals = q(`
    SELECT COUNT(*) AS orders,
      SUM(CASE WHEN status IN ('received','completed') THEN 1 ELSE 0 END) AS success,
      SUM(CASE WHEN status IN ('cancelled','expired') THEN 1 ELSE 0 END) AS noSms,
      SUM(CASE WHEN refunded = 1 THEN price ELSE 0 END) AS refunded,
      SUM(CASE WHEN refunded = 0 AND status NOT IN ('pending','failed') THEN price ELSE 0 END) AS spent
    FROM orders WHERE user_id = ?`);
  const deposited = q("SELECT COALESCE(SUM(amount),0) AS n FROM deposits WHERE user_id = ? AND status = 'approved'").n;

  // Spending per day for the last 14 days (server local time)
  const days = 14;
  const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - (days - 1));
  const rows = db.prepare(`SELECT created_at, price FROM orders WHERE user_id = ? AND created_at >= ?
    AND refunded = 0 AND status NOT IN ('pending','failed')`).all(uid, start.getTime());
  const daily = Array.from({ length: days }, (_, i) => {
    const d = new Date(start); d.setDate(start.getDate() + i);
    return { date: d.getTime(), spent: 0, orders: 0 };
  });
  for (const r of rows) {
    const i = Math.floor((r.created_at - start.getTime()) / 86400_000);
    if (daily[i]) { daily[i].spent += r.price; daily[i].orders++; }
  }

  const topServices = db.prepare(`SELECT service, service_name AS name, COUNT(*) AS n FROM orders
    WHERE user_id = ? AND status NOT IN ('pending','failed') GROUP BY service ORDER BY n DESC LIMIT 5`).all(uid);
  const topCountries = db.prepare(`SELECT country, country_name AS name, country_iso AS iso, COUNT(*) AS n FROM orders
    WHERE user_id = ? AND kind = 'number' AND status NOT IN ('pending','failed') GROUP BY country ORDER BY n DESC LIMIT 5`).all(uid);

  const finished = (totals.success || 0) + (totals.noSms || 0);

  // Order results for the donut chart
  const statusRows = db.prepare('SELECT status, COUNT(*) AS n FROM orders WHERE user_id = ? GROUP BY status').all(uid);
  const st = Object.fromEntries(statusRows.map(r => [r.status, r.n]));
  const breakdown = {
    received: (st.received || 0) + (st.completed || 0),
    refunded: (st.cancelled || 0) + (st.expired || 0),
    active: (st.waiting || 0) + (st.pending || 0),
    failed: st.failed || 0,
  };

  // Which providers this user buys from
  const names = Object.fromEntries(activeProviders().map(p => [p.id, p.name]));
  const byProvider = db.prepare(`SELECT COALESCE(provider,'sb') AS pid, COUNT(*) AS n,
      SUM(CASE WHEN status IN ('received','completed') THEN 1 ELSE 0 END) AS ok
    FROM orders WHERE user_id = ? AND status NOT IN ('pending','failed') GROUP BY pid ORDER BY n DESC`).all(uid)
    .map(r => ({ id: r.pid, name: names[r.pid] || providerName(r.pid), orders: r.n, success: r.ok }));

  // This month vs last month
  const m0 = new Date(); m0.setDate(1); m0.setHours(0, 0, 0, 0);
  const m1 = new Date(m0); m1.setMonth(m0.getMonth() - 1);
  const spentBetween = (a, b) => db.prepare(`SELECT COALESCE(SUM(price),0) AS n FROM orders WHERE user_id = ? AND created_at >= ? AND created_at < ?
    AND refunded = 0 AND status NOT IN ('pending','failed')`).get(uid, a, b).n;
  const thisMonth = spentBetween(m0.getTime(), Date.now() + 1);
  const lastMonth = spentBetween(m1.getTime(), m0.getTime());
  const paid = db.prepare(`SELECT COUNT(*) AS n, COALESCE(AVG(price),0) AS avg, COALESCE(MIN(price),0) AS min FROM orders
    WHERE user_id = ? AND refunded = 0 AND status NOT IN ('pending','failed')`).get(uid);

  res.json({
    breakdown,
    byProvider,
    thisMonth,
    lastMonth,
    avgPrice: Math.round(paid.avg),
    cheapest: paid.min,
    orders: totals.orders || 0,
    success: totals.success || 0,
    successRate: finished ? Math.round((totals.success / finished) * 100) : null,
    spent: totals.spent || 0,
    refunded: totals.refunded || 0,
    deposited,
    daily,
    topServices,
    topCountries,
  });
});

// ---------------------------------------------------------------- catalog
const serverParam = req => String(req.query.server || 'sb').slice(0, 10);

app.get('/api/services', requireUser, wrap(async (req, res) => {
  res.json(await getServicesFor(serverParam(req)));
}));

app.get('/api/services/:code/offers', requireUser, wrap(async (req, res) => {
  if (!/^[a-z0-9_]{1,20}$/i.test(req.params.code)) return res.status(400).json({ error: 'Invalid service' });
  res.json(await getOffers(req.params.code, req.query.rank === 'gold' ? 'gold' : 'all', serverParam(req)));
}));

app.get('/api/services/:code/countries/:country/providers', requireUser, wrap(async (req, res) => {
  if (!/^[a-z0-9_]{1,20}$/i.test(req.params.code) || !/^\d{1,6}$/.test(req.params.country)) {
    return res.status(400).json({ error: 'Invalid service or country' });
  }
  res.json(await getProviderOffers(req.params.code, req.params.country, serverParam(req)));
}));

// ---------------------------------------------------------------- orders
app.post('/api/orders', requireUser, rateLimit('buy', 30, 60_000), wrap(async (req, res) => {
  const order = await buyNumber(req.user, req.body.service, req.body.country, req.body.expectedPrice, req.body.offerId, req.body.server);
  res.json(order);
}));

app.get('/api/orders', requireUser, (req, res) => {
  const active = req.query.active === '1';
  const kind = ['number', 'email'].includes(req.query.kind) ? req.query.kind : null;
  const rows = db.prepare(`
    SELECT * FROM orders WHERE user_id = ? ${active ? "AND status IN ('pending','waiting','received')" : ''}
    ${kind ? "AND COALESCE(kind,'number') = ?" : ''}
    ORDER BY id DESC LIMIT 100`).all(...(kind ? [req.user.id, kind] : [req.user.id]));
  res.json(rows.map(publicOrder));
});

// ---------------------------------------------------------------- email activations
app.get('/api/email/services', requireUser, wrap(async (_req, res) => res.json(await getMailCatalog())));

app.get('/api/email/services/:code', requireUser, wrap(async (req, res) => {
  if (!/^[a-z0-9_]{1,20}$/i.test(req.params.code)) return res.status(400).json({ error: 'Invalid service' });
  res.json(await getMailDomains(req.params.code));
}));

app.post('/api/email/orders', requireUser, rateLimit('buy-email', 30, 60_000), wrap(async (req, res) => {
  res.json(await buyEmail(req.user, req.body.service, req.body.domain, req.body.expectedPrice));
}));

app.post('/api/orders/:id/cancel', requireUser, wrap(async (req, res) => res.json(await cancelOrder(req.user, req.params.id))));
app.post('/api/orders/:id/retry', requireUser, wrap(async (req, res) => res.json(await requestAnotherCode(req.user, req.params.id))));
app.post('/api/orders/:id/finish', requireUser, wrap(async (req, res) => res.json(await finishOrder(req.user, req.params.id))));

// ---------------------------------------------------------------- wallet
app.get('/api/transactions', requireUser, (req, res) => {
  res.json(db.prepare('SELECT id, amount, type, note, created_at FROM transactions WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(req.user.id));
});

app.get('/api/deposits', requireUser, (req, res) => {
  res.json(db.prepare('SELECT id, amount, method, txn_ref, status, admin_note, created_at FROM deposits WHERE user_id = ? ORDER BY id DESC LIMIT 50').all(req.user.id));
});

app.post('/api/deposits', requireUser, rateLimit('deposit', 10, 60 * 60_000), (req, res) => {
  const s = publicSettings();
  const amount = toMinor(req.body.amount);
  const method = String(req.body.method || '').trim();
  const txnRef = String(req.body.txnRef || '').trim().slice(0, 100);
  if (!Number.isFinite(amount) || amount < s.minDeposit) return res.status(400).json({ error: `Minimum deposit is ${s.minDeposit / 100} ${s.currency}` });
  if (amount > 100_000_000) return res.status(400).json({ error: 'Amount too large' });
  if (!s.paymentMethods.includes(method)) return res.status(400).json({ error: 'Choose a payment method' });
  if (txnRef.length < 4) return res.status(400).json({ error: 'Enter the transaction ID' });
  const pending = db.prepare("SELECT COUNT(*) AS n FROM deposits WHERE user_id = ? AND status = 'pending'").get(req.user.id).n;
  if (pending >= 3) return res.status(400).json({ error: 'You already have 3 pending deposits. Please wait for approval.' });
  try {
    db.prepare('INSERT INTO deposits (user_id, amount, method, txn_ref, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(req.user.id, amount, method, txnRef, now(), now());
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) return res.status(400).json({ error: 'This transaction ID was already submitted' });
    throw err;
  }
  res.json({ ok: true });
});

// ---------------------------------------------------------------- admin
const admin = express.Router();
admin.use(requireAdmin);

admin.get('/stats', wrap(async (_req, res) => {
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const q = (sql, ...p) => db.prepare(sql).get(...p);
  const balances = await sourceBalances();
  res.json({
    mock: config.mock,
    providerBalance: balances.smsbower.balance ?? null, providerError: balances.smsbower.error || null,
    balances,
    users: q('SELECT COUNT(*) AS n FROM users').n,
    userBalances: q('SELECT COALESCE(SUM(balance),0) AS n FROM users').n,
    pendingDeposits: q("SELECT COUNT(*) AS n FROM deposits WHERE status = 'pending'").n,
    activeOrders: q("SELECT COUNT(*) AS n FROM orders WHERE status IN ('pending','waiting','received')").n,
    today: q(`SELECT COUNT(*) AS orders, COALESCE(SUM(price),0) AS sales, COALESCE(SUM(cost_usd),0) AS cost
              FROM orders WHERE created_at >= ? AND status IN ('received','completed')`, dayStart.getTime()),
    allTime: q(`SELECT COUNT(*) AS orders, COALESCE(SUM(price),0) AS sales, COALESCE(SUM(cost_usd),0) AS cost
                FROM orders WHERE status IN ('received','completed')`),
    usdRate: Number(getSettings().usd_rate) || 1,
  });
}));

admin.get('/users', (req, res) => {
  const search = `%${String(req.query.q || '').trim()}%`;
  res.json(db.prepare(`
    SELECT u.id, u.email, u.name, u.role, u.balance, u.banned, u.created_at,
      (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) AS orders
    FROM users u WHERE u.email LIKE ? OR u.name LIKE ? ORDER BY u.id DESC LIMIT 200`).all(search, search));
});

admin.post('/users/:id/adjust', (req, res) => {
  const amount = toMinor(req.body.amount);
  const note = String(req.body.note || 'Admin adjustment').slice(0, 200);
  if (!Number.isFinite(amount) || amount === 0) return res.status(400).json({ error: 'Enter a non-zero amount' });
  tx(() => changeBalance(Number(req.params.id), amount, 'adjust', `admin:${req.user.id}`, note));
  res.json({ ok: true });
});

admin.post('/users/:id/ban', (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: "You can't ban yourself" });
  db.prepare('UPDATE users SET banned = ? WHERE id = ?').run(req.body.banned ? 1 : 0, id);
  if (req.body.banned) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  res.json({ ok: true });
});

admin.get('/orders', (req, res) => {
  const status = String(req.query.status || '');
  const rows = db.prepare(`
    SELECT o.*, u.email FROM orders o JOIN users u ON u.id = o.user_id
    ${status ? 'WHERE o.status = ?' : ''} ORDER BY o.id DESC LIMIT 200`).all(...(status ? [status] : []));
  res.json(rows.map(o => ({ ...publicOrder(o), email: o.email, costUsd: o.cost_usd, activationId: o.activation_id, partnerId: o.provider_id, providerKey: o.provider, error: o.error })));
});

admin.get('/deposits', (req, res) => {
  const status = String(req.query.status || 'pending');
  res.json(db.prepare(`
    SELECT d.*, u.email FROM deposits d JOIN users u ON u.id = d.user_id
    ${status === 'all' ? '' : 'WHERE d.status = ?'} ORDER BY d.id DESC LIMIT 200`).all(...(status === 'all' ? [] : [status])));
});

admin.post('/deposits/:id/:action(approve|reject)', (req, res) => {
  const id = Number(req.params.id);
  const approve = req.params.action === 'approve';
  const note = String(req.body.note || '').slice(0, 200) || null;
  const ok = tx(() => {
    const r = db.prepare("UPDATE deposits SET status = ?, admin_note = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
      .run(approve ? 'approved' : 'rejected', note, now(), id);
    if (r.changes !== 1) return false; // already handled -> never credit twice
    if (approve) {
      const d = db.prepare('SELECT * FROM deposits WHERE id = ?').get(id);
      changeBalance(d.user_id, d.amount, 'deposit', `deposit:${d.id}`, `${d.method} ${d.txn_ref}`);
    }
    return true;
  });
  if (!ok) return res.status(400).json({ error: 'Deposit was already processed' });
  res.json({ ok: true });
});

// ---- providers (number sources)
admin.get('/providers', wrap(async (_req, res) => {
  const s = getSettings();
  const balances = await sourceBalances();
  const counts = Object.fromEntries(db.prepare(`SELECT COALESCE(provider,'sb') AS p, COUNT(*) AS n,
    SUM(CASE WHEN status IN ('received','completed') THEN 1 ELSE 0 END) AS ok FROM orders GROUP BY p`).all().map(r => [r.p, r]));
  res.json({
    margin: Number(s.margin_percent) || 0,
    balances,
    providers: PROVIDERS.map(p => ({
      id: p.id, label: p.label, source: p.source, upstream: p.upstream,
      name: s[`provider_${p.id}_name`] || p.defaultName,
      tagline: s[`provider_${p.id}_tagline`] ?? p.defaultTagline,
      letter: p.letter,
      enabled: s[`provider_${p.id}_enabled`] !== '0',
      connected: connected(p), mode: sourceMode(p),
      orders: counts[p.id]?.n || 0, success: counts[p.id]?.ok || 0,
    })),
  });
}));

admin.post('/providers/:id', (req, res) => {
  const p = PROVIDERS.find(x => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Unknown provider' });
  if (req.body.enabled !== undefined) setSetting(`provider_${p.id}_enabled`, req.body.enabled ? '1' : '0');
  if (req.body.name !== undefined) {
    const name = String(req.body.name).trim().slice(0, 30);
    if (!name) return res.status(400).json({ error: 'Name cannot be empty' });
    setSetting(`provider_${p.id}_name`, name);
  }
  if (req.body.tagline !== undefined) setSetting(`provider_${p.id}_tagline`, String(req.body.tagline).trim().slice(0, 60));
  clearCache();
  res.json({ ok: true });
});

admin.get('/settings', (_req, res) => res.json(getSettings()));

// Fetch exchange rates right now (Settings -> "Update rates now")
admin.post('/fx/refresh', wrap(async (_req, res) => {
  try {
    res.json({ ok: true, ...(await refreshRates()), settings: getSettings() });
  } catch (err) {
    res.status(502).json({ error: `Could not load exchange rates: ${err.message}` });
  }
}));

admin.post('/settings', (req, res) => {
  for (const key of SETTING_KEYS) {
    if (req.body[key] === undefined) continue;
    const value = String(req.body[key]).trim();
    if (['usd_rate', 'margin_percent', 'min_deposit'].includes(key) && !(Number(value) >= 0)) {
      return res.status(400).json({ error: `${key} must be a number` });
    }
    setSetting(key, value.slice(0, 2000));
  }
  clearCache();
  res.json(getSettings());
});

app.use('/api/admin', admin);

app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// ---------------------------------------------------------------- pages
app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

// ---------------------------------------------------------------- errors
app.use((err, _req, res, _next) => {
  if (err.status) return res.status(err.status).json({ error: err.message });
  if (err.code) {
    console.error('[api] provider error:', err.code, err.raw || '');
    return res.status(502).json({ error: userMessage(err) });
  }
  console.error('[api]', err);
  res.status(500).json({ error: 'Something went wrong' });
});

ensureAdmin();
if (!config.serverless) {
  // Normal server (local, VPS, Railway...): always-on background jobs
  startWorker();
  startFx();
  warmSmsActivate();
  app.listen(config.port, () => {
    console.log(`SMS panel running on http://localhost:${config.port}`);
    if (config.mock) console.log('MOCK MODE: SMSBower is simulated. Set SMSBOWER_API_KEY in .env to go live.');
  });
}

// Vercel imports the app as a request handler (see api/index.js)
export default app;
