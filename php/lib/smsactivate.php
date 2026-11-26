<?php
// SMS Activate (smsactivate.uk) API client. JSON REST, key in the X-API-KEY header; offers are public.
// Upstream providers (provider_a, provider_d, ...) have no "provider" parameter when buying, so one
// offer is bought by pinning min_price = max_price.
// Public lookups are rate limited (about 240 per window). A 429 pauses all lookups for as long as
// SMS Activate asks (retry-after); the pause is shared by every PHP process through the cache table.
declare(strict_types=1);

function sa_configured(): bool
{
    return cfg()['saApiKey'] !== '' || cfg()['saMock'];
}

function smsactivate(): object
{
    static $c = null;
    return $c ??= cfg()['saMock'] ? new SmsActivateMock() : new SmsActivateReal();
}

/** Is SMS Activate asking us to wait (after a 429)? */
function sa_paused(): bool
{
    $h = cache_get('sa:pause');
    return $h && (int) $h['v'] > now();
}

final class SmsActivateReal
{
    private static float $last = 0;

    private function call(string $method, string $path, ?array $body = null, bool $auth = true, float $timeout = 20)
    {
        $headers = ['Accept' => 'application/json'];
        if ($auth) {
            if (cfg()['saApiKey'] === '') throw new ProviderError('NOT_CONFIGURED', 'SMS Activate API key is not set');
            $headers['X-API-KEY'] = cfg()['saApiKey'];
        } else {
            if (sa_paused()) throw new ProviderError('RATE_LIMIT', 'paused', 429);
            // keep public lookups spaced out (about 3 per second at most from one process)
            $wait = 0.3 - (microtime(true) - self::$last);
            if ($wait > 0) usleep((int) ($wait * 1e6));
            self::$last = microtime(true);
        }
        if ($body !== null) $headers['Content-Type'] = 'application/json';
        $r = http_request($method, cfg()['saApiUrl'] . $path, $headers, $body === null ? null : json_out($body), $timeout);
        $data = json_in($r['body']);
        if ($r['status'] < 200 || $r['status'] >= 300) {
            $msg = substr((string) (is_array($data) ? ($data['detail'] ?? $data['message'] ?? $data['error'] ?? $r['body']) : $r['body']), 0, 300);
            if (!is_string($msg)) $msg = json_out($msg);
            $s = $r['status'];
            $code = $s === 429 ? 'RATE_LIMIT'
                : ($s === 401 || $s === 403 ? 'BAD_KEY'
                : ($s === 404 ? 'NOT_FOUND'
                : ($s === 409 ? 'CONFLICT'
                : ($s === 503 ? 'UNCERTAIN'
                : (preg_match('/minute|too early|not eligible/i', $msg) ? 'EARLY_CANCEL_DENIED'
                : (preg_match('/balance/i', $msg) ? 'NO_BALANCE'
                : (preg_match('/unavailable|no numbers|not available|price/i', $msg) ? 'NO_NUMBERS' : 'HTTP_' . $s)))))));
            $e = new ProviderError($code, $msg, $s);
            $e->retryAfter = isset($r['headers']['retry-after']) ? (int) $r['headers']['retry-after'] : null;
            if ($code === 'RATE_LIMIT') {
                $sec = min(60, max(2, $e->retryAfter ?: 10));
                cache_put('sa:pause', now() + $sec * 1000);
            }
            throw $e;
        }
        return $data;
    }

    public function getBalance(): float
    {
        $d = $this->call('GET', '/balance');
        return (float) ($d['balance'] ?? 0);
    }

    /** -> [['upstream' => 'provider_d', 'cost', 'count']] for operator "any" */
    public function getOffers(string $service, string $country): array
    {
        $d = $this->call('GET', '/offers/' . rawurlencode($service) . '/' . (int) $country, null, false, 12);
        $groups = is_array($d) ? $d : [];
        $group = null;
        foreach ($groups as $g) if (($g['name'] ?? '') === 'any') { $group = $g; break; }
        if (!$group && $groups) $group = $groups[0];
        $out = [];
        foreach ((array) ($group['offers'] ?? []) as $o) {
            $cost = (float) ($o['price'] ?? 0);
            $count = (int) ($o['count'] ?? 0);
            if ($cost > 0 && $count > 0) $out[] = ['upstream' => (string) ($o['provider'] ?? 'provider'), 'cost' => $cost, 'count' => $count];
        }
        return $out;
    }

    /** Delivery % per price tier -> ['0.3600' => 92, ...] */
    public function getDelivery(string $service, string $country): array
    {
        $d = $this->call('GET', '/offers/' . rawurlencode($service) . '/' . (int) $country . '/delivery', null, false, 4);
        $out = [];
        foreach ((array) ($d['tiers'] ?? []) as $price => $t) $out[number_format((float) $price, 4, '.', '')] = (float) ($t['delivery_pct'] ?? 0);
        return $out;
    }

    /** Country ids that currently have numbers for a service */
    public function getCountries(string $service): array
    {
        $d = $this->call('GET', '/countries/' . rawurlencode($service), null, false, 10);
        return array_map('strval', (array) ($d['countries'] ?? []));
    }

    public function getServiceCodes(): array
    {
        $d = $this->call('GET', '/services', null, false, 10);
        return array_map('strval', (array) ($d['services'] ?? []));
    }

    /** Buy the offer at exactly this price. */
    public function getNumber(string $service, string $country, float $price): array
    {
        $d = $this->call('POST', '/get_numbers', ['service' => $service, 'country' => (int) $country, 'min_price' => $price, 'max_price' => $price]);
        if (empty($d['id']) || empty($d['phone'])) throw new ProviderError('BAD_RESPONSE', substr(json_out($d), 0, 200));
        return ['activationId' => (string) $d['id'], 'phoneNumber' => ltrim((string) $d['phone'], '+'), 'activationCost' => ((float) ($d['price'] ?? 0)) ?: $price];
    }

    public function getStatus(string $id): array
    {
        $d = $this->call('GET', '/status/' . rawurlencode($id));
        $st = strtolower((string) ($d['status'] ?? ''));
        $code = !empty($d['sms_code']) ? (string) $d['sms_code'] : '';
        if ($code !== '' && in_array($st, ['received', 'completed', 'active'], true)) return ['state' => 'OK', 'code' => $code, 'text' => (string) ($d['raw_sms'] ?? '')];
        if (in_array($st, ['cancelled', 'canceled', 'expired', 'refunded'], true)) return ['state' => 'CANCEL'];
        return ['state' => 'WAIT'];
    }

    public function cancel(string $id): void { $this->call('POST', '/cancel/' . rawurlencode($id)); }
    public function resend(string $id): void { $this->call('POST', '/resend/' . rawurlencode($id)); }
}

// ---------------------------------------------------------------- mock
const SA_UPSTREAMS = [['provider_a', 0.95], ['provider_d', 0.7], ['provider_v', 0.45]];

function sa_seed(string $s): int
{
    $x = 7;
    foreach (str_split($s) as $ch) $x = ($x * 31 + ord($ch)) % 9973;
    return $x;
}

final class SmsActivateMock
{
    public function getBalance(): float { return 12.75; }

    public function getOffers(string $service, string $country): array
    {
        if ($country === '66') return [];
        $s = sa_seed($service . $country);
        $base = 0.05 + ($s % 40) / 100;
        $out = [];
        foreach (SA_UPSTREAMS as $i => [$up, $f]) {
            if (($s + $i) % 5 === 0) continue;
            for ($t = 0; $t < 3; $t++) {
                $out[] = ['upstream' => $up, 'cost' => round($base * $f * (1 + $t * 0.25), 4), 'count' => 30 + (($s * ($i + 3) * ($t + 1)) % 900)];
            }
        }
        return $out;
    }

    public function getDelivery(string $service, string $country): array
    {
        $out = [];
        foreach ($this->getOffers($service, $country) as $i => $o) {
            if ($i % 2 === 0) $out[number_format($o['cost'], 4, '.', '')] = 70 + ((sa_seed($service) + $i * 7) % 30);
        }
        return $out;
    }

    public function getCountries(string $service): array { return ['187', '16', '22', '6', '43', '4', '36']; }
    public function getServiceCodes(): array { return ['wa', 'tg', 'go', 'fb', 'ig', 'tw']; }

    public function getNumber(string $service, string $country, float $price): array
    {
        $id = mock_new_id();
        mock_set('sa' . $id, ['created' => now(), 'code' => null, 'retryAt' => null, 'status' => 'active']);
        return ['activationId' => $id, 'phoneNumber' => '44' . random_int(7000000000, 7999999999), 'activationCost' => $price];
    }

    public function getStatus(string $id): array
    {
        $o = mock_get('sa' . $id);
        if (!$o) throw new ProviderError('NOT_FOUND', 'order not found', 404);
        if ($o['status'] === 'cancelled') return ['state' => 'CANCEL'];
        if (now() - ($o['retryAt'] ?: $o['created']) > 15000 && !$o['code']) {
            $o['code'] = (string) random_int(100000, 999999);
            mock_set('sa' . $id, $o);
        }
        return $o['code'] ? ['state' => 'OK', 'code' => $o['code'], 'text' => 'Your verification code is ' . $o['code']] : ['state' => 'WAIT'];
    }

    public function cancel(string $id): void
    {
        $o = mock_get('sa' . $id);
        if (!$o) throw new ProviderError('NOT_FOUND', 'order not found', 404);
        if (now() - $o['created'] < cfg()['cancelAfterSeconds'] * 1000) throw new ProviderError('EARLY_CANCEL_DENIED', 'too early', 400);
        $o['status'] = 'cancelled';
        mock_set('sa' . $id, $o);
    }

    public function resend(string $id): void
    {
        $o = mock_get('sa' . $id);
        if (!$o) throw new ProviderError('NOT_FOUND', 'order not found', 404);
        $o['code'] = null;
        $o['retryAt'] = now();
        mock_set('sa' . $id, $o);
    }
}
