<?php
// Shared setup: configuration, error types, HTTP client and small helpers.
declare(strict_types=1);

define('APP_ROOT', dirname(__DIR__));

/** An error that is safe to show to the user, with an HTTP status. */
final class HttpError extends Exception
{
    public int $status;
    public function __construct(int $status, string $message)
    {
        parent::__construct($message);
        $this->status = $status;
    }
}

/** An error from a number provider (SMSBower, SMS Activate). errCode is e.g. NO_NUMBERS, BAD_KEY. */
final class ProviderError extends Exception
{
    public string $errCode;
    public string $raw;
    public int $httpStatus;
    public ?int $retryAfter = null;
    public function __construct(string $code, string $raw = '', int $httpStatus = 0)
    {
        parent::__construct($code);
        $this->errCode = $code;
        $this->raw = $raw;
        $this->httpStatus = $httpStatus;
    }
}

/** Current time in milliseconds (same unit the frontend uses). */
function now(): int
{
    return (int) floor(microtime(true) * 1000);
}

/** Settings from config.php, with defaults and derived values. */
function cfg(): array
{
    static $c = null;
    if ($c !== null) return $c;
    $file = getenv('SMS_PANEL_CONFIG') ?: APP_ROOT . '/config.php';
    if (!is_file($file)) throw new RuntimeException('config.php is missing');
    $u = require $file;
    // Unfilled "__PLACEHOLDER__" values count as empty
    foreach ($u as $k => $v) if (is_string($v) && preg_match('/^__[A-Z_]+__$/', $v)) $u[$k] = '';
    $sbKey = trim((string) ($u['smsbower_api_key'] ?? ''));
    $saKey = trim((string) ($u['smsactivate_api_key'] ?? ''));
    // Mock mode simulates the providers so the site can be tested for free. On automatically without a key.
    $mock = !empty($u['smsbower_mock']) || $sbKey === '';
    $c = [
        'apiKey' => $sbKey,
        'apiUrl' => (string) ($u['smsbower_api_url'] ?? 'https://smsbower.page/stubs/handler_api.php'),
        'mock' => $mock,
        'saApiKey' => $saKey,
        'saApiUrl' => rtrim((string) ($u['smsactivate_api_url'] ?? 'https://api.smsactivate.uk'), '/'),
        'saMock' => !empty($u['smsactivate_mock']) || ($saKey === '' && $mock),
        'adminEmail' => strtolower(trim((string) ($u['admin_email'] ?? ''))),
        'adminPassword' => (string) ($u['admin_password'] ?? ''),
        'webhookSecret' => (string) ($u['webhook_secret'] ?? ''),
        'webhookIps' => array_values(array_filter(array_map('trim', (array) ($u['webhook_ips'] ?? [])))),
        'cronSecret' => (string) ($u['cron_secret'] ?? ''),
        'db' => (array) ($u['db'] ?? ['driver' => 'sqlite']),
        'orderTtlMinutes' => max(1, (int) ($u['order_ttl_minutes'] ?? 20)),
        'cancelAfterSeconds' => 120,
        'timezone' => (string) ($u['timezone'] ?? 'Asia/Karachi'),
        'mail' => [
            'driver' => trim((string) ($u['smtp_host'] ?? '')) !== '' ? 'smtp' : (($u['mail_driver'] ?? '') === 'log' ? 'log' : 'mail'),
            'smtp_host' => trim((string) ($u['smtp_host'] ?? '')),
            'smtp_port' => (int) ($u['smtp_port'] ?? 465) ?: 465,
            'smtp_user' => trim((string) ($u['smtp_user'] ?? '')),
            'smtp_pass' => (string) ($u['smtp_pass'] ?? ''),
            'from' => trim((string) ($u['mail_from'] ?? '')),
            'from_name' => trim((string) ($u['mail_from_name'] ?? '')),
        ],
    ];
    date_default_timezone_set($c['timezone']);
    return $c;
}

/**
 * Minimal HTTP client (cURL). Returns ['status' => int, 'body' => string, 'headers' => [lowercase name => value]].
 * Network failures throw ProviderError('NETWORK').
 */
function http_request(string $method, string $url, array $headers = [], ?string $body = null, float $timeout = 20): array
{
    $ch = curl_init($url);
    $respHeaders = [];
    $h = [];
    foreach ($headers as $k => $v) $h[] = "$k: $v";
    curl_setopt_array($ch, [
        CURLOPT_CUSTOMREQUEST => $method,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_HTTPHEADER => $h,
        CURLOPT_TIMEOUT_MS => (int) ($timeout * 1000),
        CURLOPT_CONNECTTIMEOUT_MS => (int) min($timeout * 1000, 8000),
        CURLOPT_FOLLOWLOCATION => true,
        CURLOPT_MAXREDIRS => 3,
        CURLOPT_USERAGENT => 'sms-panel/1.0',
        CURLOPT_HEADERFUNCTION => function ($ch, $line) use (&$respHeaders) {
            $p = strpos($line, ':');
            if ($p !== false) $respHeaders[strtolower(trim(substr($line, 0, $p)))] = trim(substr($line, $p + 1));
            return strlen($line);
        },
    ]);
    if ($body !== null) curl_setopt($ch, CURLOPT_POSTFIELDS, $body);
    // Windows PHP ships without a CA bundle; use the system certificate store there
    if (PHP_OS_FAMILY === 'Windows' && defined('CURLSSLOPT_NATIVE_CA')) curl_setopt($ch, CURLOPT_SSL_OPTIONS, CURLSSLOPT_NATIVE_CA);
    $out = curl_exec($ch);
    if ($out === false) {
        $err = curl_error($ch);
        curl_close($ch);
        throw new ProviderError('NETWORK', $err);
    }
    $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    curl_close($ch);
    return ['status' => $status, 'body' => (string) $out, 'headers' => $respHeaders];
}

/** Decode JSON into arrays; null on invalid JSON. */
function json_in(string $text)
{
    if ($text === '') return null;
    try {
        return json_decode($text, true, 512, JSON_THROW_ON_ERROR | JSON_BIGINT_AS_STRING);
    } catch (JsonException $e) {
        return null;
    }
}

function json_out($data): string
{
    return json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRESERVE_ZERO_FRACTION | JSON_INVALID_UTF8_SUBSTITUTE);
}

function log_warn(string $msg): void
{
    error_log('[sms-panel] ' . $msg);
}

require_once __DIR__ . '/db.php';
require_once __DIR__ . '/auth.php';
require_once __DIR__ . '/flags.php';
require_once __DIR__ . '/smsbower.php';
require_once __DIR__ . '/smsactivate.php';
require_once __DIR__ . '/providers.php';
require_once __DIR__ . '/catalog.php';
require_once __DIR__ . '/orders.php';
require_once __DIR__ . '/rent.php';
require_once __DIR__ . '/mailer.php';
require_once __DIR__ . '/verify.php';
require_once __DIR__ . '/fx.php';
