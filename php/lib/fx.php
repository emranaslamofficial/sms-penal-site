<?php
// Automatic exchange rates for the display-currency switcher (open.er-api.com, free, no key).
// The admin chooses WHICH currencies are offered; this only refreshes their numbers.
declare(strict_types=1);

const FX_EVERY_MS = 6 * 3600000;

function fx_round(float $v): float
{
    return $v >= 10 ? round($v, 2) : round($v, 4);
}

/** Fetch fresh rates and rewrite "currency_rates". */
function refresh_rates(float $timeout = 15): array
{
    $s = get_settings();
    $base = strtoupper($s['currency'] ?? 'PKR');
    try {
        $r = http_request('GET', 'https://open.er-api.com/v6/latest/' . rawurlencode($base), [], null, $timeout);
    } catch (ProviderError $e) {
        throw new RuntimeException('network error: ' . $e->raw);
    }
    if ($r['status'] !== 200) throw new RuntimeException('exchange rates: HTTP ' . $r['status']);
    $data = json_in($r['body']);
    if (!is_array($data) || ($data['result'] ?? '') !== 'success' || empty($data['rates'])) throw new RuntimeException('exchange rates: bad response');

    $aliases = ['USDT' => 'USD', 'USDC' => 'USD']; // stablecoins follow the US dollar
    $updated = [];
    $skipped = [];
    $lines = [];
    foreach (preg_split('/[\n,]+/', (string) ($s['currency_rates'] ?? '')) as $line) {
        $line = trim($line);
        if ($line === '') continue;
        if (!preg_match('/^([A-Z]{2,6})\s*=\s*([\d.]+)$/', strtoupper($line), $m)) { $lines[] = $line; continue; }
        $per = (float) ($data['rates'][$aliases[$m[1]] ?? $m[1]] ?? 0);
        if (!($per > 0)) { $skipped[] = $m[1]; $lines[] = $line; continue; }
        $rate = fx_round(1 / $per);
        $updated[] = "{$m[1]}=$rate";
        $lines[] = "{$m[1]}=$rate";
    }
    set_setting('currency_rates', implode("\n", $lines));
    $at = now();
    set_setting('currency_rates_updated', (string) $at);
    return ['updated' => $updated, 'skipped' => $skipped, 'at' => $at, 'sourceTime' => $data['time_last_update_utc'] ?? null];
}

/** Refresh if automatic updates are on and the rates are older than 6 hours. */
function maybe_refresh_rates(): void
{
    $s = get_settings();
    if (($s['currency_auto'] ?? '1') === '0') return;
    if (now() - (int) ($s['currency_rates_updated'] ?: 0) < FX_EVERY_MS) return;
    if (!acquire_lock('fx', 120000)) return;
    try {
        refresh_rates();
        release_lock('fx');
    } catch (Throwable $e) {
        // Keep the old rates and don't try again for 30 minutes
        log_warn('fx: ' . $e->getMessage() . ($e instanceof ProviderError ? ' ' . $e->raw : ''));
        run('UPDATE locks SET until_at = ? WHERE name = ?', [now() + 1800000, 'fx']);
    }
}
