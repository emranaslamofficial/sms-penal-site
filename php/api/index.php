<?php
// Every /api/* request lands here (see .htaccess). Same endpoints as the Node version,
// so the pages in the site root work unchanged.
declare(strict_types=1);

require __DIR__ . '/../lib/bootstrap.php';

header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: DENY');
header('Referrer-Policy: same-origin');
header('Cache-Control: no-store');

function send(int $status, $data): void
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    echo json_out($data);
    exit;
}

const CURRENCY_SYMBOLS = ['PKR' => 'Rs', 'USD' => '$', 'USDT' => '₮', 'EUR' => '€', 'INR' => '₹', 'AED' => 'AED', 'GBP' => '£', 'SAR' => 'SAR'];
const NUMERIC_KEYS = ['id', 'user_id', 'amount', 'balance', 'banned', 'created_at', 'updated_at', 'orders', 'sales', 'cost',
    'n', 'avg', 'min', 'success', 'nosms', 'refunded', 'spent'];

main();

function main(): void
{
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$uriPath = (string) parse_url((string) ($_SERVER['REQUEST_URI'] ?? '/'), PHP_URL_PATH);
$pos = strpos($uriPath, '/api/');
$path = $pos === false ? '/' : '/' . trim(substr($uriPath, $pos + 5), '/');
$Q = $_GET;

try {
    // ------------------------------------------------------------ webhook (before the JSON check)
    // Set in your SMSBower profile: https://YOUR-SITE/api/webhook/smsbower?token=WEBHOOK_SECRET
    if ($method === 'POST' && $path === '/webhook/smsbower') {
        $c = cfg();
        $ip = client_ip();
        $remote = (string) ($_SERVER['REMOTE_ADDR'] ?? '');
        if (!$c['mock'] && $c['webhookIps'] && !in_array($ip, $c['webhookIps'], true) && !in_array($remote, $c['webhookIps'], true)) {
            log_warn("webhook rejected from $ip");
            http_response_code(403); echo 'forbidden'; exit;
        }
        if ($c['webhookSecret'] === '' || !hash_equals($c['webhookSecret'], (string) ($Q['token'] ?? ''))) {
            http_response_code(403); echo 'forbidden'; exit;
        }
        try { handle_webhook((array) (json_in((string) file_get_contents('php://input')) ?? [])); }
        catch (Throwable $e) { log_warn('webhook: ' . $e->getMessage()); }
        http_response_code(200); echo 'OK'; exit; // SMSBower retries unless it gets HTTP 200
    }

    // Basic CSRF protection: state-changing calls must be JSON (HTML forms can't send that cross-site)
    $B = [];
    if ($method !== 'GET') {
        if (stripos((string) ($_SERVER['CONTENT_TYPE'] ?? ''), 'application/json') === false) send(415, ['error' => 'JSON required']);
        $raw = (string) file_get_contents('php://input');
        if (strlen($raw) > 20000) send(413, ['error' => 'Request too large']);
        $B = json_in($raw);
        if (!is_array($B)) $B = [];
    }

    // Dashboard polling also drives the background work (the cron job covers the rest)
    if ($method === 'GET' && $path === '/orders' && acquire_lock('tick_throttle', 4000)) {
        worker_tick();
    }
    if ($method === 'GET' && $path === '/me') maybe_refresh_rates();

    route($method, $path, $Q, $B);
    send(404, ['error' => 'Not found']);
} catch (HttpError $e) {
    send($e->status, ['error' => $e->getMessage()]);
} catch (ProviderError $e) {
    log_warn('provider error: ' . $e->errCode . ' ' . $e->raw);
    send(502, ['error' => user_message($e)]);
} catch (Throwable $e) {
    log_warn('api: ' . $e->getMessage() . ' @ ' . $e->getFile() . ':' . $e->getLine());
    send(500, ['error' => 'Something went wrong']);
}
}

// ---------------------------------------------------------------- helpers
function to_minor($v): int
{
    return (int) round((float) $v * 100);
}

function is_email(string $s): bool
{
    return strlen($s) <= 200 && (bool) preg_match('/^[^\s@]+@[^\s@]+\.[^\s@]+$/', $s);
}

/** "Title | Subtitle | Button | Link" per line -> banners. Links: in-app pages or https URLs only. */
function parse_promos(string $text): array
{
    $out = [];
    foreach (explode("\n", $text) as $line) {
        $p = array_map('trim', explode('|', $line));
        if (($p[0] ?? '') === '') continue;
        $link = $p[3] ?? '';
        $out[] = [
            'title' => mb_substr($p[0], 0, 80),
            'subtitle' => mb_substr($p[1] ?? '', 0, 200),
            'button' => mb_substr($p[2] ?? '', 0, 30),
            'link' => preg_match('/^#[a-z]{2,20}$/', $link) || preg_match('/^https:\/\/[^\s"\'<>]+$/i', $link) ? $link : '#buy',
        ];
        if (count($out) >= 8) break;
    }
    return $out;
}

/** "USD=280" lines -> [{ code, rate, symbol }], the site currency first at rate 1 */
function parse_currencies(array $s): array
{
    $base = strtoupper($s['currency'] ?? 'PKR');
    $list = [['code' => $base, 'rate' => 1, 'symbol' => CURRENCY_SYMBOLS[$base] ?? $base]];
    foreach (preg_split('/[\n,]+/', (string) ($s['currency_rates'] ?? '')) as $line) {
        if (!preg_match('/^([A-Z]{2,6})\s*=\s*([\d.]+)$/', strtoupper(trim($line)), $m)) continue;
        if ($m[1] === $base || !((float) $m[2] > 0) || in_array($m[1], array_column($list, 'code'), true)) continue;
        $list[] = ['code' => $m[1], 'rate' => (float) $m[2], 'symbol' => CURRENCY_SYMBOLS[$m[1]] ?? $m[1]];
    }
    return array_slice($list, 0, 10);
}

function public_settings(): array
{
    $s = get_settings();
    return [
        'siteName' => $s['site_name'] ?? 'SMS Panel',
        'currency' => $s['currency'] ?? 'PKR',
        'currencies' => parse_currencies($s),
        'minDeposit' => to_minor($s['min_deposit'] ?? 0),
        'paymentInstructions' => $s['payment_instructions'] ?? '',
        'paymentMethods' => array_values(array_filter(array_map('trim', explode(',', $s['payment_methods'] ?? '')), 'strlen')),
        'servers' => array_map(fn($p) => ['id' => $p['id'], 'name' => $p['name'], 'letter' => $p['letter'], 'tagline' => $p['tagline']], active_providers($s)),
        'support' => [
            'whatsapp' => preg_replace('/\D/', '', $s['support_whatsapp'] ?? ''),
            'telegram' => preg_replace('/[^\w]/', '', ltrim($s['support_telegram'] ?? '', '@')),
            'email' => $s['support_email'] ?? '',
        ],
        'announcement' => $s['announcement'] ?? '',
        'promos' => parse_promos($s['promo_banners'] ?? ''),
        'orderTtlMinutes' => cfg()['orderTtlMinutes'],
        'mock' => cfg()['mock'],
        'rent' => rent_enabled(),
        'emailVerify' => email_verify_on(),
        'passwordReset' => true,
    ];
}

function int_row(?array $r): array
{
    $r ??= [];
    foreach (NUMERIC_KEYS as $k) {
        if (array_key_exists($k, $r)) $r[$k] = $r[$k] === null ? 0 : (is_numeric($r[$k]) ? $r[$k] + 0 : $r[$k]);
    }
    return $r;
}

function stats_for(array $user): array
{
    $uid = $user['id'];
    $tot = int_row(row("SELECT COUNT(*) AS orders,
          SUM(CASE WHEN status IN ('received','completed') THEN 1 ELSE 0 END) AS success,
          SUM(CASE WHEN status IN ('cancelled','expired') THEN 1 ELSE 0 END) AS nosms,
          SUM(CASE WHEN refunded = 1 THEN price ELSE 0 END) AS refunded,
          SUM(CASE WHEN refunded = 0 AND status NOT IN ('pending','failed') THEN price ELSE 0 END) AS spent
        FROM orders WHERE user_id = ?", [$uid]));
    $deposited = (int) val("SELECT COALESCE(SUM(amount),0) FROM deposits WHERE user_id = ? AND status = 'approved'", [$uid]);

    // Spending per day for the last 14 days (site time zone)
    $days = 14;
    $start = new DateTime('today');
    $start->modify('-' . ($days - 1) . ' days');
    $startMs = $start->getTimestamp() * 1000;
    $daily = [];
    for ($i = 0; $i < $days; $i++) {
        $d = (clone $start)->modify("+$i days");
        $daily[] = ['date' => $d->getTimestamp() * 1000, 'spent' => 0, 'orders' => 0];
    }
    foreach (rows("SELECT created_at, price FROM orders WHERE user_id = ? AND created_at >= ? AND refunded = 0 AND status NOT IN ('pending','failed')", [$uid, $startMs]) as $r) {
        $i = (int) floor(((int) $r['created_at'] - $startMs) / 86400000);
        if (isset($daily[$i])) { $daily[$i]['spent'] += (int) $r['price']; $daily[$i]['orders']++; }
    }

    $topServices = array_map('int_row', rows("SELECT service, MAX(service_name) AS name, COUNT(*) AS n FROM orders
        WHERE user_id = ? AND status NOT IN ('pending','failed') GROUP BY service ORDER BY n DESC LIMIT 5", [$uid]));
    $topCountries = array_map(fn($r) => ['country' => (string) $r['country'], 'name' => $r['name'], 'iso' => $r['iso'], 'n' => (int) $r['n']],
        rows("SELECT country, MAX(country_name) AS name, MAX(country_iso) AS iso, COUNT(*) AS n FROM orders
        WHERE user_id = ? AND kind = 'number' AND status NOT IN ('pending','failed') GROUP BY country ORDER BY n DESC LIMIT 5", [$uid]));
    foreach ($topServices as &$t) $t['service'] = (string) $t['service'];
    unset($t);

    $st = [];
    foreach (rows('SELECT status, COUNT(*) AS n FROM orders WHERE user_id = ? GROUP BY status', [$uid]) as $r) $st[$r['status']] = (int) $r['n'];
    $breakdown = [
        'received' => ($st['received'] ?? 0) + ($st['completed'] ?? 0),
        'refunded' => ($st['cancelled'] ?? 0) + ($st['expired'] ?? 0),
        'active' => ($st['waiting'] ?? 0) + ($st['pending'] ?? 0),
        'failed' => $st['failed'] ?? 0,
    ];

    $byProvider = array_map(fn($r) => ['id' => $r['pid'], 'name' => provider_name((string) $r['pid']), 'orders' => (int) $r['n'], 'success' => (int) $r['ok']],
        rows("SELECT provider AS pid, COUNT(*) AS n, SUM(CASE WHEN status IN ('received','completed') THEN 1 ELSE 0 END) AS ok
              FROM orders WHERE user_id = ? AND status NOT IN ('pending','failed') GROUP BY provider ORDER BY n DESC", [$uid]));

    // This month vs last month
    $m0 = new DateTime('first day of this month 00:00');
    $m1 = (clone $m0)->modify('-1 month');
    $spentBetween = fn(int $a, int $b) => (int) val("SELECT COALESCE(SUM(price),0) FROM orders WHERE user_id = ? AND created_at >= ? AND created_at < ?
        AND refunded = 0 AND status NOT IN ('pending','failed')", [$uid, $a, $b]);
    $paid = int_row(row("SELECT COUNT(*) AS n, COALESCE(AVG(price),0) AS avg, COALESCE(MIN(price),0) AS min FROM orders
        WHERE user_id = ? AND refunded = 0 AND status NOT IN ('pending','failed')", [$uid]));

    $finished = $tot['success'] + $tot['nosms'];
    return [
        'breakdown' => $breakdown,
        'byProvider' => $byProvider,
        'thisMonth' => $spentBetween($m0->getTimestamp() * 1000, now() + 1),
        'lastMonth' => $spentBetween($m1->getTimestamp() * 1000, $m0->getTimestamp() * 1000),
        'avgPrice' => (int) round((float) $paid['avg']),
        'cheapest' => (int) $paid['min'],
        'orders' => (int) $tot['orders'],
        'success' => (int) $tot['success'],
        'successRate' => $finished ? (int) round($tot['success'] / $finished * 100) : null,
        'spent' => (int) $tot['spent'],
        'refunded' => (int) $tot['refunded'],
        'deposited' => $deposited,
        'daily' => $daily,
        'topServices' => $topServices,
        'topCountries' => $topCountries,
    ];
}

function valid_code($c): string
{
    $c = (string) $c;
    if (!preg_match('/^[a-z0-9_]{1,20}$/i', $c)) throw new HttpError(400, 'Invalid service');
    return $c;
}

// ---------------------------------------------------------------- routes
function route(string $m, string $path, array $Q, array $B): void
{
    $server = substr((string) ($Q['server'] ?? 'sb'), 0, 10);

    // ---- auth
    if ($m === 'POST' && $path === '/auth/register') {
        rate_limit('register', 10, 3600000);
        $email = strtolower(trim((string) ($B['email'] ?? '')));
        $name = mb_substr(trim((string) ($B['name'] ?? '')), 0, 80);
        $password = (string) ($B['password'] ?? '');
        if (!is_email($email)) send(400, ['error' => 'Enter a valid email']);
        if (strlen($password) < 8) send(400, ['error' => 'Password must be at least 8 characters']);
        $verify = email_verify_on();
        $existing = row('SELECT * FROM users WHERE email = ?', [$email]);
        if ($existing && ((int) $existing['email_verified'] || !$verify)) send(400, ['error' => 'Email already registered']);
        if ($existing) {
            // signed up before but never confirmed: take the new details and send a fresh code
            run('UPDATE users SET name = ?, password_hash = ? WHERE id = ?', [$name, hash_password($password), (int) $existing['id']]);
            $uid = (int) $existing['id'];
        } else {
            q('INSERT INTO users (email, name, password_hash, email_verified, created_at) VALUES (?, ?, ?, ?, ?)',
                [$email, $name, hash_password($password), $verify ? 0 : 1, now()]);
            $uid = insert_id();
        }
        if (!$verify) { create_session($uid); send(200, ['ok' => true]); }
        try { issue_code(['id' => $uid, 'email' => $email], 'verify'); }
        catch (HttpError $e) { if ($e->status !== 429) throw $e; }
        send(200, ['ok' => true, 'verify' => true, 'email' => $email]);
    }
    if ($m === 'POST' && $path === '/auth/login') {
        rate_limit('login', 15, 900000);
        $email = strtolower(trim((string) ($B['email'] ?? '')));
        $u = row('SELECT * FROM users WHERE email = ?', [$email]);
        if (!$u || !verify_password((string) ($B['password'] ?? ''), $u['password_hash'])) send(400, ['error' => 'Wrong email or password']);
        if ((int) $u['banned']) send(403, ['error' => 'Account suspended']);
        if (!(int) $u['email_verified'] && email_verify_on() && $u['role'] !== 'admin') {
            try { issue_code($u, 'verify'); } catch (HttpError $e) { if ($e->status !== 429) throw $e; }
            send(403, ['error' => 'Please confirm your email first. We sent a code to ' . $email . '.', 'verify' => true, 'email' => $email]);
        }
        create_session((int) $u['id']);
        send(200, ['ok' => true, 'role' => $u['role']]);
    }
    if ($m === 'POST' && $path === '/auth/verify') {
        rate_limit('verify', 30, 900000);
        $email = strtolower(trim((string) ($B['email'] ?? '')));
        $u = row('SELECT * FROM users WHERE email = ?', [$email]);
        if (!$u) send(400, ['error' => 'This code has expired. Ask for a new one.']);
        if ((int) $u['banned']) send(403, ['error' => 'Account suspended']);
        if (!(int) $u['email_verified']) {
            check_code((int) $u['id'], 'verify', (string) ($B['code'] ?? ''));
            run('UPDATE users SET email_verified = 1 WHERE id = ?', [(int) $u['id']]);
        }
        create_session((int) $u['id']);
        send(200, ['ok' => true, 'role' => $u['role']]);
    }
    if ($m === 'POST' && $path === '/auth/resend') {
        rate_limit('resend', 10, 900000);
        $email = strtolower(trim((string) ($B['email'] ?? '')));
        $u = row('SELECT * FROM users WHERE email = ?', [$email]);
        if ($u && !(int) $u['email_verified'] && !(int) $u['banned']) issue_code($u, 'verify');
        send(200, ['ok' => true]);
    }
    if ($m === 'POST' && $path === '/auth/forgot') {
        rate_limit('forgot', 8, 900000);
        $email = strtolower(trim((string) ($B['email'] ?? '')));
        if (!is_email($email)) send(400, ['error' => 'Enter a valid email']);
        $u = row('SELECT * FROM users WHERE email = ?', [$email]);
        // same answer whether or not the account exists, so emails can't be probed
        if ($u && !(int) $u['banned']) issue_code($u, 'reset');
        send(200, ['ok' => true, 'email' => $email]);
    }
    if ($m === 'POST' && $path === '/auth/reset') {
        rate_limit('reset', 20, 900000);
        $email = strtolower(trim((string) ($B['email'] ?? '')));
        $password = (string) ($B['password'] ?? '');
        if (strlen($password) < 8) send(400, ['error' => 'Password must be at least 8 characters']);
        $u = row('SELECT * FROM users WHERE email = ?', [$email]);
        if (!$u || (int) $u['banned']) send(400, ['error' => 'This code has expired. Ask for a new one.']);
        check_code((int) $u['id'], 'reset', (string) ($B['code'] ?? ''));
        run('UPDATE users SET password_hash = ?, email_verified = 1 WHERE id = ?', [hash_password($password), (int) $u['id']]);
        run('DELETE FROM sessions WHERE user_id = ?', [(int) $u['id']]); // log out everywhere else
        create_session((int) $u['id']);
        send(200, ['ok' => true, 'role' => $u['role']]);
    }
    if ($m === 'POST' && $path === '/auth/logout') {
        destroy_session();
        send(200, ['ok' => true]);
    }
    if ($m === 'POST' && $path === '/auth/password') {
        $user = require_user();
        $u = row('SELECT * FROM users WHERE id = ?', [$user['id']]);
        if (!verify_password((string) ($B['current'] ?? ''), $u['password_hash'])) send(400, ['error' => 'Current password is wrong']);
        $next = (string) ($B['password'] ?? '');
        if (strlen($next) < 8) send(400, ['error' => 'Password must be at least 8 characters']);
        run('UPDATE users SET password_hash = ? WHERE id = ?', [hash_password($next), $user['id']]);
        send(200, ['ok' => true]);
    }
    if ($m === 'GET' && $path === '/config') send(200, public_settings());

    if ($m === 'GET' && $path === '/me') {
        $u = require_user();
        $createdAt = (int) val('SELECT created_at FROM users WHERE id = ?', [$u['id']]);
        send(200, ['user' => ['id' => $u['id'], 'email' => $u['email'], 'name' => $u['name'], 'role' => $u['role'], 'balance' => $u['balance'], 'createdAt' => $createdAt], 'settings' => public_settings()]);
    }
    if ($m === 'POST' && $path === '/me/profile') {
        $u = require_user();
        run('UPDATE users SET name = ? WHERE id = ?', [mb_substr(trim((string) ($B['name'] ?? '')), 0, 80), $u['id']]);
        send(200, ['ok' => true]);
    }
    if ($m === 'GET' && $path === '/stats') send(200, stats_for(require_user()));

    // ---- catalog
    if ($m === 'GET' && $path === '/services') { require_user(); send(200, get_services_for($server)); }
    if ($m === 'GET' && preg_match('#^/services/([^/]+)/offers$#', $path, $mm)) {
        require_user();
        send(200, get_offers(valid_code(urldecode($mm[1])), ($Q['rank'] ?? '') === 'gold' ? 'gold' : 'all', $server));
    }
    if ($m === 'GET' && preg_match('#^/services/([^/]+)/countries/([^/]+)/providers$#', $path, $mm)) {
        require_user();
        $country = urldecode($mm[2]);
        if (!preg_match('/^\d{1,6}$/', $country)) throw new HttpError(400, 'Invalid service or country');
        send(200, get_provider_offers(valid_code(urldecode($mm[1])), $country, $server));
    }

    // ---- orders
    if ($m === 'POST' && $path === '/orders') {
        $u = require_user();
        rate_limit('buy', 30, 60000);
        send(200, buy_number($u, $B['service'] ?? '', $B['country'] ?? '', $B['expectedPrice'] ?? null, $B['offerId'] ?? null, $B['server'] ?? null));
    }
    if ($m === 'GET' && $path === '/orders') {
        $u = require_user();
        $active = ($Q['active'] ?? '') === '1';
        $kind = in_array($Q['kind'] ?? '', ['number', 'email', 'rent'], true) ? $Q['kind'] : null;
        $sql = 'SELECT * FROM orders WHERE user_id = ?' . ($active ? " AND status IN ('pending','waiting','received')" : '') . ($kind ? ' AND kind = ?' : '') . ' ORDER BY id DESC LIMIT 100';
        send(200, array_map('public_order', rows($sql, $kind ? [$u['id'], $kind] : [$u['id']])));
    }
    if ($m === 'GET' && $path === '/email/services') { require_user(); send(200, get_mail_catalog()); }
    if ($m === 'GET' && preg_match('#^/email/services/([^/]+)$#', $path, $mm)) { require_user(); send(200, get_mail_domains(valid_code(urldecode($mm[1])))); }
    if ($m === 'POST' && $path === '/email/orders') {
        $u = require_user();
        rate_limit('buy-email', 30, 60000);
        send(200, buy_email($u, $B['service'] ?? '', $B['domain'] ?? '', $B['expectedPrice'] ?? null));
    }
    if ($m === 'POST' && preg_match('#^/orders/(\d+)/(cancel|retry|finish)$#', $path, $mm)) {
        $u = require_user();
        if ($mm[2] === 'cancel') send(200, cancel_order($u, $mm[1]));
        if ($mm[2] === 'retry') send(200, request_another_code($u, $mm[1]));
        send(200, finish_order($u, $mm[1]));
    }

    // ---- rental numbers
    if ($m === 'GET' && $path === '/rent/catalog') {
        require_user();
        send(200, get_rent_catalog((string) ($Q['country'] ?? '187'), (int) ($Q['hours'] ?? 24)));
    }
    if ($m === 'POST' && $path === '/rent/orders') {
        $u = require_user();
        rate_limit('rent', 20, 60000);
        send(200, rent_number($u, $B['service'] ?? '', $B['country'] ?? '', $B['hours'] ?? 0, $B['expectedPrice'] ?? null));
    }
    if (preg_match('#^/orders/(\d+)/extend$#', $path, $mm)) {
        $u = require_user();
        if ($m === 'GET') send(200, rent_extend_options($u, $mm[1]));
        rate_limit('rent-extend', 20, 60000);
        send(200, rent_extend($u, $mm[1], $B['hours'] ?? 0, $B['expectedPrice'] ?? null));
    }

    // ---- wallet
    if ($m === 'GET' && $path === '/transactions') {
        $u = require_user();
        send(200, array_map('int_row', rows('SELECT id, amount, type, note, created_at FROM transactions WHERE user_id = ? ORDER BY id DESC LIMIT 100', [$u['id']])));
    }
    if ($m === 'GET' && $path === '/deposits') {
        $u = require_user();
        send(200, array_map('int_row', rows('SELECT id, amount, method, txn_ref, status, admin_note, created_at FROM deposits WHERE user_id = ? ORDER BY id DESC LIMIT 50', [$u['id']])));
    }
    if ($m === 'POST' && $path === '/deposits') {
        $u = require_user();
        rate_limit('deposit', 10, 3600000);
        $s = public_settings();
        $amount = to_minor($B['amount'] ?? 0);
        $method = trim((string) ($B['method'] ?? ''));
        $txnRef = mb_substr(trim((string) ($B['txnRef'] ?? '')), 0, 100);
        if ($amount < $s['minDeposit']) send(400, ['error' => 'Minimum deposit is ' . ($s['minDeposit'] / 100) . ' ' . $s['currency']]);
        if ($amount > 100000000) send(400, ['error' => 'Amount too large']);
        if (!in_array($method, $s['paymentMethods'], true)) send(400, ['error' => 'Choose a payment method']);
        if (mb_strlen($txnRef) < 4) send(400, ['error' => 'Enter the transaction ID']);
        if ((int) val("SELECT COUNT(*) FROM deposits WHERE user_id = ? AND status = 'pending'", [$u['id']]) >= 3) {
            send(400, ['error' => 'You already have 3 pending deposits. Please wait for approval.']);
        }
        if (val('SELECT 1 FROM deposits WHERE method = ? AND txn_ref = ?', [$method, $txnRef])) send(400, ['error' => 'This transaction ID was already submitted']);
        try {
            q('INSERT INTO deposits (user_id, amount, method, txn_ref, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [$u['id'], $amount, $method, $txnRef, now(), now()]);
        } catch (PDOException $e) {
            send(400, ['error' => 'This transaction ID was already submitted']);
        }
        send(200, ['ok' => true]);
    }

    // ---- admin
    if (str_starts_with($path, '/admin/')) admin_route($m, substr($path, 6), $Q, $B);
}

function admin_route(string $m, string $path, array $Q, array $B): void
{
    $admin = require_admin();

    if ($m === 'GET' && $path === '/stats') {
        $dayStart = (new DateTime('today'))->getTimestamp() * 1000;
        $balances = source_balances();
        send(200, [
            'mock' => cfg()['mock'],
            'providerBalance' => $balances['smsbower']['balance'] ?? null,
            'providerError' => $balances['smsbower']['error'] ?? null,
            'balances' => $balances,
            'users' => (int) val('SELECT COUNT(*) FROM users'),
            'userBalances' => (int) val('SELECT COALESCE(SUM(balance),0) FROM users'),
            'pendingDeposits' => (int) val("SELECT COUNT(*) FROM deposits WHERE status = 'pending'"),
            'activeOrders' => (int) val("SELECT COUNT(*) FROM orders WHERE status IN ('pending','waiting','received')"),
            'today' => int_row(row("SELECT COUNT(*) AS orders, COALESCE(SUM(price),0) AS sales, COALESCE(SUM(cost_usd),0) AS cost
                FROM orders WHERE created_at >= ? AND status IN ('received','completed')", [$dayStart])),
            'allTime' => int_row(row("SELECT COUNT(*) AS orders, COALESCE(SUM(price),0) AS sales, COALESCE(SUM(cost_usd),0) AS cost
                FROM orders WHERE status IN ('received','completed')")),
            'usdRate' => (float) (get_settings()['usd_rate'] ?? 1) ?: 1,
        ]);
    }
    if ($m === 'GET' && $path === '/users') {
        $search = '%' . trim((string) ($Q['q'] ?? '')) . '%';
        send(200, array_map('int_row', rows("SELECT u.id, u.email, u.name, u.role, u.balance, u.banned, u.created_at,
            (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) AS orders
            FROM users u WHERE u.email LIKE ? OR u.name LIKE ? ORDER BY u.id DESC LIMIT 200", [$search, $search])));
    }
    if ($m === 'POST' && preg_match('#^/users/(\d+)/adjust$#', $path, $mm)) {
        $amount = to_minor($B['amount'] ?? 0);
        $note = mb_substr((string) ($B['note'] ?? 'Admin adjustment'), 0, 200);
        if ($amount === 0) send(400, ['error' => 'Enter a non-zero amount']);
        tx(fn() => change_balance((int) $mm[1], $amount, 'adjust', 'admin:' . $admin['id'], $note));
        send(200, ['ok' => true]);
    }
    if ($m === 'POST' && preg_match('#^/users/(\d+)/ban$#', $path, $mm)) {
        $id = (int) $mm[1];
        if ($id === $admin['id']) send(400, ['error' => "You can't ban yourself"]);
        run('UPDATE users SET banned = ? WHERE id = ?', [!empty($B['banned']) ? 1 : 0, $id]);
        if (!empty($B['banned'])) run('DELETE FROM sessions WHERE user_id = ?', [$id]);
        send(200, ['ok' => true]);
    }
    if ($m === 'GET' && $path === '/orders') {
        $status = (string) ($Q['status'] ?? '');
        $list = rows('SELECT o.*, u.email FROM orders o JOIN users u ON u.id = o.user_id ' . ($status !== '' ? 'WHERE o.status = ? ' : '') . 'ORDER BY o.id DESC LIMIT 200', $status !== '' ? [$status] : []);
        send(200, array_map(fn($o) => public_order($o) + ['email' => $o['email'], 'costUsd' => $o['cost_usd'] === null ? null : (float) $o['cost_usd'],
            'activationId' => $o['activation_id'], 'partnerId' => $o['provider_id'], 'providerKey' => $o['provider'], 'error' => $o['error']], $list));
    }
    if ($m === 'GET' && $path === '/deposits') {
        $status = (string) ($Q['status'] ?? 'pending');
        send(200, array_map('int_row', rows('SELECT d.*, u.email FROM deposits d JOIN users u ON u.id = d.user_id ' . ($status === 'all' ? '' : 'WHERE d.status = ? ') . 'ORDER BY d.id DESC LIMIT 200', $status === 'all' ? [] : [$status])));
    }
    if ($m === 'POST' && preg_match('#^/deposits/(\d+)/(approve|reject)$#', $path, $mm)) {
        $id = (int) $mm[1];
        $approve = $mm[2] === 'approve';
        $note = mb_substr((string) ($B['note'] ?? ''), 0, 200) ?: null;
        $ok = tx(function () use ($id, $approve, $note) {
            $n = run("UPDATE deposits SET status = ?, admin_note = ?, updated_at = ? WHERE id = ? AND status = 'pending'", [$approve ? 'approved' : 'rejected', $note, now(), $id]);
            if ($n !== 1) return false; // already handled -> never credit twice
            if ($approve) {
                $d = row('SELECT * FROM deposits WHERE id = ?', [$id]);
                change_balance((int) $d['user_id'], (int) $d['amount'], 'deposit', "deposit:{$d['id']}", "{$d['method']} {$d['txn_ref']}");
            }
            return true;
        });
        if (!$ok) send(400, ['error' => 'Deposit was already processed']);
        send(200, ['ok' => true]);
    }
    if ($m === 'GET' && $path === '/providers') {
        $s = get_settings();
        $balances = source_balances();
        $counts = [];
        foreach (rows("SELECT provider AS p, COUNT(*) AS n, SUM(CASE WHEN status IN ('received','completed') THEN 1 ELSE 0 END) AS ok FROM orders GROUP BY provider") as $r) $counts[$r['p']] = $r;
        send(200, [
            'margin' => (float) ($s['margin_percent'] ?? 0),
            'balances' => $balances,
            'providers' => array_map(fn($p) => [
                'id' => $p['id'], 'label' => $p['label'], 'source' => $p['source'], 'upstream' => $p['upstream'],
                'name' => ($s["provider_{$p['id']}_name"] ?? '') ?: $p['defaultName'],
                'tagline' => $s["provider_{$p['id']}_tagline"] ?? $p['defaultTagline'],
                'letter' => $p['letter'],
                'enabled' => ($s["provider_{$p['id']}_enabled"] ?? '1') !== '0',
                'connected' => provider_connected($p), 'mode' => source_mode($p),
                'orders' => (int) ($counts[$p['id']]['n'] ?? 0), 'success' => (int) ($counts[$p['id']]['ok'] ?? 0),
            ], PROVIDERS),
        ]);
    }
    if ($m === 'POST' && preg_match('#^/providers/([a-z_]+)$#', $path, $mm)) {
        $p = provider_by_id($mm[1]);
        if (!$p) send(404, ['error' => 'Unknown provider']);
        if (array_key_exists('enabled', $B)) set_setting("provider_{$p['id']}_enabled", $B['enabled'] ? '1' : '0');
        if (array_key_exists('name', $B)) {
            $name = mb_substr(trim((string) $B['name']), 0, 30);
            if ($name === '') send(400, ['error' => 'Name cannot be empty']);
            set_setting("provider_{$p['id']}_name", $name);
        }
        if (array_key_exists('tagline', $B)) set_setting("provider_{$p['id']}_tagline", mb_substr(trim((string) $B['tagline']), 0, 60));
        clear_catalog_cache();
        send(200, ['ok' => true]);
    }
    if ($m === 'GET' && $path === '/settings') send(200, admin_settings());
    if ($m === 'POST' && $path === '/mail/test') {
        [$html, $text] = code_email('Test email', 'If you can read this, your site can send emails: verification codes and password resets will arrive.', '123456', 'This is only a test. No action is needed.');
        $ok = send_mail($admin['email'], 'Test email from your SMS panel', $html, $text);
        if (!$ok) send(502, ['error' => 'The mail server did not accept the email. Check the SMTP settings in config.php.']);
        send(200, ['ok' => true, 'to' => $admin['email'], 'via' => cfg()['mail']['driver']]);
    }
    if ($m === 'POST' && $path === '/fx/refresh') {
        try {
            send(200, ['ok' => true] + refresh_rates() + ['settings' => admin_settings()]);
        } catch (Throwable $e) {
            send(502, ['error' => 'Could not load exchange rates: ' . $e->getMessage()]);
        }
    }
    if ($m === 'POST' && $path === '/settings') {
        foreach (setting_keys() as $key) {
            if (!array_key_exists($key, $B)) continue;
            $value = trim((string) $B[$key]);
            if (in_array($key, ['usd_rate', 'margin_percent', 'min_deposit'], true) && (!is_numeric($value) || (float) $value < 0)) {
                send(400, ['error' => "$key must be a number"]);
            }
            if (in_array($key, ['rent_enabled', 'currency_auto', 'email_verify'], true)) $value = $value === '0' ? '0' : '1';
            set_setting($key, mb_substr($value, 0, 2000));
        }
        clear_catalog_cache();
        send(200, admin_settings());
    }
}

/** All settings for the admin form (internal bookkeeping keys left out). */
function admin_settings(): array
{
    $s = get_settings();
    unset($s['schema_version'], $s['admin_synced']);
    return $s;
}
