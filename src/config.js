// All configuration comes from environment variables (.env file).
const env = process.env;

export const config = {
  port: Number(env.PORT) || 3000,

  // SMSBower
  apiKey: env.SMSBOWER_API_KEY || '',
  apiUrl: env.SMSBOWER_API_URL || 'https://smsbower.page/stubs/handler_api.php',
  // Mock mode simulates SMSBower so you can test without spending money.
  // It is ON automatically when no API key is set.
  mock: env.SMSBOWER_MOCK === '1' || !env.SMSBOWER_API_KEY,

  // SMS Activate (smsactivate.uk): second supplier with several upstream providers.
  // Without a key its providers stay off, unless the whole site runs in mock mode.
  saApiKey: env.SMSACTIVATE_API_KEY || '',
  saApiUrl: env.SMSACTIVATE_API_URL || 'https://api.smsactivate.uk',
  saMock: env.SMSACTIVATE_MOCK === '1' || (!env.SMSACTIVATE_API_KEY && (env.SMSBOWER_MOCK === '1' || !env.SMSBOWER_API_KEY)),

  // First admin account, created on startup if it doesn't exist
  adminEmail: (env.ADMIN_EMAIL || '').toLowerCase().trim(),
  adminPassword: env.ADMIN_PASSWORD || '',

  // Webhook protection
  webhookSecret: env.WEBHOOK_SECRET || '',
  webhookIps: (env.WEBHOOK_IPS || '167.235.198.205').split(',').map(s => s.trim()).filter(Boolean),

  // Set to 1 when running behind Nginx/Cloudflare so the real client IP is used
  trustProxy: env.TRUST_PROXY === '1',
  // Set to 1 on HTTPS hosting so the login cookie is marked Secure
  secureCookies: env.SECURE_COOKIES === '1',

  // On Vercel (serverless) there is no permanent disk and no always-on process:
  // the database lives in /tmp (wiped from time to time) and background jobs run on requests instead.
  serverless: !!env.VERCEL,
  dbPath: env.DB_PATH || (env.VERCEL ? '/tmp/app.db' : 'data/app.db'),

  // How long a number waits for an SMS before it is auto-cancelled and refunded
  orderTtlMinutes: Number(env.ORDER_TTL_MINUTES) || 20,
  // SMSBower only allows cancelling 2 minutes after purchase
  cancelAfterSeconds: 120,
  pollIntervalMs: Number(env.POLL_INTERVAL_MS) || 5000,
};
