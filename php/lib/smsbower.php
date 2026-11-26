<?php
// SMSBower API client. Docs: https://smsbower.app/api/?page=client
// Every call is GET handler_api.php?api_key=...&action=... Errors come back as plain-text codes.
declare(strict_types=1);

const SB_KNOWN_ERRORS = ['BAD_KEY', 'BAD_ACTION', 'BAD_SERVICE', 'BAD_COUNTRY', 'BAD_STATUS', 'NO_ACTIVATION',
    'EARLY_CANCEL_DENIED', 'NO_NUMBERS', 'NO_BALANCE', 'WRONG_MAX_PRICE', 'BANNED', 'ERROR_SQL'];

function smsbower(): object
{
    static $c = null;
    return $c ??= cfg()['mock'] ? new SmsBowerMock() : new SmsBowerReal();
}

final class SmsBowerReal
{
    private function call(string $action, array $params = []): string
    {
        $q = ['api_key' => cfg()['apiKey'], 'action' => $action];
        foreach ($params as $k => $v) if ($v !== null && $v !== '') $q[$k] = (string) $v;
        $r = http_request('GET', cfg()['apiUrl'] . '?' . http_build_query($q), [], null, 20);
        $text = trim($r['body']);
        $head = trim(explode(':', $text)[0]);
        if (in_array($head, SB_KNOWN_ERRORS, true)) throw new ProviderError($head, $text);
        if ($r['status'] >= 400) throw new ProviderError('HTTP_' . $r['status'], substr($text, 0, 300));
        return $text;
    }

    private function json(string $text, string $action)
    {
        $d = json_in($text);
        if ($d === null && $text !== 'null') throw new ProviderError('BAD_RESPONSE', $action . ': ' . substr($text, 0, 200));
        return $d;
    }

    /** Email activations: JSON API at /api/mail/* -> { status: 1, ... } or { status: 0, error } */
    private function mailCall(string $path, array $params = []): array
    {
        $u = parse_url(cfg()['apiUrl']);
        $origin = $u['scheme'] . '://' . $u['host'] . (isset($u['port']) ? ':' . $u['port'] : '');
        $q = ['api_key' => cfg()['apiKey']];
        foreach ($params as $k => $v) if ($v !== null && $v !== '') $q[$k] = (string) $v;
        $r = http_request('GET', $origin . '/api/mail/' . $path . '?' . http_build_query($q), [], null, 20);
        $text = trim($r['body']);
        $d = json_in($text);
        if (!is_array($d)) throw new ProviderError('BAD_RESPONSE', "mail/$path: " . substr($text, 0, 200));
        if (isset($d['status']) && (string) $d['status'] === '0') {
            $msg = (string) ($d['error'] ?? 'error');
            $code = preg_match('/no mails/i', $msg) ? 'NO_NUMBERS'
                : (preg_match('/insufficient balance/i', $msg) ? 'NO_BALANCE'
                : (preg_match('/not been received|not received/i', $msg) ? 'WAIT'
                : (preg_match('/canceled|cancelled/i', $msg) ? 'CANCELLED'
                : (preg_match('/no activation|not found|pass mail id/i', $msg) ? 'NO_ACTIVATION'
                : (preg_match('/bad actual activation status/i', $msg) ? 'BAD_STATUS' : 'MAIL_ERROR')))));
            throw new ProviderError($code, $msg);
        }
        return $d;
    }

    public function getBalance(): float
    {
        $text = $this->call('getBalance');
        if (!preg_match('/^ACCESS_BALANCE:([\d.]+)/', $text, $m)) throw new ProviderError('BAD_RESPONSE', $text);
        return (float) $m[1];
    }

    /** -> [['code', 'name']] */
    public function getServices(): array
    {
        $d = $this->json($this->call('getServicesList'), 'getServicesList');
        $list = is_array($d) && array_is_list($d) ? $d : ($d['services'] ?? []);
        $out = [];
        foreach ($list as $s) $out[] = ['code' => trim((string) $s['code']), 'name' => trim((string) ($s['name'] ?? $s['code']))];
        return $out;
    }

    /** -> [['id', 'name']] */
    public function getCountries(): array
    {
        $d = $this->json($this->call('getCountries'), 'getCountries');
        $out = [];
        foreach ((array) $d as $c) {
            if (!is_array($c) || !isset($c['id'])) continue;
            $out[] = ['id' => (string) $c['id'], 'name' => trim((string) ($c['eng'] ?? $c['name'] ?? $c['rus'] ?? $c['id']))];
        }
        return $out;
    }

    /**
     * Prices for one service in every country -> [['country', 'cost', 'count']] (cost in USD).
     * getPricesV2 lists every price level; the cheapest level with 3+ numbers is the "from" price.
     */
    public function getPrices(string $service): array
    {
        try {
            $d = $this->json($this->call('getPricesV2', ['service' => $service]), 'getPricesV2');
            $out = [];
            foreach ((array) $d as $country => $services) {
                $levels = [];
                foreach ((array) ($services[$service] ?? []) as $price => $count) {
                    if ((float) $price > 0 && (int) $count > 0) $levels[] = ['cost' => (float) $price, 'count' => (int) $count];
                }
                if (!$levels) continue;
                usort($levels, fn($a, $b) => $a['cost'] <=> $b['cost']);
                $pick = $levels[0];
                foreach ($levels as $l) if ($l['count'] >= 3) { $pick = $l; break; }
                $out[] = ['country' => (string) $country, 'cost' => $pick['cost'], 'count' => array_sum(array_column($levels, 'count'))];
            }
            if ($out) return $out;
        } catch (ProviderError $e) {
            if ($e->errCode === 'BAD_SERVICE') throw $e;
        }
        $d = $this->json($this->call('getPrices', ['service' => $service]), 'getPrices');
        $out = [];
        foreach ((array) $d as $country => $services) {
            $p = $services[$service] ?? null;
            if (!$p) continue;
            $cost = (float) ($p['cost'] ?? $p['price'] ?? 0);
            if ($cost > 0) $out[] = ['country' => (string) $country, 'cost' => $cost, 'count' => (int) ($p['count'] ?? 0)];
        }
        return $out;
    }

    /** Every partner's price for one service+country -> [['providerId', 'cost', 'count']] */
    public function getProviderPrices(string $service, string $country): array
    {
        $d = $this->json($this->call('getPricesV3', ['service' => $service, 'country' => $country]), 'getPricesV3');
        $out = [];
        foreach ((array) ($d[$country][$service] ?? []) as $id => $p) {
            $cost = (float) ($p['price'] ?? 0);
            if ($cost > 0) $out[] = ['providerId' => (string) ($p['provider_id'] ?? $id), 'cost' => $cost, 'count' => (int) ($p['count'] ?? 0)];
        }
        return $out;
    }

    /** Gold-ranked partners in the top countries -> [countrySlug => [['providerId','cost','count']]] (ordered) */
    public function getGoldPartners(string $service): array
    {
        $d = $this->json($this->call('getTopCountriesByService', ['service' => $service]), 'getTopCountriesByService');
        $out = [];
        foreach ((array) $d as $slug => $partners) {
            $list = [];
            foreach ((array) $partners as $id => $p) {
                $cost = (float) ($p['price'] ?? 0);
                if ($cost > 0) $list[] = ['providerId' => (string) $id, 'cost' => $cost, 'count' => (int) ($p['count'] ?? 0)];
            }
            $out[] = ['slug' => (string) $slug, 'partners' => $list];
        }
        return $out;
    }

    public function getMailServices(): array
    {
        $d = $this->json($this->call('getMailServicesList'), 'getMailServicesList');
        $out = [];
        foreach ((array) ($d['services'] ?? []) as $x) $out[] = ['code' => trim((string) $x['code']), 'name' => trim((string) ($x['name'] ?? $x['code']))];
        return $out;
    }

    /** -> [service => [domain => ['cost','count']]] */
    public function getMailPrices(): array
    {
        $d = $this->mailCall('getPriceRests');
        $out = [];
        foreach ((array) ($d['data'] ?? []) as $svc => $domains) {
            foreach ((array) $domains as $domain => $p) {
                $cost = (float) ($p['price'] ?? 0);
                if ($cost > 0) $out[(string) $svc][(string) $domain] = ['cost' => $cost, 'count' => (int) ($p['count'] ?? 0)];
            }
        }
        return $out;
    }

    public function buyMail(string $service, string $domain, float $maxPrice): array
    {
        $d = $this->mailCall('getActivation', ['service' => $service, 'domain' => $domain, 'maxPrice' => $maxPrice]);
        if (empty($d['mailId']) || empty($d['mail'])) throw new ProviderError('BAD_RESPONSE', substr(json_out($d), 0, 200));
        return ['activationId' => (string) $d['mailId'], 'phoneNumber' => (string) $d['mail'], 'activationCost' => $maxPrice ?: null];
    }

    public function getMailCode(string $id): array
    {
        try {
            $d = $this->mailCall('getCode', ['mailId' => $id]);
            return !empty($d['code']) ? ['state' => 'OK', 'code' => (string) $d['code']] : ['state' => 'WAIT'];
        } catch (ProviderError $e) {
            if ($e->errCode === 'WAIT') return ['state' => 'WAIT'];
            if ($e->errCode === 'CANCELLED') return ['state' => 'CANCEL'];
            throw $e;
        }
    }

    /** status: 2 cancel, 5 wait for another code, 3 complete */
    public function setMailStatus(string $id, int $status): void
    {
        $this->mailCall('setStatus', ['id' => $id, 'status' => $status]);
    }

    public function getNumber(string $service, string $country, float $maxPrice, ?string $providerId): array
    {
        $text = $this->call('getNumberV2', ['service' => $service, 'country' => $country, 'maxPrice' => $maxPrice, 'providerIds' => $providerId]);
        $d = $this->json($text, 'getNumberV2');
        if (empty($d['activationId']) || empty($d['phoneNumber'])) throw new ProviderError('BAD_RESPONSE', substr($text, 0, 200));
        return ['activationId' => (string) $d['activationId'], 'phoneNumber' => (string) $d['phoneNumber'], 'activationCost' => ((float) ($d['activationCost'] ?? 0)) ?: null];
    }

    /** -> ['state' => WAIT|RETRY|OK|CANCEL, 'code' => ?] */
    public function getStatus(string $id): array
    {
        $text = $this->call('getStatus', ['id' => $id]);
        if (str_starts_with($text, 'STATUS_OK:')) return ['state' => 'OK', 'code' => substr($text, 10)];
        if (str_starts_with($text, 'STATUS_WAIT_RETRY')) return ['state' => 'RETRY', 'code' => implode(':', array_slice(explode(':', $text), 1))];
        if (str_starts_with($text, 'STATUS_CANCEL')) return ['state' => 'CANCEL'];
        return ['state' => 'WAIT'];
    }

    /** status: 1 ready, 3 another code, 6 complete, 8 cancel */
    public function setStatus(string $id, int $status): string
    {
        return $this->call('setStatus', ['id' => $id, 'status' => $status]);
    }
}

// ---------------------------------------------------------------- mock (free testing)
// A code "arrives" ~15 s after buying. State is kept in the cache table so it survives between requests.
const MOCK_SERVICES = [
    ['code' => 'wa', 'name' => 'WhatsApp'], ['code' => 'tg', 'name' => 'Telegram'], ['code' => 'go', 'name' => 'Google / Gmail'],
    ['code' => 'fb', 'name' => 'Facebook'], ['code' => 'ig', 'name' => 'Instagram'], ['code' => 'tw', 'name' => 'Twitter / X'],
    ['code' => 'ds', 'name' => 'Discord'], ['code' => 'tk', 'name' => 'TikTok'],
];
const MOCK_COUNTRIES = [
    ['id' => '187', 'name' => 'USA'], ['id' => '16', 'name' => 'United Kingdom'], ['id' => '22', 'name' => 'India'],
    ['id' => '6', 'name' => 'Indonesia'], ['id' => '66', 'name' => 'Pakistan'], ['id' => '43', 'name' => 'Germany'],
];

function mock_get(string $id): ?array
{
    $h = cache_get('mock:act:' . $id);
    return $h ? $h['v'] : null;
}
function mock_set(string $id, array $a): void
{
    cache_put('mock:act:' . $id, $a);
}
function mock_new_id(): string
{
    return (string) random_int(100000000, 999999999);
}

final class SmsBowerMock
{
    public function getBalance(): float { return 25.5; }
    public function getServices(): array { return MOCK_SERVICES; }
    public function getCountries(): array { return MOCK_COUNTRIES; }

    public function getPrices(string $service): array
    {
        if (!in_array($service, array_column(MOCK_SERVICES, 'code'), true)) throw new ProviderError('BAD_SERVICE');
        $out = [];
        foreach (MOCK_COUNTRIES as $i => $c) $out[] = ['country' => $c['id'], 'cost' => 0.05 + $i * 0.07, 'count' => $i === 4 ? 0 : 50 + $i * 30];
        return $out;
    }

    public function getProviderPrices(string $service, string $country): array
    {
        $base = null;
        foreach ($this->getPrices($service) as $p) if ($p['country'] === $country) $base = $p;
        if (!$base || !$base['count']) return [];
        $out = [];
        foreach ([0, 1, 2, 3] as $i) $out[] = ['providerId' => (string) (3000 + $i * 17 + (int) $country), 'cost' => round($base['cost'] * (1 + $i * 0.6), 3), 'count' => 40 + $i * 120];
        return $out;
    }

    public function getGoldPartners(string $service): array
    {
        return [
            ['slug' => 'usa', 'partners' => array_slice($this->getProviderPrices($service, '187'), 1, 2)],
            ['slug' => 'united-kingdom', 'partners' => array_slice($this->getProviderPrices($service, '16'), 2, 1)],
        ];
    }

    public function getMailServices(): array { return MOCK_SERVICES; }

    public function getMailPrices(): array
    {
        $out = [];
        foreach (MOCK_SERVICES as $i => $s) {
            $out[$s['code']] = [
                'gmail.com' => ['cost' => 0.009 + $i * 0.001, 'count' => 119000],
                'outlook.com' => ['cost' => 0.003 + $i * 0.001, 'count' => 35000],
                'icloud.com' => ['cost' => 0.004 + $i * 0.001, 'count' => $i === 2 ? 0 : 113000],
            ];
        }
        return $out;
    }

    public function buyMail(string $service, string $domain, float $maxPrice): array
    {
        $id = mock_new_id();
        mock_set($id, ['created' => now(), 'codes' => [], 'status' => 'WAIT', 'retryAt' => null]);
        return ['activationId' => $id, 'phoneNumber' => 'user' . random_int(100000, 999999) . '@' . $domain, 'activationCost' => $maxPrice];
    }

    public function getMailCode(string $id): array
    {
        $st = $this->getStatus($id);
        return $st['state'] === 'OK' ? ['state' => 'OK', 'code' => $st['code']] : ['state' => $st['state'] === 'CANCEL' ? 'CANCEL' : 'WAIT'];
    }

    public function setMailStatus(string $id, int $status): void
    {
        $map = [2 => 8, 5 => 3, 3 => 6];
        $this->setStatus($id, $map[$status] ?? $status);
    }

    public function getNumber(string $service, string $country, float $maxPrice, ?string $providerId): array
    {
        if ($country === '66') throw new ProviderError('NO_NUMBERS');
        $id = mock_new_id();
        mock_set($id, ['created' => now(), 'codes' => [], 'status' => 'WAIT', 'retryAt' => null]);
        return ['activationId' => $id, 'phoneNumber' => '1' . random_int(2000000000, 9999999999), 'activationCost' => $maxPrice ?: 0.1];
    }

    public function getStatus(string $id): array
    {
        $a = mock_get($id);
        if (!$a) throw new ProviderError('NO_ACTIVATION');
        if ($a['status'] === 'CANCEL') return ['state' => 'CANCEL'];
        if (now() - ($a['retryAt'] ?: $a['created']) > 15000 && $a['status'] !== 'OK') {
            $a['codes'][] = (string) random_int(100000, 999999);
            $a['status'] = 'OK';
            mock_set($id, $a);
        }
        if ($a['status'] === 'OK') return ['state' => 'OK', 'code' => end($a['codes'])];
        if ($a['retryAt']) return ['state' => 'RETRY', 'code' => $a['codes'] ? end($a['codes']) : ''];
        return ['state' => 'WAIT'];
    }

    public function setStatus(string $id, int $status): string
    {
        $a = mock_get($id);
        if (!$a) throw new ProviderError('NO_ACTIVATION');
        if ($status === 8) {
            if (now() - $a['created'] < cfg()['cancelAfterSeconds'] * 1000) throw new ProviderError('EARLY_CANCEL_DENIED');
            $a['status'] = 'CANCEL';
            mock_set($id, $a);
            return 'ACCESS_CANCEL';
        }
        if ($status === 3) { $a['status'] = 'WAIT'; $a['retryAt'] = now(); mock_set($id, $a); return 'ACCESS_RETRY_GET'; }
        if ($status === 6) { $a['status'] = 'DONE'; mock_set($id, $a); return 'ACCESS_ACTIVATION'; }
        if ($status === 1) return 'ACCESS_READY';
        throw new ProviderError('BAD_STATUS');
    }
}
