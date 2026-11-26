<?php
// Service / country / price catalog across every active provider, with the site margin applied.
// Provider lists are cached in the database (cache table) so every PHP request can reuse them.
declare(strict_types=1);

/** Cached value or a fresh one from $loader. If loading fails, the last saved value is used. */
function cached(string $key, int $ttlMs, callable $loader)
{
    $mem = &$GLOBALS['CACHE_MEM'];
    if (isset($mem[$key]) && now() - $mem[$key]['at'] < $ttlMs) return $mem[$key]['v'];
    $hit = cache_get($key);
    if ($hit && now() - $hit['at'] < $ttlMs) {
        $mem[$key] = $hit;
        return $hit['v'];
    }
    try {
        $v = $loader();
    } catch (Throwable $e) {
        if ($hit) return $hit['v'];
        throw $e;
    }
    cache_put($key, $v);
    $mem[$key] = ['v' => $v, 'at' => now()];
    return $v;
}

function clear_catalog_cache(): void
{
    $GLOBALS['CACHE_MEM'] = [];
    run("DELETE FROM cache WHERE k NOT LIKE 'mock:%' AND k <> 'sa:pause'");
}

// ---------------------------------------------------------------- base lists (SMSBower is the master list)
function get_services(): array
{
    return cached('services', 3600000, function () {
        $list = smsbower()->getServices();
        usort($list, fn($a, $b) => strcasecmp($a['name'], $b['name']));
        return $list;
    });
}

function get_countries(): array
{
    return cached('countries', 3600000, function () {
        return array_map(fn($c) => $c + ['iso' => country_iso($c['id'], $c['name']), 'slug' => country_slug($c['name'])], smsbower()->getCountries());
    });
}

function sb_prices(string $service, int $ttl = 60000): array
{
    return cached("sb:prices:$service", $ttl, fn() => smsbower()->getPrices($service));
}
function sb_partners(string $service, string $country, int $ttl = 30000): array
{
    return cached("sb:partners:$service:$country", $ttl, fn() => smsbower()->getProviderPrices($service, $country));
}

/** Gold-ranked SMSBower partners -> ordered [countryId(string) => partners] */
function get_gold(string $service): array
{
    $list = cached("gold:$service", 300000, function () use ($service) {
        try { $raw = smsbower()->getGoldPartners($service); } catch (Throwable $e) { $raw = []; }
        $bySlug = [];
        foreach (get_countries() as $c) $bySlug[$c['slug']] = $c['id'];
        $out = [];
        foreach ($raw as $g) {
            $id = $bySlug[$g['slug']] ?? null;
            if ($id !== null && $g['partners']) $out[] = ['id' => (string) $id, 'partners' => $g['partners']];
        }
        return $out;
    });
    $map = [];
    foreach ($list as $g) $map[(string) $g['id']] = $g['partners'];
    return $map;
}

/** Gold country ids in rank order (always strings). */
function gold_order(array $gold): array
{
    return array_map('strval', array_keys($gold));
}

/** Provider USD cost -> selling price in minor units of the site currency. */
function sell_price(float $costUsd, ?array $s = null): int
{
    $s ??= get_settings();
    $rate = (float) ($s['usd_rate'] ?? 1) ?: 1;
    $margin = (float) ($s['margin_percent'] ?? 0);
    return max(1, (int) ceil($costUsd * (1 + $margin / 100) * $rate * 100));
}

function find_country(string $id): array
{
    foreach (get_countries() as $c) if ($c['id'] === $id) return $c;
    return ['id' => $id, 'name' => "Country $id", 'iso' => null];
}
function find_service(string $code): array
{
    foreach (get_services() as $s) if ($s['code'] === $code) return $s;
    return ['code' => $code, 'name' => $code];
}

function active_server(string $serverId, ?array $s = null): array
{
    foreach (active_providers($s) as $p) if ($p['id'] === $serverId) return $p;
    throw new HttpError(400, 'This provider is not available');
}

// ---------------------------------------------------------------- per-server catalog
function sa_service_codes(): array
{
    return cached('sa:services', 1800000, fn() => smsactivate()->getServiceCodes());
}

function get_services_for(string $serverId): array
{
    $p = active_server($serverId);
    $all = get_services();
    if ($p['source'] === 'smsbower') return $all;
    try { $codes = array_flip(sa_service_codes()); } catch (Throwable $e) { return $all; }
    return array_values(array_filter($all, fn($s) => isset($codes[$s['code']])));
}

const SA_TTL = 180000;

function sa_countries(string $service): array
{
    return cached("sa:countries:$service", 1800000, fn() => smsactivate()->getCountries($service));
}

/** Every cached SMS Activate offer list for a service, even stale ones -> [country => ['offers', 'fresh']] */
function sa_known_all(string $service): array
{
    $out = [];
    $prefix = "sa:offers:$service:";
    foreach (rows('SELECT k, v, at FROM cache WHERE k LIKE ?', [$prefix . '%']) as $r) {
        $out[substr($r['k'], strlen($prefix))] = ['offers' => json_decode((string) $r['v'], true) ?: [], 'fresh' => now() - (int) $r['at'] < SA_TTL];
    }
    return $out;
}

/** Fetch one SMS Activate offer list now and cache it. */
function sa_fetch_offers(string $service, string $country): array
{
    $offers = smsactivate()->getOffers($service, $country);
    cache_put("sa:offers:$service:$country", $offers);
    return $offers;
}

/** SMS Activate country ids for a service, most relevant first (Gold, then biggest SMSBower stock). */
function sa_country_order(string $service): array
{
    try { $ids = sa_countries($service); } catch (Throwable $e) { $ids = []; }
    try { $sb = sb_prices($service); } catch (Throwable $e) { $sb = []; }
    try { $goldIds = gold_order(get_gold($service)); } catch (Throwable $e) { $goldIds = []; }
    $weight = [];
    foreach ($sb as $p) $weight[(string) $p['country']] = $p['count'];
    $rank = array_flip($goldIds);
    $ids = array_map('strval', $ids);
    usort($ids, function ($a, $b) use ($rank, $weight) {
        $ga = $rank[$a] ?? -1; $gb = $rank[$b] ?? -1;
        if (($ga === -1) !== ($gb === -1)) return $ga === -1 ? 1 : -1;
        if ($ga !== $gb) return $ga <=> $gb;
        return ($weight[$b] ?? 0) <=> ($weight[$a] ?? 0);
    });
    return $ids;
}

/**
 * Fill in missing/stale SMS Activate prices for a service, most relevant countries first,
 * until the time budget runs out. Used by the buy page (a few seconds) and the cron job.
 */
function sa_fill(string $service, float $seconds, ?array $order = null, int $max = 1000): int
{
    $end = microtime(true) + $seconds;
    $order ??= sa_country_order($service);
    $known = sa_known_all($service);
    $n = 0;
    foreach (array_slice($order, 0, $max) as $c) {
        if (microtime(true) >= $end || sa_paused()) break;
        if (isset($known[$c]) && $known[$c]['fresh']) continue;
        try { sa_fetch_offers($service, $c); $n++; }
        catch (ProviderError $e) { if ($e->errCode === 'RATE_LIMIT') break; }
    }
    return $n;
}

/** Countries for a service on one server. rank = 'gold' -> SMSBower Gold partners only. */
function get_offers(string $service, string $rank = 'all', string $serverId = 'sb'): array
{
    $s = get_settings();
    $p = active_server($serverId, $s);
    $gold = [];
    if ($p['source'] === 'smsbower') { try { $gold = get_gold($service); } catch (Throwable $e) {} }
    $goldOrder = gold_order($gold);
    $rows = [];
    $partial = false;

    if ($p['source'] === 'smsbower') {
        if ($rank === 'gold') {
            foreach ($goldOrder as $id) {
                $partners = $gold[$id];
                $rows[] = ['country' => $id, 'cost' => min(array_column($partners, 'cost')), 'count' => array_sum(array_column($partners, 'count'))];
            }
        } else {
            try { $list = sb_prices($service); } catch (Throwable $e) { $list = []; }
            foreach ($list as $x) $rows[] = ['country' => (string) $x['country'], 'cost' => $x['cost'], 'count' => $x['count']];
        }
    } else {
        // SMS Activate has no "all countries" price call: prices are filled in a few at a time.
        // The page asks again every few seconds while some countries are still loading.
        $order = sa_country_order($service);
        sa_fill($service, 3.0, $order);
        $known = sa_known_all($service);
        foreach ($order as $country) {
            if (!isset($known[$country])) { $rows[] = ['country' => $country, 'cost' => null, 'count' => 0, 'pending' => true]; $partial = true; continue; }
            $mine = array_values(array_filter($known[$country]['offers'], fn($o) => $o['upstream'] === $p['upstream'] && $o['count'] > 0));
            if (!$mine) continue;
            // Tiers with only 1-2 numbers left don't set the "from" price
            $withStock = array_filter($mine, fn($o) => $o['count'] >= 3);
            $rows[] = ['country' => $country, 'cost' => min(array_column($withStock ?: $mine, 'cost')), 'count' => array_sum(array_column($mine, 'count'))];
        }
    }

    $goldRank = array_flip($goldOrder);
    $offers = [];
    foreach ($rows as $r) {
        $c = find_country((string) $r['country']);
        $offers[] = [
            'country' => (string) $r['country'],
            'countryName' => $c['name'],
            'iso' => $c['iso'] ?? null,
            'price' => $r['cost'] === null ? null : sell_price((float) $r['cost'], $s),
            'count' => (int) $r['count'],
            'pending' => !empty($r['pending']),
            'gold' => isset($gold[(string) $r['country']]),
            'rank' => $goldRank[(string) $r['country']] ?? -1,
        ];
    }
    usort($offers, function ($a, $b) {
        return ((int) $a['pending'] - (int) $b['pending'])
            ?: ((int) ($b['count'] > 0) - (int) ($a['count'] > 0))
            ?: ((int) ($a['rank'] === -1) - (int) ($b['rank'] === -1))
            ?: ($a['rank'] <=> $b['rank'])
            ?: (($a['price'] ?? 0) <=> ($b['price'] ?? 0));
    });

    return ['service' => find_service($service), 'server' => ['id' => $p['id'], 'name' => $p['name']], 'rank' => $rank, 'partial' => $partial, 'offers' => $offers];
}

/**
 * Every offer for one service + country on one server, cheapest first.
 * offerId: "sb:<partnerId>" for SMSBower partners, "<serverId>:<price>" for SMS Activate tiers.
 */
function get_provider_offers(string $service, string $country, string $serverId = 'sb', bool $fresh = false): array
{
    $s = get_settings();
    $p = active_server($serverId, $s);
    $out = [];

    if ($p['source'] === 'smsbower') {
        try { $list = sb_partners($service, $country, $fresh ? 10000 : 30000); } catch (Throwable $e) { $list = []; }
        $gold = [];
        try { $gold = get_gold($service); } catch (Throwable $e) {}
        $goldIds = array_flip(array_column($gold[$country] ?? [], 'providerId'));
        foreach ($list as $x) {
            if ($x['count'] <= 0) continue;
            $out[] = ['offerId' => 'sb:' . $x['providerId'], 'providerId' => 'sb', 'partnerId' => $x['providerId'], 'cost' => $x['cost'], 'count' => $x['count'], 'gold' => isset($goldIds[$x['providerId']]), 'delivery' => null];
        }
    } else {
        $known = cache_get("sa:offers:$service:$country");
        if ($known && now() - $known['at'] < ($fresh ? 10000 : SA_TTL)) $list = $known['v'];
        else {
            try { $list = sa_fetch_offers($service, $country); }
            catch (Throwable $e) { $list = $known ? $known['v'] : []; }
        }
        // Delivery rates are nice-to-have: fetched once in a while, never when buying
        $delivery = [];
        if (!$fresh) {
            try { $delivery = cached("sa:delivery:$service:$country", 300000, function () use ($service, $country) {
                try { return smsactivate()->getDelivery($service, $country); } catch (Throwable $e) { return []; }
            }); } catch (Throwable $e) {}
        }
        $mine = array_values(array_filter((array) $list, fn($o) => $o['upstream'] === $p['upstream'] && $o['count'] > 0));
        usort($mine, fn($a, $b) => $a['cost'] <=> $b['cost']);
        foreach (array_slice($mine, 0, 12) as $o) {
            $key = number_format((float) $o['cost'], 4, '.', '');
            $out[] = ['offerId' => $p['id'] . ':' . $key, 'providerId' => $p['id'], 'partnerId' => null, 'cost' => (float) $o['cost'], 'count' => (int) $o['count'], 'gold' => false, 'delivery' => $delivery[$key] ?? null];
        }
    }

    foreach ($out as &$o) { $o['provider'] = $p['name']; $o['price'] = sell_price((float) $o['cost'], $s); }
    unset($o);
    usort($out, fn($a, $b) => ($a['price'] <=> $b['price']) ?: ($b['count'] <=> $a['count']));
    return $out;
}

/** Fresh quote right before buying. With an offerId that exact offer, otherwise the cheapest one with 3+ numbers. */
function get_quote(string $service, string $country, string $serverId, ?string $offerId): ?array
{
    $offers = get_provider_offers($service, $country, $serverId, true);
    $offer = null;
    if ($offerId) { foreach ($offers as $o) if ($o['offerId'] === $offerId) { $offer = $o; break; } }
    else {
        foreach ($offers as $o) if ($o['count'] >= 3) { $offer = $o; break; }
        $offer ??= $offers[0] ?? null;
    }
    if (!$offer) return null;
    $c = find_country($country);
    return [
        'offer' => $offer,
        'providerId' => $offer['providerId'],
        'costUsd' => $offer['cost'],
        'price' => $offer['price'],
        'serviceName' => find_service($service)['name'],
        'countryName' => $c['name'],
        'countryIso' => $c['iso'] ?? null,
    ];
}

/** Keep prices for popular services warm (cron). */
function warm_sms_activate(float $seconds): void
{
    $sa = false;
    foreach (active_providers() as $p) if ($p['source'] === 'smsactivate') $sa = true;
    if (!$sa) return;
    $end = microtime(true) + $seconds;
    foreach (['wa', 'tg', 'go', 'fb', 'ig'] as $svc) {
        $left = $end - microtime(true);
        if ($left <= 0) break;
        sa_fill($svc, $left, null, 15);
    }
}

// ---------------------------------------------------------------- email activations (SMSBower)
function domain_label(string $d): string
{
    $names = ['gmail.com' => 'Gmail', 'outlook.com' => 'Outlook', 'icloud.com' => 'iCloud', 'hotmail.com' => 'Hotmail', 'yahoo.com' => 'Yahoo'];
    return $names[$d] ?? ucfirst(preg_replace('/\.[a-z]+$/i', '', $d));
}

function mail_services(): array { return cached('mail:services', 3600000, fn() => smsbower()->getMailServices()); }
function mail_prices(int $ttl = 60000): array { return cached('mail:prices', $ttl, fn() => smsbower()->getMailPrices()); }

function email_enabled(): void
{
    foreach (active_providers() as $p) if ($p['id'] === 'sb') return;
    throw new HttpError(400, 'Email activations are not available right now');
}

function get_mail_catalog(): array
{
    email_enabled();
    $s = get_settings();
    $prices = mail_prices();
    $out = [];
    foreach (mail_services() as $svc) {
        $d = array_filter($prices[$svc['code']] ?? [], fn($x) => $x['count'] > 0);
        $count = array_sum(array_column($d, 'count'));
        if ($count <= 0) continue;
        $out[] = ['code' => $svc['code'], 'name' => $svc['name'], 'from' => $d ? sell_price(min(array_column($d, 'cost')), $s) : null, 'count' => $count];
    }
    return $out;
}

function get_mail_domains(string $service, bool $fresh = false): array
{
    email_enabled();
    $s = get_settings();
    $prices = mail_prices($fresh ? 15000 : 60000);
    $svc = ['code' => $service, 'name' => $service];
    foreach (mail_services() as $x) if ($x['code'] === $service) $svc = $x;
    $domains = [];
    foreach ($prices[$service] ?? [] as $domain => $p) {
        $domains[] = ['domain' => (string) $domain, 'label' => domain_label((string) $domain), 'cost' => $p['cost'], 'price' => sell_price((float) $p['cost'], $s), 'count' => $p['count']];
    }
    usort($domains, fn($a, $b) => ((int) ($b['count'] > 0) - (int) ($a['count'] > 0)) ?: ($a['price'] <=> $b['price']));
    return ['service' => $svc, 'domains' => $domains];
}
