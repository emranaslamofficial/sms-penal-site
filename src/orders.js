// Order lifecycle:
//   pending   -> money taken, buying the number from the provider
//   waiting   -> number bought, waiting for SMS
//   received  -> at least one code received (user can ask for another or finish)
//   completed -> finished (final)
//   cancelled / expired / failed -> money refunded (final)
//
// Works the same for every provider (SMSBower, SMS Activate, ...) through providers.js adapters.
import { db, tx, now, changeBalance } from './db.js';
import { config } from './config.js';
import { getQuote, getMailDomains } from './catalog.js';
import { adapterFor, providerName, activeProviders, EMAIL_PROVIDER } from './providers.js';

const ACTIVE = ['waiting', 'received'];

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/** Provider error codes -> messages that are safe to show to users */
export function userMessage(err) {
  switch (err?.code) {
    case 'NO_NUMBERS': return 'No numbers available at this price right now. Try another country or provider.';
    case 'WRONG_MAX_PRICE': return 'Price changed. Please refresh and try again.';
    case 'EARLY_CANCEL_DENIED': return 'You can cancel only 2 minutes after buying the number.';
    case 'BAD_SERVICE': return 'This service is not available.';
    case 'BAD_COUNTRY': return 'This country is not available.';
    case 'NO_ACTIVATION': case 'NOT_FOUND': return 'Activation not found.';
    default: return 'This provider is temporarily unavailable. Please try again shortly or choose another provider.';
  }
}

export function publicOrder(o) {
  if (!o) return null;
  const codes = JSON.parse(o.codes || '[]');
  return {
    id: o.id,
    service: o.service,
    serviceName: o.service_name,
    country: o.country,
    countryName: o.country_name,
    iso: o.country_iso,
    kind: o.kind || 'number',
    server: providerName(o.provider || 'sb'),
    phone: o.phone,
    price: o.price,
    status: o.status,
    codes,
    lastSms: o.last_sms,
    refunded: !!o.refunded,
    createdAt: o.created_at,
    expiresAt: o.expires_at,
    canCancel: o.status === 'waiting' && codes.length === 0 && now() - o.created_at >= config.cancelAfterSeconds * 1000,
    cancelAt: o.created_at + config.cancelAfterSeconds * 1000,
  };
}

const getOrder = id => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);

/**
 * Refund an order exactly once. Safe to call from the worker, webhook and user
 * actions at the same time: only the first call that flips refunded 0 -> 1 pays out.
 */
function refund(orderId, finalStatus, reason) {
  return tx(() => {
    const res = db.prepare(`
      UPDATE orders SET status = ?, refunded = 1, error = COALESCE(?, error), updated_at = ?
      WHERE id = ? AND refunded = 0 AND status IN ('pending', 'waiting')`)
      .run(finalStatus, reason ?? null, now(), orderId);
    if (res.changes !== 1) return false;
    const o = getOrder(orderId);
    changeBalance(o.user_id, o.price, 'refund', `order:${o.id}`, `${finalStatus}: ${o.service_name} ${o.country_name}`);
    return true;
  });
}

// ---------------------------------------------------------------- buy
/**
 * server: which server (provider) to buy from. offerId (optional) picks an exact offer from the
 * "Select" list: "sb:<partner>" or "<server>:<price>". Without it that server's cheapest offer is bought.
 */
export async function buyNumber(user, service, country, expectedPrice, offerId, server) {
  service = String(service || '').trim();
  country = String(country ?? '').trim();
  offerId = offerId == null || offerId === '' ? null : String(offerId).trim();
  if (!/^[a-z0-9_]{1,20}$/i.test(service) || !/^\d{1,6}$/.test(country)) throw httpError(400, 'Invalid service or country');
  if (offerId && !/^[a-z_]{2,8}:[\d.]{1,14}$/.test(offerId)) throw httpError(400, 'Invalid offer');
  server = String(server || (offerId ? offerId.split(':')[0] : 'sb'));
  if (!activeProviders().some(p => p.id === server)) throw httpError(400, 'This provider is not available');
  if (offerId && offerId.split(':')[0] !== server) throw httpError(400, 'Offer does not belong to this provider');

  const quote = await getQuote(service, country, server, offerId);
  if (!quote) throw httpError(400, offerId ? 'This offer is no longer available. Please refresh.' : 'No numbers available for this country right now');
  // Never charge more than the user saw on screen
  if (expectedPrice != null && expectedPrice !== '' && quote.price > Number(expectedPrice)) {
    throw httpError(409, 'Price changed. Please refresh the list and try again.');
  }

  // 1) Take the money first, atomically. Fails if balance is too low.
  const orderId = tx(() => {
    const t = now();
    const r = db.prepare(`
      INSERT INTO orders (user_id, service, service_name, country, country_name, country_iso, provider, provider_id, price, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
      .run(user.id, service, quote.serviceName, country, quote.countryName, quote.countryIso, quote.providerId,
        quote.offer.partnerId || null, quote.price, t, t);
    const id = Number(r.lastInsertRowid);
    changeBalance(user.id, -quote.price, 'purchase', `order:${id}`, `${quote.serviceName} ${quote.countryName}`);
    return id;
  });

  // 2) Buy from the provider at the quoted cost (never more than our price was based on).
  try {
    const n = await adapterFor(quote.providerId).buy(service, country, quote.offer);
    const t = now();
    db.prepare(`
      UPDATE orders SET activation_id = ?, phone = ?, cost_usd = ?, status = 'waiting', updated_at = ?, expires_at = ?
      WHERE id = ?`)
      .run(n.activationId, n.phoneNumber, n.activationCost ?? quote.costUsd, t, t + config.orderTtlMinutes * 60_000, orderId);
    return publicOrder(getOrder(orderId));
  } catch (err) {
    // 3) Anything went wrong -> give the money back.
    console.error(`[order ${orderId}] buy failed (${quote.providerId}):`, err.code || err.message, err.raw || '');
    refund(orderId, 'failed', `${quote.providerId}: ${err.code || err.message}${err.code === 'UNCERTAIN' ? ' (check provider dashboard)' : ''}`);
    throw httpError(err.code === 'NO_NUMBERS' ? 400 : 502, userMessage(err));
  }
}

// ---------------------------------------------------------------- buy an email address
export async function buyEmail(user, service, domain, expectedPrice) {
  service = String(service || '').trim();
  domain = String(domain || '').trim().toLowerCase();
  if (!/^[a-z0-9_]{1,20}$/i.test(service) || !/^[a-z0-9.-]{3,60}$/.test(domain)) throw httpError(400, 'Invalid service or domain');

  const { service: svc, domains } = await getMailDomains(service, { fresh: true });
  const d = domains.find(x => x.domain === domain);
  if (!d || d.count <= 0) throw httpError(400, 'No emails available on this domain right now');
  if (expectedPrice != null && expectedPrice !== '' && d.price > Number(expectedPrice)) {
    throw httpError(409, 'Price changed. Please refresh and try again.');
  }

  const orderId = tx(() => {
    const t = now();
    const r = db.prepare(`
      INSERT INTO orders (user_id, kind, service, service_name, country, country_name, provider, price, status, created_at, updated_at)
      VALUES (?, 'email', ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
      .run(user.id, service, svc.name, domain, d.label, EMAIL_PROVIDER, d.price, t, t);
    const id = Number(r.lastInsertRowid);
    changeBalance(user.id, -d.price, 'purchase', `order:${id}`, `Email · ${svc.name} ${d.label}`);
    return id;
  });

  try {
    const n = await adapterFor(EMAIL_PROVIDER).buy(service, domain, { cost: d.cost });
    const t = now();
    db.prepare(`UPDATE orders SET activation_id = ?, phone = ?, cost_usd = ?, status = 'waiting', updated_at = ?, expires_at = ? WHERE id = ?`)
      .run(n.activationId, n.phoneNumber, n.activationCost ?? d.cost, t, t + config.orderTtlMinutes * 60_000, orderId);
    return publicOrder(getOrder(orderId));
  } catch (err) {
    console.error(`[order ${orderId}] email buy failed:`, err.code || err.message, err.raw || '');
    refund(orderId, 'failed', `email: ${err.code || err.message}`);
    throw httpError(err.code === 'NO_NUMBERS' ? 400 : 502, err.code === 'NO_NUMBERS' ? 'No emails available on this domain right now. Try another domain.' : userMessage(err));
  }
}

// ---------------------------------------------------------------- user actions
function ownedOrder(user, id) {
  const o = getOrder(Number(id));
  if (!o || (o.user_id !== user.id && user.role !== 'admin')) throw httpError(404, 'Order not found');
  return o;
}

export async function cancelOrder(user, id) {
  const o = ownedOrder(user, id);
  if (o.status !== 'waiting' || JSON.parse(o.codes).length > 0) throw httpError(400, 'This order cannot be cancelled');
  if (now() - o.created_at < config.cancelAfterSeconds * 1000) {
    throw httpError(400, 'You can cancel only 2 minutes after buying the number.');
  }
  try {
    await adapterFor(o.provider).cancel(o.activation_id);
  } catch (err) {
    throw httpError(400, userMessage(err));
  }
  refund(o.id, 'cancelled', 'cancelled by user');
  return publicOrder(getOrder(o.id));
}

export async function requestAnotherCode(user, id) {
  const o = ownedOrder(user, id);
  if (o.status !== 'received') throw httpError(400, 'You can request another code only after receiving one');
  try {
    await adapterFor(o.provider).retry(o.activation_id);
  } catch (err) {
    throw httpError(400, userMessage(err));
  }
  db.prepare('UPDATE orders SET last_sms = NULL, updated_at = ?, expires_at = ? WHERE id = ?')
    .run(now(), now() + config.orderTtlMinutes * 60_000, o.id);
  return publicOrder(getOrder(o.id));
}

export async function finishOrder(user, id) {
  const o = ownedOrder(user, id);
  if (o.status !== 'received') throw httpError(400, 'Order cannot be finished yet');
  await completeOnProvider(o);
  return publicOrder(getOrder(o.id));
}

async function completeOnProvider(o) {
  try {
    await adapterFor(o.provider).finish(o.activation_id);
  } catch (err) {
    console.warn(`[order ${o.id}] complete:`, err.code || err.message);
  }
  db.prepare("UPDATE orders SET status = 'completed', updated_at = ? WHERE id = ? AND status = 'received'").run(now(), o.id);
}

// ---------------------------------------------------------------- incoming codes
/** Store a newly received code (from polling or webhook). Idempotent. */
export function recordCode(o, code, smsText) {
  code = String(code ?? '').trim();
  if (!code) return;
  const fresh = getOrder(o.id);
  if (!fresh || !ACTIVE.includes(fresh.status)) return;
  const codes = JSON.parse(fresh.codes);
  if (codes.includes(code)) return; // already have it
  codes.push(code);
  db.prepare("UPDATE orders SET codes = ?, last_sms = ?, status = 'received', updated_at = ? WHERE id = ? AND status IN ('waiting','received')")
    .run(JSON.stringify(codes), smsText ? String(smsText).slice(0, 1000) : code, now(), o.id);
}

/** SMSBower webhook */
export function handleWebhook(body) {
  const activationId = String(body?.activationId ?? body?.activation_id ?? '');
  if (!activationId) return false;
  const o = db.prepare("SELECT * FROM orders WHERE activation_id = ? AND COALESCE(provider, 'sb') = 'sb'").get(activationId);
  if (!o) return false;
  recordCode(o, body.code, body.text);
  return true;
}

// ---------------------------------------------------------------- background worker
let running = false;

async function tick() {
  if (running) return;
  running = true;
  try {
    // Orders stuck in 'pending' (e.g. server crashed mid-purchase) are refunded after 5 minutes.
    for (const o of db.prepare("SELECT id FROM orders WHERE status = 'pending' AND created_at < ?").all(now() - 5 * 60_000)) {
      refund(o.id, 'failed', 'stuck in pending');
    }

    const active = db.prepare(`SELECT * FROM orders WHERE status IN ('waiting','received') AND activation_id IS NOT NULL`).all();
    for (const o of active) {
      const adapter = adapterFor(o.provider);
      try {
        const st = await adapter.status(o.activation_id);
        if (st.state === 'OK') recordCode(o, st.code, st.text);
        else if (st.state === 'CANCEL' && o.status === 'waiting') refund(o.id, 'cancelled', 'cancelled by provider');

        const cur = getOrder(o.id);
        if (cur.expires_at && cur.expires_at < now()) {
          if (cur.status === 'waiting') {
            // No SMS arrived in time -> cancel on provider and refund the user
            try { await adapter.cancel(cur.activation_id); } catch (e) { console.warn(`[order ${o.id}] expire cancel:`, e.code || e.message); }
            refund(cur.id, 'expired', 'no SMS received in time');
          } else if (cur.status === 'received') {
            await completeOnProvider(cur);
          }
        }
      } catch (err) {
        if (['NO_ACTIVATION', 'NOT_FOUND'].includes(err.code) && o.status === 'waiting') {
          refund(o.id, 'cancelled', 'activation not found on provider');
        } else if (['NO_ACTIVATION', 'NOT_FOUND'].includes(err.code) && o.status === 'received') {
          // Provider already closed it; the user got their code, so just close it here too.
          db.prepare("UPDATE orders SET status = 'completed', updated_at = ? WHERE id = ? AND status = 'received'").run(now(), o.id);
        } else {
          console.warn(`[order ${o.id}] poll (${o.provider || 'sb'}):`, err.code || err.message);
        }
      }
    }
  } finally {
    running = false;
  }
}

/** One pass of the worker (used on Vercel, where there is no background timer). */
export const runWorkerOnce = () => tick();

export function startWorker() {
  setInterval(() => tick().catch(e => console.error('[worker]', e)), config.pollIntervalMs);
  console.log(`[worker] polling active orders every ${config.pollIntervalMs / 1000}s`);
}
