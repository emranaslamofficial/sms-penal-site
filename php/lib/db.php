<?php
// Database: MySQL on Hostinger (or SQLite for local testing).
// All money is stored as integers in the minor unit of the site currency (paisa for PKR).
declare(strict_types=1);

const SCHEMA_VERSION = '4';

// Dashboard banners, one per line: Title | Subtitle | Button | Link. *words* are highlighted.
const PROMO_DEFAULT = "Meet our *4 providers* | Provider A, B, C and D: compare prices and stock, pick the one you like. One wallet for all of them. | Explore providers | #buy\n"
    . "Rent a number *for days* | Keep one number for 1 to 30 days and read every SMS it receives. Perfect for accounts that ask for a code again. | Rent a number | #rent\n"
    . "Cheap *USA numbers* are here | Real USA numbers for WhatsApp, Telegram and Google at our lowest prices ever. | Get a USA number | #buy\n"
    . "*Gold* partners on Provider A | Top-ranked partners with the best delivery rate. Pick “Gold” on any country for the most reliable numbers. | Try Gold | #buy\n"
    . "No SMS? *100% refund* | If a code doesn’t arrive, your money goes straight back to your balance. Automatically. | How it works | #help\n"
    . "Top up in *minutes* | Add funds with JazzCash, Easypaisa, bank transfer or USDT. Quick verification, instant shopping. | Add funds | #wallet";

// The previous default; replaced by the new one automatically unless the admin edited it
const PROMO_PREVIOUS = "Meet our 4 providers | Provider A, B, C and D: compare prices and stock, pick the one you like. One wallet for all of them. | Explore providers | #buy\n"
    . "Cheap USA numbers are here | Provider C brings real USA numbers for WhatsApp, Telegram and Google at our lowest prices ever. | Try Provider C | #buy\n"
    . "Gold partners on Provider A | Top-ranked partners with the best delivery rate. Pick “Gold” on any country for the most reliable numbers. | Try Gold | #buy\n"
    . "No SMS? 100% refund | If a code doesn’t arrive, your money goes straight back to your balance. Automatically. | How it works | #help\n"
    . "Top up in minutes | Add funds with JazzCash, Easypaisa, bank transfer or USDT. Quick verification, instant shopping. | Add funds | #wallet";

$GLOBALS['DB_DRIVER'] = null;

function db(): PDO
{
    static $pdo = null;
    if ($pdo) return $pdo;
    $d = cfg()['db'];
    // No MySQL database filled in yet -> use the SQLite file in /data
    $driver = (($d['driver'] ?? 'mysql') === 'sqlite' || trim((string) ($d['name'] ?? '')) === '') ? 'sqlite' : 'mysql';
    $GLOBALS['DB_DRIVER'] = $driver;
    $opts = [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ];
    if ($driver === 'sqlite') {
        $path = $d['path'] ?? APP_ROOT . '/data/app.db';
        if (!is_dir(dirname($path))) mkdir(dirname($path), 0775, true);
        $pdo = new PDO('sqlite:' . $path, null, null, $opts);
        $pdo->exec('PRAGMA busy_timeout = 8000');
        $pdo->exec('PRAGMA journal_mode = WAL');
    } else {
        $opts[PDO::ATTR_EMULATE_PREPARES] = false;
        $opts[PDO::MYSQL_ATTR_FOUND_ROWS] = true; // rowCount() = matched rows
        $dsn = sprintf('mysql:host=%s;port=%d;dbname=%s;charset=utf8mb4', $d['host'] ?? 'localhost', (int) ($d['port'] ?? 3306), $d['name'] ?? '');
        $pdo = new PDO($dsn, (string) ($d['user'] ?? ''), (string) ($d['pass'] ?? ''), $opts);
    }
    migrate($pdo, $driver);
    return $pdo;
}

function is_mysql(): bool
{
    db();
    return $GLOBALS['DB_DRIVER'] === 'mysql';
}

function q(string $sql, array $p = []): PDOStatement
{
    $st = db()->prepare($sql);
    $st->execute(array_values($p));
    return $st;
}
function row(string $sql, array $p = []): ?array
{
    $r = q($sql, $p)->fetch();
    return $r === false ? null : $r;
}
function rows(string $sql, array $p = []): array
{
    return q($sql, $p)->fetchAll();
}
function val(string $sql, array $p = [])
{
    $r = q($sql, $p)->fetch(PDO::FETCH_NUM);
    return $r === false ? null : $r[0];
}
/** Run a write statement, return the number of matched rows. */
function run(string $sql, array $p = []): int
{
    return q($sql, $p)->rowCount();
}
function insert_id(): int
{
    return (int) db()->lastInsertId();
}

/** INSERT ... or UPDATE the non-key columns when the key already exists. */
function upsert(string $table, array $data, string $key): void
{
    $cols = array_keys($data);
    $place = implode(', ', array_fill(0, count($cols), '?'));
    $sql = "INSERT INTO $table (" . implode(', ', $cols) . ") VALUES ($place)";
    $upd = array_values(array_filter($cols, fn($c) => $c !== $key));
    if (is_mysql()) {
        $sql .= ' ON DUPLICATE KEY UPDATE ' . implode(', ', array_map(fn($c) => "$c = VALUES($c)", $upd));
    } else {
        $sql .= " ON CONFLICT($key) DO UPDATE SET " . implode(', ', array_map(fn($c) => "$c = excluded.$c", $upd));
    }
    q($sql, array_values($data));
}

/** INSERT that silently does nothing if the key exists. */
function insert_ignore(string $table, array $data): void
{
    $cols = array_keys($data);
    $verb = is_mysql() ? 'INSERT IGNORE INTO' : 'INSERT OR IGNORE INTO';
    q("$verb $table (" . implode(', ', $cols) . ') VALUES (' . implode(', ', array_fill(0, count($cols), '?')) . ')', array_values($data));
}

/** Run $fn inside a transaction; rolls back on any exception. */
function tx(callable $fn)
{
    $pdo = db();
    if (is_mysql()) $pdo->beginTransaction();
    else $pdo->exec('BEGIN IMMEDIATE');
    try {
        $result = $fn();
        if (is_mysql()) $pdo->commit();
        else $pdo->exec('COMMIT');
        return $result;
    } catch (Throwable $e) {
        if (is_mysql()) { if ($pdo->inTransaction()) $pdo->rollBack(); }
        else { try { $pdo->exec('ROLLBACK'); } catch (Throwable $ignored) {} }
        throw $e;
    }
}

/** Add (or subtract, with a negative amount) money and write a ledger row. Call inside tx(). */
function change_balance(int $userId, int $amount, string $type, ?string $ref, ?string $note): void
{
    $n = $amount < 0
        ? run('UPDATE users SET balance = balance + ? WHERE id = ? AND balance >= ?', [$amount, $userId, -$amount])
        : run('UPDATE users SET balance = balance + ? WHERE id = ?', [$amount, $userId]);
    if ($n !== 1) throw new HttpError(400, 'Insufficient balance');
    q('INSERT INTO transactions (user_id, amount, type, ref, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [$userId, $amount, $type, $ref, $note === null ? null : mb_substr($note, 0, 300), now()]);
}

// ---------------------------------------------------------------- settings
function default_settings(): array
{
    $d = [
        'site_name' => 'SMS Panel',
        'currency' => 'PKR',
        'usd_rate' => '280',
        'margin_percent' => '20',
        'min_deposit' => '200',
        'payment_instructions' => 'Send the amount to JazzCash / Easypaisa 03XX-XXXXXXX (Account Name), then submit the transaction ID below. Your balance is added after admin approval.',
        'payment_methods' => 'JazzCash,Easypaisa,Bank Transfer,USDT (TRC20)',
        'support_whatsapp' => '',
        'support_telegram' => '',
        'support_email' => '',
        'announcement' => '',
        'currency_rates' => implode("\n", ['USD=280', 'USDT=281', 'EUR=325', 'INR=3.35', 'AED=76.2']),
        'currency_auto' => '1',
        'rent_enabled' => '1',
        'email_verify' => '1',
        'currency_rates_updated' => '',
        // *words* between asterisks are highlighted on the banner
        'promo_banners' => PROMO_DEFAULT,
    ];
    return $d;
}
function setting_keys(): array
{
    return array_keys(default_settings());
}

function get_settings(): array
{
    if (isset($GLOBALS['SETTINGS_CACHE'])) return $GLOBALS['SETTINGS_CACHE'];
    $out = [];
    foreach (rows('SELECT name, value FROM settings') as $r) $out[$r['name']] = (string) $r['value'];
    return $GLOBALS['SETTINGS_CACHE'] = $out;
}

function set_setting(string $key, string $value): void
{
    upsert('settings', ['name' => $key, 'value' => $value], 'name');
    unset($GLOBALS['SETTINGS_CACHE']);
}

// ---------------------------------------------------------------- key/value cache (provider price lists etc.)
/** -> ['v' => value, 'at' => saved ms] or null */
function cache_get(string $key): ?array
{
    $r = row('SELECT v, at FROM cache WHERE k = ?', [$key]);
    if (!$r) return null;
    return ['v' => json_decode((string) $r['v'], true), 'at' => (int) $r['at']];
}
function cache_put(string $key, $value): void
{
    upsert('cache', ['k' => $key, 'v' => json_out($value), 'at' => now()], 'k');
}
function cache_del_prefix(string $prefix): void
{
    run('DELETE FROM cache WHERE k LIKE ?', [$prefix . '%']);
}

/** Simple lease lock shared by all PHP processes. True if acquired. */
function acquire_lock(string $name, int $ms): bool
{
    insert_ignore('locks', ['name' => $name, 'until_at' => 0]);
    $t = now();
    return run('UPDATE locks SET until_at = ? WHERE name = ? AND until_at < ?', [$t + $ms, $name, $t]) === 1;
}
function release_lock(string $name): void
{
    run('UPDATE locks SET until_at = 0 WHERE name = ?', [$name]);
}

// ---------------------------------------------------------------- schema
function migrate(PDO $pdo, string $driver): void
{
    try {
        $v = $pdo->query("SELECT value FROM settings WHERE name = 'schema_version'")->fetchColumn();
        if ($v === SCHEMA_VERSION) {
            ensure_admin_once();
            return;
        }
    } catch (Throwable $e) {
        // tables don't exist yet
    }

    if ($driver === 'mysql') {
        $t = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4';
        $stmts = [
            "CREATE TABLE IF NOT EXISTS users (
              id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
              email VARCHAR(200) NOT NULL UNIQUE,
              name VARCHAR(100) NOT NULL DEFAULT '',
              password_hash VARCHAR(255) NOT NULL,
              role VARCHAR(10) NOT NULL DEFAULT 'user',
              balance BIGINT NOT NULL DEFAULT 0,
              banned TINYINT NOT NULL DEFAULT 0,
              created_at BIGINT NOT NULL)$t",
            "CREATE TABLE IF NOT EXISTS sessions (
              token CHAR(64) PRIMARY KEY,
              user_id INT UNSIGNED NOT NULL,
              expires_at BIGINT NOT NULL,
              KEY idx_sess_user (user_id))$t",
            "CREATE TABLE IF NOT EXISTS orders (
              id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
              user_id INT UNSIGNED NOT NULL,
              kind VARCHAR(10) NOT NULL DEFAULT 'number',
              service VARCHAR(30) NOT NULL,
              service_name VARCHAR(150) NOT NULL DEFAULT '',
              country VARCHAR(80) NOT NULL,
              country_name VARCHAR(150) NOT NULL DEFAULT '',
              country_iso VARCHAR(5) NULL,
              provider VARCHAR(10) NOT NULL DEFAULT 'sb',
              provider_id VARCHAR(40) NULL,
              price BIGINT NOT NULL,
              cost_usd DOUBLE NULL,
              activation_id VARCHAR(64) NULL,
              phone VARCHAR(200) NULL,
              status VARCHAR(12) NOT NULL,
              codes VARCHAR(2000) NOT NULL DEFAULT '[]',
              last_sms TEXT NULL,
              refunded TINYINT NOT NULL DEFAULT 0,
              error VARCHAR(500) NULL,
              created_at BIGINT NOT NULL,
              updated_at BIGINT NOT NULL,
              expires_at BIGINT NULL,
              KEY idx_orders_user (user_id, id),
              KEY idx_orders_status (status),
              KEY idx_orders_activation (activation_id))$t",
            "CREATE TABLE IF NOT EXISTS transactions (
              id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
              user_id INT UNSIGNED NOT NULL,
              amount BIGINT NOT NULL,
              type VARCHAR(20) NOT NULL,
              ref VARCHAR(60) NULL,
              note VARCHAR(300) NULL,
              created_at BIGINT NOT NULL,
              KEY idx_tx_user (user_id, id))$t",
            "CREATE TABLE IF NOT EXISTS deposits (
              id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
              user_id INT UNSIGNED NOT NULL,
              amount BIGINT NOT NULL,
              method VARCHAR(50) NOT NULL,
              txn_ref VARCHAR(100) NOT NULL,
              status VARCHAR(10) NOT NULL DEFAULT 'pending',
              admin_note VARCHAR(200) NULL,
              created_at BIGINT NOT NULL,
              updated_at BIGINT NOT NULL,
              UNIQUE KEY idx_deposit_ref (method, txn_ref),
              KEY idx_dep_user (user_id))$t",
            "CREATE TABLE IF NOT EXISTS settings (name VARCHAR(100) PRIMARY KEY, value TEXT NOT NULL)$t",
            "CREATE TABLE IF NOT EXISTS cache (k VARCHAR(191) PRIMARY KEY, v MEDIUMTEXT NOT NULL, at BIGINT NOT NULL)$t",
            "CREATE TABLE IF NOT EXISTS hits (k VARCHAR(191) PRIMARY KEY, n INT NOT NULL, reset_at BIGINT NOT NULL)$t",
            "CREATE TABLE IF NOT EXISTS locks (name VARCHAR(50) PRIMARY KEY, until_at BIGINT NOT NULL)$t",
        ];
    } else {
        $stmts = [
            "CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '',
              password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user', balance INTEGER NOT NULL DEFAULT 0, banned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)",
            "CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL)",
            "CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'number',
              service TEXT NOT NULL, service_name TEXT NOT NULL DEFAULT '', country TEXT NOT NULL, country_name TEXT NOT NULL DEFAULT '', country_iso TEXT,
              provider TEXT NOT NULL DEFAULT 'sb', provider_id TEXT, price INTEGER NOT NULL, cost_usd REAL, activation_id TEXT, phone TEXT,
              status TEXT NOT NULL, codes TEXT NOT NULL DEFAULT '[]', last_sms TEXT, refunded INTEGER NOT NULL DEFAULT 0, error TEXT,
              created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER)",
            "CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, id)",
            "CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status)",
            "CREATE INDEX IF NOT EXISTS idx_orders_activation ON orders(activation_id)",
            "CREATE TABLE IF NOT EXISTS transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, amount INTEGER NOT NULL,
              type TEXT NOT NULL, ref TEXT, note TEXT, created_at INTEGER NOT NULL)",
            "CREATE INDEX IF NOT EXISTS idx_tx_user ON transactions(user_id, id)",
            "CREATE TABLE IF NOT EXISTS deposits (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, amount INTEGER NOT NULL, method TEXT NOT NULL,
              txn_ref TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', admin_note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_deposit_ref ON deposits(method, txn_ref)",
            "CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)",
            "CREATE TABLE IF NOT EXISTS cache (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL)",
            "CREATE TABLE IF NOT EXISTS hits (k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset_at INTEGER NOT NULL)",
            "CREATE TABLE IF NOT EXISTS locks (name TEXT PRIMARY KEY, until_at INTEGER NOT NULL)",
        ];
    }
    foreach ($stmts as $s) $pdo->exec($s);

    // v2: rental numbers keep every SMS and their rental length
    $cols = $driver === 'mysql'
        ? $pdo->query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders'")->fetchAll(PDO::FETCH_COLUMN)
        : array_column($pdo->query('PRAGMA table_info(orders)')->fetchAll(PDO::FETCH_ASSOC), 'name');
    if (!in_array('messages', $cols, true)) $pdo->exec('ALTER TABLE orders ADD COLUMN messages TEXT NULL');
    if (!in_array('rent_hours', $cols, true)) $pdo->exec('ALTER TABLE orders ADD COLUMN rent_hours INT NULL');

    // v4: email verification. Existing accounts count as verified (default 1); new sign-ups start at 0.
    $ucols = $driver === 'mysql'
        ? $pdo->query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'")->fetchAll(PDO::FETCH_COLUMN)
        : array_column($pdo->query('PRAGMA table_info(users)')->fetchAll(PDO::FETCH_ASSOC), 'name');
    if (!in_array('email_verified', $ucols, true)) $pdo->exec('ALTER TABLE users ADD COLUMN email_verified INT NOT NULL DEFAULT 1');
    $pdo->exec($driver === 'mysql'
        ? 'CREATE TABLE IF NOT EXISTS email_codes (id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, user_id INT UNSIGNED NOT NULL, purpose VARCHAR(10) NOT NULL,
             code_hash CHAR(64) NOT NULL, attempts INT NOT NULL DEFAULT 0, expires_at BIGINT NOT NULL, created_at BIGINT NOT NULL, KEY idx_codes_user (user_id, purpose)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4'
        : 'CREATE TABLE IF NOT EXISTS email_codes (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, purpose TEXT NOT NULL,
             code_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)');

    $defaults = default_settings();
    foreach (PROVIDERS as $p) {
        $defaults["provider_{$p['id']}_enabled"] = '1';
        $defaults["provider_{$p['id']}_name"] = $p['defaultName'];
        $defaults["provider_{$p['id']}_tagline"] = $p['defaultTagline'];
    }
    foreach ($defaults as $k => $v) insert_ignore('settings', ['name' => $k, 'value' => $v]);
    // v3: new banner set (with rentals) if the admin never changed the old one
    $pdo->prepare("UPDATE settings SET value = ? WHERE name = 'promo_banners' AND REPLACE(value, CHAR(13), '') = ?")->execute([PROMO_DEFAULT, PROMO_PREVIOUS]);
    set_setting('schema_version', SCHEMA_VERSION);
    ensure_admin_once();
}
