import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

export const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

// All money is stored as integers in the minor unit of the site currency
// (e.g. paisa for PKR, cents for USD) to avoid floating point errors.
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user',
  balance       INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
  banned        INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id            INTEGER PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id),
  service       TEXT NOT NULL,
  service_name  TEXT NOT NULL DEFAULT '',
  country       TEXT NOT NULL,
  country_name  TEXT NOT NULL DEFAULT '',
  price         INTEGER NOT NULL,          -- what the user paid (minor units)
  cost_usd      REAL,                      -- what SMSBower charged us
  activation_id TEXT,
  phone         TEXT,
  status        TEXT NOT NULL,             -- pending | waiting | received | completed | cancelled | expired | failed
  codes         TEXT NOT NULL DEFAULT '[]',-- JSON array of received codes
  last_sms      TEXT,
  refunded      INTEGER NOT NULL DEFAULT 0,
  error         TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  expires_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_activation ON orders(activation_id);

CREATE TABLE IF NOT EXISTS transactions (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  amount     INTEGER NOT NULL,             -- positive = credit, negative = debit
  type       TEXT NOT NULL,                -- deposit | purchase | refund | adjust
  ref        TEXT,
  note       TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tx_user ON transactions(user_id, id DESC);

CREATE TABLE IF NOT EXISTS deposits (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  amount     INTEGER NOT NULL,
  method     TEXT NOT NULL,
  txn_ref    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected
  admin_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_deposit_ref ON deposits(method, txn_ref);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

// Migrations for databases created by older versions
const orderCols = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
if (!orderCols.includes('provider_id')) db.exec('ALTER TABLE orders ADD COLUMN provider_id TEXT');
if (!orderCols.includes('country_iso')) db.exec('ALTER TABLE orders ADD COLUMN country_iso TEXT');
if (!orderCols.includes('provider')) db.exec("ALTER TABLE orders ADD COLUMN provider TEXT NOT NULL DEFAULT 'sb'");
if (!orderCols.includes('kind')) db.exec("ALTER TABLE orders ADD COLUMN kind TEXT NOT NULL DEFAULT 'number'");

export const now = () => Date.now();

/** Run fn inside a write transaction. Rolls back on any thrown error. */
export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Add (or subtract, with a negative amount) money and write a ledger row. Call inside tx(). */
export function changeBalance(userId, amount, type, ref, note) {
  const res = amount < 0
    ? db.prepare('UPDATE users SET balance = balance + ? WHERE id = ? AND balance >= ?').run(amount, userId, -amount)
    : db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').run(amount, userId);
  if (res.changes !== 1) {
    const err = new Error('Insufficient balance');
    err.status = 400;
    throw err;
  }
  db.prepare('INSERT INTO transactions (user_id, amount, type, ref, note, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(userId, amount, type, ref ?? null, note ?? null, now());
}

// ---------- settings ----------
const DEFAULT_SETTINGS = {
  site_name: 'SMS Panel',
  currency: 'PKR',
  usd_rate: '280',          // 1 USD = this many units of site currency
  margin_percent: '20',     // profit added on top of the provider's price
  min_deposit: '200',       // in major units of site currency
  payment_instructions:
    'Send the amount to JazzCash / Easypaisa 03XX-XXXXXXX (Account Name), then submit the transaction ID below. Your balance is added after admin approval.',
  payment_methods: 'JazzCash,Easypaisa,Bank Transfer,USDT (TRC20)',
  support_whatsapp: '',     // e.g. 923001234567 (shown on the Help page)
  support_telegram: '',     // e.g. yoursupport (username without @)
  support_email: '',
  announcement: '',         // optional banner shown on every user's dashboard
  // Display currencies users can switch to: CODE=rate, rate = how much 1 unit costs in the site currency.
  // Money is always stored in the site currency; these only change what is shown.
  currency_rates: ['USD=280', 'USDT=281', 'EUR=325', 'INR=3.35', 'AED=76.2'].join('\n'),
  currency_auto: '1',       // 1 = refresh the rates above automatically every few hours
  currency_rates_updated: '',
  // Dashboard promo slider, one banner per line: Title | Subtitle | Button text | Link (#buy, #wallet, #help or https://...)
  // *words* between asterisks are highlighted. The rental banner only shows where rentals exist (PHP version).
  promo_banners: [
    'Meet our *4 providers* | Provider A, B, C and D: compare prices and stock, pick the one you like. One wallet for all of them. | Explore providers | #buy',
    'Rent a number *for days* | Keep one number for 1 to 30 days and read every SMS it receives. Perfect for accounts that ask for a code again. | Rent a number | #rent',
    'Cheap *USA numbers* are here | Real USA numbers for WhatsApp, Telegram and Google at our lowest prices ever. | Get a USA number | #buy',
    '*Gold* partners on Provider A | Top-ranked partners with the best delivery rate. Pick “Gold” on any country for the most reliable numbers. | Try Gold | #buy',
    'No SMS? *100% refund* | If a code doesn’t arrive, your money goes straight back to your balance. Automatically. | How it works | #help',
    'Top up in *minutes* | Add funds with JazzCash, Easypaisa, bank transfer or USDT. Quick verification, instant shopping. | Add funds | #wallet',
  ].join('\n'),
};

const PROMO_PREVIOUS = [
  'Meet our 4 providers | Provider A, B, C and D: compare prices and stock, pick the one you like. One wallet for all of them. | Explore providers | #buy',
  'Cheap USA numbers are here | Provider C brings real USA numbers for WhatsApp, Telegram and Google at our lowest prices ever. | Try Provider C | #buy',
  'Gold partners on Provider A | Top-ranked partners with the best delivery rate. Pick “Gold” on any country for the most reliable numbers. | Try Gold | #buy',
  'No SMS? 100% refund | If a code doesn’t arrive, your money goes straight back to your balance. Automatically. | How it works | #help',
  'Top up in minutes | Add funds with JazzCash, Easypaisa, bank transfer or USDT. Quick verification, instant shopping. | Add funds | #wallet',
].join('\n');

// The previous default banner text; swapped for the new one automatically if the admin never edited it
const PROMO_OLD_DEFAULT = [
  'Verify 1,000+ apps instantly | Virtual numbers for WhatsApp, Telegram, Google and more in 190+ countries. Your code arrives in seconds. | Buy a number | #buy',
  'Gold partners are here | Top-ranked partners with the best delivery rate. Pick “Gold” on any country for the most reliable numbers. | Try Gold | #buy',
  'No SMS? 100% refund | If a code doesn’t arrive, your money goes straight back to your balance. Automatically. | How it works | #help',
  'Top up in minutes | Add funds with JazzCash, Easypaisa, bank transfer or USDT. Quick verification, instant shopping. | Add funds | #wallet',
].join('\n');

for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(key, value);
}
for (const old of [PROMO_OLD_DEFAULT, PROMO_PREVIOUS]) {
  db.prepare("UPDATE settings SET value = ? WHERE key = 'promo_banners' AND replace(value, char(13), '') = ?").run(DEFAULT_SETTINGS.promo_banners, old);
}

// One-time switch to the multi-provider pricing: 20% on top of every provider's price.
// Runs once; after that the admin's own margin setting is never touched.
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'migr_margin_20'").get()) {
  db.prepare("UPDATE settings SET value = '20' WHERE key = 'margin_percent'").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('migr_margin_20', '1')").run();
}

export function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  return Object.fromEntries(rows.map(r => [r.key, r.value]));
}

export function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

export const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS);
