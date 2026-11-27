<?php
// Order lifecycle:
//   pending   -> money taken, buying the number from the provider
//   waiting   -> number bought, waiting for SMS
//   received  -> at least one code received (user can ask for another or finish)
//   completed -> finished (final)
//   cancelled / expired / failed -> money refunded (final)
declare(strict_types=1);

/** Provider error -> message that is safe to show to users */
function user_message(?ProviderError $e): string
{
    switch ($e ? $e->errCode : '') {
        case 'NO_NUMBERS': return 'No numbers available at this price right now. Try another country or provider.';
        case 'WRONG_MAX_PRICE': return 'Price changed. Please refresh and try again.';
        case 'EARLY_CANCEL_DENIED': return 'You can cancel only 2 minutes after buying the number.';
        case 'BAD_SERVICE': return 'This service is not available.';
        case 'BAD_COUNTRY': return 'This country is not available.';
        case 'NO_ACTIVATION': case 'NOT_FOUND': return 'Activation not found.';
        default: return 'This provider is temporarily unavailable. Please try again shortly or choose another provider.';
    }
}

function public_order(?array $o): ?array
{
    if (!$o) return null;
    $codes = json_decode((string) ($o['codes'] ?: '[]'), true) ?: [];
    $created = (int) $o['created_at'];
    $cancelMs = cfg()['cancelAfterSeconds'] * 1000;
    $isRent = ($o['kind'] ?? '') === 'rent';
    $age = now() - $created;
    $canCancel = $o['status'] === 'waiting' && count($codes) === 0 && $age >= $cancelMs && (!$isRent || $age <= RENT_CANCEL_UNTIL_MS);
    return [
        'id' => (int) $o['id'],
        'service' => $o['service'],
        'serviceName' => $o['service_name'],
        'country' => $o['country'],
        'countryName' => $o['country_name'],
        'iso' => $o['country_iso'] ?? null,
        'kind' => $o['kind'] ?: 'number',
        'server' => provider_name($o['provider'] ?: 'sb'),
        'phone' => $o['phone'],
        'price' => (int) $o['price'],
        'status' => $o['status'],
        'codes' => $codes,
        'lastSms' => $o['last_sms'],
        'refunded' => (bool) (int) $o['refunded'],
        'createdAt' => $created,
        'expiresAt' => $o['expires_at'] === null ? null : (int) $o['expires_at'],
        'canCancel' => $canCancel,
        'cancelAt' => $created + $cancelMs,
        'cancelUntil' => $isRent ? $created + RENT_CANCEL_UNTIL_MS : null,
        'messages' => $isRent ? (json_decode((string) ($o['messages'] ?? ''), true) ?: []) : null,
        'rentHours' => $isRent ? (int) ($o['rent_hours'] ?? 0) : null,
    ];
}

function get_order(int $id): ?array
{
    return row('SELECT * FROM orders WHERE id = ?', [$id]);
}

/** Refund an order exactly once (only the first call that flips refunded 0 -> 1 pays out). */
function refund_order(int $orderId, string $finalStatus, ?string $reason): bool
{
    return tx(function () use ($orderId, $finalStatus, $reason) {
        $n = run("UPDATE orders SET status = ?, refunded = 1, error = COALESCE(?, error), updated_at = ?
                  WHERE id = ? AND refunded = 0 AND status IN ('pending', 'waiting')",
            [$finalStatus, $reason === null ? null : substr($reason, 0, 500), now(), $orderId]);
        if ($n !== 1) return false;
        $o = get_order($orderId);
        change_balance((int) $o['user_id'], (int) $o['price'], 'refund', "order:{$o['id']}", "$finalStatus: {$o['service_name']} {$o['country_name']}");
        return true;
    });
}

// ---------------------------------------------------------------- buy a number
function buy_number(array $user, $service, $country, $expectedPrice, $offerId, $server): array
{
    $service = trim((string) $service);
    $country = trim((string) $country);
    $offerId = ($offerId === null || $offerId === '') ? null : trim((string) $offerId);
    if (!preg_match('/^[a-z0-9_]{1,20}$/i', $service) || !preg_match('/^\d{1,6}$/', $country)) throw new HttpError(400, 'Invalid service or country');
    if ($offerId !== null && !preg_match('/^[a-z_]{2,8}:[\d.]{1,14}$/', $offerId)) throw new HttpError(400, 'Invalid offer');
    $server = (string) ($server ?: ($offerId ? explode(':', $offerId)[0] : 'sb'));
    if (!in_array($server, array_column(active_providers(), 'id'), true)) throw new HttpError(400, 'This provider is not available');
    if ($offerId !== null && explode(':', $offerId)[0] !== $server) throw new HttpError(400, 'Offer does not belong to this provider');

    $quote = get_quote($service, $country, $server, $offerId);
    if (!$quote) throw new HttpError(400, $offerId ? 'This offer is no longer available. Please refresh.' : 'No numbers available for this country right now');
    // Never charge more than the user saw on screen
    if ($expectedPrice !== null && $expectedPrice !== '' && $quote['price'] > (float) $expectedPrice) {
        throw new HttpError(409, 'Price changed. Please refresh the list and try again.');
    }

    // 1) Take the money first, atomically. Fails if the balance is too low.
    $orderId = tx(function () use ($user, $service, $country, $quote) {
        $t = now();
        q("INSERT INTO orders (user_id, kind, service, service_name, country, country_name, country_iso, provider, provider_id, price, status, created_at, updated_at)
           VALUES (?, 'number', ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
            [$user['id'], $service, $quote['serviceName'], $country, $quote['countryName'], $quote['countryIso'], $quote['providerId'],
             $quote['offer']['partnerId'] ?? null, $quote['price'], $t, $t]);
        $id = insert_id();
        change_balance($user['id'], -$quote['price'], 'purchase', "order:$id", "{$quote['serviceName']} {$quote['countryName']}");
        return $id;
    });

    // 2) Buy from the provider at the quoted cost.
    try {
        $n = adapter_buy($quote['providerId'], $service, $country, $quote['offer']);
        $t = now();
        run("UPDATE orders SET activation_id = ?, phone = ?, cost_usd = ?, status = 'waiting', updated_at = ?, expires_at = ? WHERE id = ?",
            [$n['activationId'], $n['phoneNumber'], $n['activationCost'] ?? $quote['costUsd'], $t, $t + cfg()['orderTtlMinutes'] * 60000, $orderId]);
        return public_order(get_order($orderId));
    } catch (Throwable $e) {
        // 3) Anything went wrong -> give the money back.
        $code = $e instanceof ProviderError ? $e->errCode : $e->getMessage();
        log_warn("order $orderId buy failed ({$quote['providerId']}): $code " . ($e instanceof ProviderError ? $e->raw : ''));
        refund_order($orderId, 'failed', "{$quote['providerId']}: $code" . ($code === 'UNCERTAIN' ? ' (check provider dashboard)' : ''));
        throw new HttpError($code === 'NO_NUMBERS' ? 400 : 502, user_message($e instanceof ProviderError ? $e : null));
    }
}

// ---------------------------------------------------------------- buy an email address
function buy_email(array $user, $service, $domain, $expectedPrice): array
{
    $service = trim((string) $service);
    $domain = strtolower(trim((string) $domain));
    if (!preg_match('/^[a-z0-9_]{1,20}$/i', $service) || !preg_match('/^[a-z0-9.-]{3,60}$/', $domain)) throw new HttpError(400, 'Invalid service or domain');

    $md = get_mail_domains($service, true);
    $d = null;
    foreach ($md['domains'] as $x) if ($x['domain'] === $domain) $d = $x;
    if (!$d || $d['count'] <= 0) throw new HttpError(400, 'No emails available on this domain right now');
    if ($expectedPrice !== null && $expectedPrice !== '' && $d['price'] > (float) $expectedPrice) {
        throw new HttpError(409, 'Price changed. Please refresh and try again.');
    }

    $orderId = tx(function () use ($user, $service, $domain, $md, $d) {
        $t = now();
        q("INSERT INTO orders (user_id, kind, service, service_name, country, country_name, provider, price, status, created_at, updated_at)
           VALUES (?, 'email', ?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
            [$user['id'], $service, $md['service']['name'], $domain, $d['label'], EMAIL_PROVIDER, $d['price'], $t, $t]);
        $id = insert_id();
        change_balance($user['id'], -$d['price'], 'purchase', "order:$id", "Email · {$md['service']['name']} {$d['label']}");
        return $id;
    });

    try {
        $n = adapter_buy(EMAIL_PROVIDER, $service, $domain, ['cost' => $d['cost']]);
        $t = now();
        run("UPDATE orders SET activation_id = ?, phone = ?, cost_usd = ?, status = 'waiting', updated_at = ?, expires_at = ? WHERE id = ?",
            [$n['activationId'], $n['phoneNumber'], $n['activationCost'] ?? $d['cost'], $t, $t + cfg()['orderTtlMinutes'] * 60000, $orderId]);
        return public_order(get_order($orderId));
    } catch (Throwable $e) {
        $code = $e instanceof ProviderError ? $e->errCode : $e->getMessage();
        log_warn("order $orderId email buy failed: $code");
        refund_order($orderId, 'failed', "email: $code");
        throw new HttpError($code === 'NO_NUMBERS' ? 400 : 502, $code === 'NO_NUMBERS'
            ? 'No emails available on this domain right now. Try another domain.'
            : user_message($e instanceof ProviderError ? $e : null));
    }
}

// ---------------------------------------------------------------- user actions
function owned_order(array $user, $id): array
{
    $o = get_order((int) $id);
    if (!$o || ((int) $o['user_id'] !== $user['id'] && $user['role'] !== 'admin')) throw new HttpError(404, 'Order not found');
    return $o;
}

function cancel_order(array $user, $id): array
{
    $o = owned_order($user, $id);
    if (($o['kind'] ?? '') === 'rent') return cancel_rental($user, $id);
    if ($o['status'] !== 'waiting' || count(json_decode($o['codes'], true) ?: []) > 0) throw new HttpError(400, 'This order cannot be cancelled');
    if (now() - (int) $o['created_at'] < cfg()['cancelAfterSeconds'] * 1000) throw new HttpError(400, 'You can cancel only 2 minutes after buying the number.');
    try {
        adapter_cancel($o['provider'], (string) $o['activation_id']);
    } catch (ProviderError $e) {
        throw new HttpError(400, user_message($e));
    }
    refund_order((int) $o['id'], 'cancelled', 'cancelled by user');
    return public_order(get_order((int) $o['id']));
}

function request_another_code(array $user, $id): array
{
    $o = owned_order($user, $id);
    if (($o['kind'] ?? '') === 'rent') throw new HttpError(400, 'Rental numbers receive every SMS automatically');
    if ($o['status'] !== 'received') throw new HttpError(400, 'You can request another code only after receiving one');
    try {
        adapter_retry($o['provider'], (string) $o['activation_id']);
    } catch (ProviderError $e) {
        throw new HttpError(400, user_message($e));
    }
    run('UPDATE orders SET last_sms = NULL, updated_at = ?, expires_at = ? WHERE id = ?', [now(), now() + cfg()['orderTtlMinutes'] * 60000, (int) $o['id']]);
    return public_order(get_order((int) $o['id']));
}

function finish_order(array $user, $id): array
{
    $o = owned_order($user, $id);
    if (($o['kind'] ?? '') === 'rent') throw new HttpError(400, 'A rental ends on its own when its time is over');
    if ($o['status'] !== 'received') throw new HttpError(400, 'Order cannot be finished yet');
    complete_on_provider($o);
    return public_order(get_order((int) $o['id']));
}

function complete_on_provider(array $o): void
{
    try {
        adapter_finish($o['provider'], (string) $o['activation_id']);
    } catch (Throwable $e) {
        log_warn("order {$o['id']} complete: " . ($e instanceof ProviderError ? $e->errCode : $e->getMessage()));
    }
    run("UPDATE orders SET status = 'completed', updated_at = ? WHERE id = ? AND status = 'received'", [now(), (int) $o['id']]);
}

// ---------------------------------------------------------------- incoming codes
/** Store a newly received code (from polling or webhook). Idempotent. */
function record_code(array $o, $code, $smsText = null): void
{
    $code = trim((string) ($code ?? ''));
    if ($code === '') return;
    $fresh = get_order((int) $o['id']);
    if (!$fresh || !in_array($fresh['status'], ['waiting', 'received'], true)) return;
    $codes = json_decode($fresh['codes'], true) ?: [];
    if (in_array($code, $codes, true)) return;
    $codes[] = $code;
    run("UPDATE orders SET codes = ?, last_sms = ?, status = 'received', updated_at = ? WHERE id = ? AND status IN ('waiting','received')",
        [json_out($codes), $smsText ? mb_substr((string) $smsText, 0, 1000) : $code, now(), (int) $o['id']]);
}

/** SMSBower webhook */
function handle_webhook(array $body): bool
{
    $activationId = (string) ($body['activationId'] ?? $body['activation_id'] ?? '');
    if ($activationId === '') return false;
    $o = row("SELECT * FROM orders WHERE activation_id = ? AND provider = 'sb'", [$activationId]);
    if (!$o) return false;
    record_code($o, $body['code'] ?? '', $body['text'] ?? null);
    return true;
}

// ---------------------------------------------------------------- worker (cron + dashboard polling)
/** One pass over active orders: fetch codes, expire and refund. Only one process runs it at a time. */
function worker_tick(): void
{
    if (!acquire_lock('tick', 60000)) return;
    try {
        // Orders stuck in 'pending' (e.g. the request died mid-purchase) are refunded after 5 minutes.
        foreach (rows("SELECT id FROM orders WHERE status = 'pending' AND created_at < ?", [now() - 300000]) as $o) {
            refund_order((int) $o['id'], 'failed', 'stuck in pending');
        }

        foreach (rows("SELECT * FROM orders WHERE status IN ('waiting','received') AND activation_id IS NOT NULL") as $o) {
            if (($o['kind'] ?? '') === 'rent') { rent_poll($o); continue; }
            $aid = (string) $o['activation_id'];
            try {
                $st = adapter_status($o['provider'], $aid);
                if ($st['state'] === 'OK') record_code($o, $st['code'] ?? '', $st['text'] ?? null);
                elseif ($st['state'] === 'CANCEL' && $o['status'] === 'waiting') refund_order((int) $o['id'], 'cancelled', 'cancelled by provider');

                $cur = get_order((int) $o['id']);
                if ($cur['expires_at'] !== null && (int) $cur['expires_at'] < now()) {
                    if ($cur['status'] === 'waiting') {
                        // No SMS arrived in time -> cancel on the provider and refund the user
                        try { adapter_cancel($cur['provider'], $aid); } catch (Throwable $e) { log_warn("order {$o['id']} expire cancel: " . $e->getMessage()); }
                        refund_order((int) $cur['id'], 'expired', 'no SMS received in time');
                    } elseif ($cur['status'] === 'received') {
                        complete_on_provider($cur);
                    }
                }
            } catch (ProviderError $e) {
                if (in_array($e->errCode, ['NO_ACTIVATION', 'NOT_FOUND'], true) && $o['status'] === 'waiting') {
                    refund_order((int) $o['id'], 'cancelled', 'activation not found on provider');
                } elseif (in_array($e->errCode, ['NO_ACTIVATION', 'NOT_FOUND'], true) && $o['status'] === 'received') {
                    run("UPDATE orders SET status = 'completed', updated_at = ? WHERE id = ? AND status = 'received'", [now(), (int) $o['id']]);
                } else {
                    log_warn("order {$o['id']} poll ({$o['provider']}): {$e->errCode}");
                }
            }
        }
    } finally {
        release_lock('tick');
    }
}
