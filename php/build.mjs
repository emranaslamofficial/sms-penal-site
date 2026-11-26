// Builds the Hostinger (PHP) upload folder: the pages from /public + the PHP backend from /php.
//   node php/build.mjs              -> dist/sms-panel-php/ (config.php with empty keys)
//   node php/build.mjs --fill-env   -> also fills config.php from .env (API keys, admin login) and
//                                      generates webhook/cron secrets
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), '..');
const out = path.join(root, 'dist', 'sms-panel-php');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
fs.cpSync(path.join(root, 'public'), out, { recursive: true });
for (const name of fs.readdirSync(path.join(root, 'php'))) {
  if (name === 'build.mjs') continue;
  fs.cpSync(path.join(root, 'php', name), path.join(out, name), {
    recursive: true,
    filter: src => !/[\\/]data[\\/].+\.db(-wal|-shm)?$/.test(src),
  });
}

let conf = fs.readFileSync(path.join(out, 'config.php'), 'utf8');
const secret = () => crypto.randomBytes(24).toString('hex');
const values = { WEBHOOK_SECRET: secret(), CRON_SECRET: secret() };
if (process.argv.includes('--fill-env')) {
  const env = Object.fromEntries(fs.readFileSync(path.join(root, '.env'), 'utf8').split(/\r?\n/)
    .map(l => l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/)).filter(Boolean).map(m => [m[1], m[2].replace(/^["']|["']$/g, '')]));
  for (const k of ['SMSBOWER_API_KEY', 'SMSACTIVATE_API_KEY', 'ADMIN_EMAIL', 'ADMIN_PASSWORD']) if (env[k]) values[k] = env[k];
}
const php = s => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
conf = conf.replace(/__([A-Z_]+)__/g, (m, k) => (k in values ? php(values[k]) : ''));
fs.writeFileSync(path.join(out, 'config.php'), conf);
console.log('built', out, process.argv.includes('--fill-env') ? '(config filled from .env)' : '');
