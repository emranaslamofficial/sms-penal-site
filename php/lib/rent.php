<?php
// Rental numbers (SMS Activate): one number kept for 1 to 30 days that receives every SMS in that time.
// Stored as orders with kind = 'rent' and provider = 'sarent'.
//   waiting   -> rented, no SMS yet (cancel + refund allowed 2-20 minutes after renting)
//   received  -> at least one SMS
//   completed -> rental period over (no refund: the number was used for the whole period)
//   cancelled / failed -> refunded
declare(strict_types=1);

const RENT_PROVIDER = 'sarent';
const RENT_HOURS = [24, 72, 168, 336, 720];          // what users can rent for
const RENT_CANCEL_FROM_MS = 120000;                  // 2 minutes
const RENT_CANCEL_UNTIL_MS = 1200000;                // 20 minutes
const RENT_POPULAR = ['full', 'wa', 'tg', 'go', 'fb', 'ig', 'tw', 'ds', 'lf', 'am', 'dr', 'mm'];

function rent_enabled(): bool
{
    return sa_configured() && (get_settings()['rent_enabled'] ?? '1') !== '0';
}

function rent_require(): void
{
    if (!rent_enabled()) throw new HttpError(400, 'Rental numbers are not available right now');
}

function rent_service_name(string $code): string
{
    if ($code === 'full') return 'Any service (full rent)';
    return find_service($code)['name'];
}

/** Provider's rental list for a country + duration (cached a short while). */
function rent_raw(string $country, int $hours, bool $fresh = false): array
{
    return cached("rent:$country:$hours", $fresh ? 15000 : 120000, fn() => smsactivate()->rentServices($country, $hours));
}

/** Countries, and services with selling prices, for the Rent page. */
function get_rent_catalog(string $country, int $hours): array
{
    rent_require();
    if (!in_array($hours, RENT_HOURS, true)) throw new HttpError(400, 'Choose a rental period');
    if (!preg_match('/^\d{1,6}$/', $country)) throw new HttpError(400, 'Invalid country');
    $s = get_settings();
    $raw = rent_raw($country, $hours);
    $countries = array_map(function ($id) {
        $c = find_country((string) $id);
        return ['id' => (string) $id, 'name' => $c['name'], 'iso' => $c['iso'] ?? null];
    }, $raw['countries']);
    usort($countries, fn($a, $b) => strcasecmp($a['name'], $b['name']));
    $pop = array_flip(RENT_POPULAR);
    $services = [];
    foreach ($raw['services'] as $code => $x) {
        if ($x['count'] <= 0) continue;
        $services[] = ['code' => (string) $code, 'name' => rent_service_name((string) $code), 'price' => sell_price($x['cost'], $s), 'count' => $x['count'], 'popular' => isset($pop[$code])];
    }
    usort($services, fn($a, $b) => (($pop[$a['code']] ?? 999) <=> ($pop[$b['code']] ?? 999)) ?: strcasecmp($a['name'], $b['name']));
    $c = find_country($country);
    return ['country' => ['id' => $country, 'name' => $c['name'], 'iso' => $c['iso'] ?? null], 'hours' => $hours, 'durations' => RENT_HOURS, 'countries' => $countries, 'services' => $services];
}

function rent_number(array $user, $service, $country, $hours, $expectedPrice): array
{
    rent_require();
    $service = trim((string) $service);
    $country = trim((string) $country);
    $hours = (int) $hours;
    if (!preg_match('/^[a-z0-9_]{1,20}$/i', $service) || !preg_match('/^\d{1,6}$/', $country)) throw new HttpError(400, 'Invalid service or country');
    if (!in_array($hours, RENT_HOURS, true)) throw new HttpError(400, 'Choose a rental period');

    $raw = rent_raw($country, $hours, true);
    $x = $raw['services'][$service] ?? null;
    if (!$x || $x['count'] <= 0) throw new HttpError(400, 'No rental numbers available for this choice right now');
    $price = sell_price($x['cost']);
    if ($expectedPrice !== null && $expectedPrice !== '' && $price > (float) $expectedPrice) throw new HttpError(409, 'Price changed. Please refresh and try again.');
    $c = find_country($country);
    $name = rent_service_name($service);
    $days = $hours / 24;

    $orderId = tx(function () use ($user, $service, $country, $c, $name, $price, $hours, $days) {
        $t = now();
        q("INSERT INTO orders (user_id, kind, service, service_name, country, country_name, country_iso, provider, price, status, rent_hours, created_at, updated_at)
           VALUES (?, 'rent', ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)",
            [$user['id'], $service, $name, $country, $c['name'], $c['iso'] ?? null, RENT_PROVIDER, $price, $hours, $t, $t]);
        $id = insert_id();
        change_balance($user['id'], -$price, 'purchase', "order:$id", "Rental $days day" . ($days > 1 ? 's' : '') . " · $name {$c['name']}");
        return $id;
    });

    try {
        $n = smsactivate()->rentOrder($service, $country, $hours);
        $t = now();
        run("UPDATE orders SET activation_id = ?, phone = ?, cost_usd = ?, status = 'waiting', updated_at = ?, expires_at = ? WHERE id = ?",
            [$n['activationId'], $n['phoneNumber'], $n['activationCost'] ?? $x['cost'], $t, $t + $hours * 3600000, $orderId]);
        return public_order(get_order($orderId));
    } catch (Throwable $e) {
        $code = $e instanceof ProviderError ? $e->errCode : $e->getMessage();
        log_warn("rental $orderId failed: $code " . ($e instanceof ProviderError ? $e->raw : ''));
        refund_order($orderId, 'failed', "rent: $code" . ($code === 'UNCERTAIN' ? ' (check provider dashboard)' : ''));
        throw new HttpError(in_array($code, ['CONFLICT', 'NO_NUMBERS'], true) ? 400 : 502, in_array($code, ['CONFLICT', 'NO_NUMBERS'], true)
            ? 'No rental numbers available for this choice right now. Try another country or period.'
            : user_message($e instanceof ProviderError ? $e : null));
    }
}

function owned_rental(array $user, $id): array
{
    $o = owned_order($user, $id);
    if (($o['kind'] ?? '') !== 'rent') throw new HttpError(404, 'Rental not found');
    return $o;
}

function cancel_rental(array $user, $id): array
{
    $o = owned_rental($user, $id);
    $age = now() - (int) $o['created_at'];
    if ($o['status'] !== 'waiting' || count(json_decode($o['codes'], true) ?: []) > 0) throw new HttpError(400, 'This rental cannot be cancelled after an SMS arrived');
    if ($age < RENT_CANCEL_FROM_MS) throw new HttpError(400, 'You can cancel a rental 2 minutes after renting it.');
    if ($age > RENT_CANCEL_UNTIL_MS) throw new HttpError(400, 'Rentals can only be cancelled in the first 20 minutes.');
    try {
        smsactivate()->rentCancel((string) $o['activation_id']);
    } catch (ProviderError $e) {
        if ($e->errCode !== 'NOT_FOUND') throw new HttpError(400, $e->errCode === 'CONFLICT' ? 'This rental can no longer be cancelled.' : user_message($e));
    }
    refund_order((int) $o['id'], 'cancelled', 'rental cancelled by user');
    return public_order(get_order((int) $o['id']));
}

/** Extension choices with selling prices. */
function rent_extend_options(array $user, $id): array
{
    $o = owned_rental($user, $id);
    if (!in_array($o['status'], ['waiting', 'received'], true)) throw new HttpError(400, 'This rental has ended');
    if (now() - (int) $o['created_at'] < RENT_CANCEL_UNTIL_MS) throw new HttpError(400, 'You can extend a rental 20 minutes after renting it.');
    try {
        $opts = smsactivate()->rentExtendOptions((string) $o['activation_id']);
    } catch (ProviderError $e) {
        throw new HttpError(400, $e->errCode === 'CONFLICT' ? 'This rental cannot be extended right now.' : user_message($e));
    }
    $s = get_settings();
    return array_map(fn($x) => ['hours' => $x['hours'], 'price' => sell_price($x['cost'], $s)], $opts);
}

function rent_extend(array $user, $id, $hours, $expectedPrice): array
{
    $o = owned_rental($user, $id);
    $hours = (int) $hours;
    if (!in_array($o['status'], ['waiting', 'received'], true)) throw new HttpError(400, 'This rental has ended');
    try {
        $opts = smsactivate()->rentExtendOptions((string) $o['activation_id']);
    } catch (ProviderError $e) {
        throw new HttpError(400, $e->errCode === 'CONFLICT' ? 'This rental cannot be extended right now.' : user_message($e));
    }
    $opt = null;
    foreach ($opts as $x) if ($x['hours'] === $hours) $opt = $x;
    if (!$opt) throw new HttpError(400, 'This extension is not available');
    $price = sell_price($opt['cost']);
    if ($expectedPrice !== null && $expectedPrice !== '' && $price > (float) $expectedPrice) throw new HttpError(409, 'Price changed. Please refresh and try again.');
    $days = $hours / 24;
    $oid = (int) $o['id'];

    tx(fn() => change_balance($user['id'], -$price, 'purchase', "order:$oid", "Rental extended +$days day" . ($days > 1 ? 's' : '') . " · {$o['service_name']}"));
    try {
        smsactivate()->rentExtend((string) $o['activation_id'], $hours, $opt['cost']);
    } catch (Throwable $e) {
        tx(fn() => change_balance($user['id'], $price, 'refund', "order:$oid", 'Rental extension failed'));
        $code = $e instanceof ProviderError ? $e->errCode : $e->getMessage();
        log_warn("rental $oid extend failed: $code");
        throw new HttpError(502, $code === 'CONFLICT' ? 'This rental cannot be extended right now.' : user_message($e instanceof ProviderError ? $e : null));
    }
    run('UPDATE orders SET expires_at = ? + ?, price = price + ?, cost_usd = COALESCE(cost_usd, 0) + ?, rent_hours = COALESCE(rent_hours, 0) + ?, updated_at = ? WHERE id = ?',
        [max((int) $o['expires_at'], now()), $hours * 3600000, $price, $opt['cost'], $hours, now(), $oid]);
    return public_order(get_order($oid));
}

/** Worker: pick up new SMS for one active rental and close it when its time is over. */
function rent_poll(array $o): void
{
    $oid = (int) $o['id'];
    try {
        $st = smsactivate()->rentStatus((string) $o['activation_id']);
        if (($st['code'] ?? '') !== '' || ($st['text'] ?? '') !== '') rent_record_sms($o, (string) ($st['code'] ?? ''), (string) ($st['text'] ?? ''));
        if ($st['state'] === 'CANCEL' && $o['status'] === 'waiting') refund_order($oid, 'cancelled', 'rental cancelled by provider');
        elseif ($st['state'] === 'ENDED') run("UPDATE orders SET status = 'completed', updated_at = ? WHERE id = ? AND status IN ('waiting','received')", [now(), $oid]);
    } catch (ProviderError $e) {
        if ($e->errCode !== 'NOT_FOUND') log_warn("rental $oid poll: {$e->errCode}");
    }
    // The rental period is over: close it (no refund, the number was the user's for the whole period)
    if ($o['expires_at'] !== null && (int) $o['expires_at'] < now()) {
        run("UPDATE orders SET status = 'completed', updated_at = ? WHERE id = ? AND status IN ('waiting','received')", [now(), $oid]);
    }
}

/** Add an SMS to a rental's message list (skips ones already stored). */
function rent_record_sms(array $o, string $code, string $text): void
{
    $fresh = get_order((int) $o['id']);
    if (!$fresh || !in_array($fresh['status'], ['waiting', 'received'], true)) return;
    $msgs = json_decode((string) ($fresh['messages'] ?? ''), true) ?: [];
    $key = $text !== '' ? $text : $code;
    foreach ($msgs as $m) if (($m['text'] !== '' ? $m['text'] : $m['code']) === $key) return;
    $msgs[] = ['code' => $code, 'text' => mb_substr($text, 0, 1000), 'at' => now()];
    $msgs = array_slice($msgs, -50);
    $codes = array_values(array_filter(array_map(fn($m) => $m['code'] !== '' ? $m['code'] : mb_substr($m['text'], 0, 40), $msgs)));
    run("UPDATE orders SET messages = ?, codes = ?, last_sms = ?, status = 'received', updated_at = ? WHERE id = ? AND status IN ('waiting','received')",
        [json_out($msgs), json_out(array_slice($codes, -20)), $text !== '' ? mb_substr($text, 0, 1000) : $code, now(), (int) $o['id']]);
}
