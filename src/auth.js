import crypto from 'node:crypto';
import { db, now } from './db.js';
import { config } from './config.js';

const SESSION_DAYS = 30;
const COOKIE = 'sid';

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [, saltHex, hashHex] = String(stored).split('$');
  if (!saltHex || !hashHex) return false;
  const hash = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
  const expected = Buffer.from(hashHex, 'hex');
  return expected.length === hash.length && crypto.timingSafeEqual(hash, expected);
}

export function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = now() + SESSION_DAYS * 86400_000;
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, userId, expires);
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.secureCookies,
    maxAge: SESSION_DAYS * 86400_000,
    path: '/',
  });
}

export function destroySession(req, res) {
  const token = readCookie(req, COOKIE);
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  res.clearCookie(COOKIE, { path: '/' });
}

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

/** Attaches req.user if a valid session cookie is present. */
export function loadUser(req, _res, next) {
  const token = readCookie(req, COOKIE);
  if (token) {
    const row = db.prepare(`
      SELECT u.id, u.email, u.name, u.role, u.balance, u.banned
      FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires_at > ?`).get(token, now());
    if (row && !row.banned) req.user = row;
  }
  next();
}

export function requireUser(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please log in' });
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  next();
}

/** Very small in-memory rate limiter (per IP + key). */
const hits = new Map();
export function rateLimit(key, limit, windowMs) {
  return (req, res, next) => {
    const id = `${key}:${req.ip}`;
    const t = now();
    const entry = hits.get(id);
    if (!entry || entry.reset < t) {
      hits.set(id, { count: 1, reset: t + windowMs });
      return next();
    }
    entry.count++;
    if (entry.count > limit) {
      return res.status(429).json({ error: 'Too many attempts, please wait a few minutes' });
    }
    next();
  };
}

/** Create the admin account from .env on first start. */
export function ensureAdmin() {
  if (!config.adminEmail || !config.adminPassword) {
    const admins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n;
    if (!admins) console.warn('[auth] No admin yet. Set ADMIN_EMAIL and ADMIN_PASSWORD in .env and restart.');
    return;
  }
  const existing = db.prepare('SELECT id, role FROM users WHERE email = ?').get(config.adminEmail);
  if (!existing) {
    db.prepare("INSERT INTO users (email, name, password_hash, role, created_at) VALUES (?, 'Admin', ?, 'admin', ?)")
      .run(config.adminEmail, hashPassword(config.adminPassword), now());
    console.log(`[auth] Admin account created: ${config.adminEmail}`);
  } else if (existing.role !== 'admin') {
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(existing.id);
    console.log(`[auth] ${config.adminEmail} promoted to admin`);
  }
}

// Clean up expired sessions once an hour
setInterval(() => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now()), 3600_000).unref();
