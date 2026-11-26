<?php
// Accounts, login sessions (cookie "sid"), rate limiting and the admin account from config.php.
declare(strict_types=1);

const SESSION_DAYS = 30;
const SESSION_COOKIE = 'sid';

function hash_password(string $password): string
{
    return password_hash($password, PASSWORD_DEFAULT);
}

function verify_password(string $password, string $stored): bool
{
    return password_verify($password, $stored);
}

function is_https(): bool
{
    if (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') return true;
    if (strtolower((string) ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '')) === 'https') return true;
    return (int) ($_SERVER['SERVER_PORT'] ?? 0) === 443;
}

/** Best guess of the visitor's IP (Hostinger's CDN passes the real one in a header). */
function client_ip(): string
{
    foreach (['HTTP_CF_CONNECTING_IP', 'HTTP_X_REAL_IP', 'HTTP_X_FORWARDED_FOR'] as $h) {
        if (!empty($_SERVER[$h])) return trim(explode(',', (string) $_SERVER[$h])[0]);
    }
    return (string) ($_SERVER['REMOTE_ADDR'] ?? '0.0.0.0');
}

function create_session(int $userId): void
{
    $token = bin2hex(random_bytes(32));
    $expires = now() + SESSION_DAYS * 86400000;
    q('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)', [$token, $userId, $expires]);
    setcookie(SESSION_COOKIE, $token, [
        'expires' => time() + SESSION_DAYS * 86400,
        'path' => '/',
        'secure' => is_https(),
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
}

function destroy_session(): void
{
    $token = (string) ($_COOKIE[SESSION_COOKIE] ?? '');
    if ($token !== '') run('DELETE FROM sessions WHERE token = ?', [$token]);
    setcookie(SESSION_COOKIE, '', ['expires' => time() - 3600, 'path' => '/', 'secure' => is_https(), 'httponly' => true, 'samesite' => 'Lax']);
}

/** The logged-in user for this request, or null. */
function current_user(): ?array
{
    if (array_key_exists('CURRENT_USER', $GLOBALS)) return $GLOBALS['CURRENT_USER'];
    $user = null;
    $token = (string) ($_COOKIE[SESSION_COOKIE] ?? '');
    if ($token !== '' && preg_match('/^[a-f0-9]{64}$/', $token)) {
        $r = row('SELECT u.id, u.email, u.name, u.role, u.balance, u.banned FROM sessions s JOIN users u ON u.id = s.user_id
                  WHERE s.token = ? AND s.expires_at > ?', [$token, now()]);
        if ($r && !(int) $r['banned']) {
            $user = ['id' => (int) $r['id'], 'email' => $r['email'], 'name' => $r['name'], 'role' => $r['role'], 'balance' => (int) $r['balance']];
        }
    }
    return $GLOBALS['CURRENT_USER'] = $user;
}

function require_user(): array
{
    $u = current_user();
    if (!$u) throw new HttpError(401, 'Please log in');
    return $u;
}

function require_admin(): array
{
    $u = current_user();
    if (!$u || $u['role'] !== 'admin') throw new HttpError(403, 'Admin only');
    return $u;
}

/** Fixed-window rate limit per IP, shared by all PHP processes through the database. */
function rate_limit(string $key, int $limit, int $windowMs): void
{
    $id = substr($key . ':' . client_ip(), 0, 190);
    $t = now();
    $r = row('SELECT n, reset_at FROM hits WHERE k = ?', [$id]);
    if (!$r || (int) $r['reset_at'] < $t) {
        upsert('hits', ['k' => $id, 'n' => 1, 'reset_at' => $t + $windowMs], 'k');
        return;
    }
    run('UPDATE hits SET n = n + 1 WHERE k = ?', [$id]);
    if ((int) $r['n'] + 1 > $limit) throw new HttpError(429, 'Too many attempts, please wait a few minutes');
}

/** Create (or promote) the admin account from config.php. Runs again only when the email changes. */
function ensure_admin_once(): void
{
    $c = cfg();
    if ($c['adminEmail'] === '' || $c['adminPassword'] === '') return;
    $mark = sha1($c['adminEmail']);
    if ((get_settings()['admin_synced'] ?? '') === $mark) return;
    $existing = row('SELECT id, role FROM users WHERE email = ?', [$c['adminEmail']]);
    if (!$existing) {
        q("INSERT INTO users (email, name, password_hash, role, created_at) VALUES (?, 'Admin', ?, 'admin', ?)",
            [$c['adminEmail'], hash_password($c['adminPassword']), now()]);
    } elseif ($existing['role'] !== 'admin') {
        run("UPDATE users SET role = 'admin' WHERE id = ?", [(int) $existing['id']]);
    }
    set_setting('admin_synced', $mark);
}
