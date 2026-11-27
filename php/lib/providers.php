<?php
// Provider registry. Every number source is a "provider" with the same interface (buy, status,
// cancel, retry, finish), so orders, refunds and the worker don't care where a number came from.
//   sb    SMSBower (all of its partners)
//   sa_a  SMS Activate, upstream provider_a
//   sa_d  SMS Activate, upstream provider_d
//   sa_v  SMS Activate, upstream provider_v
// SMS Activate's provider_b is left out on purpose: it is SMSBower stock resold at ~1.8x.
declare(strict_types=1);

const PROVIDERS = [
    ['id' => 'sb', 'source' => 'smsbower', 'upstream' => null, 'label' => 'SMSBower', 'defaultName' => 'Provider A', 'letter' => 'A', 'defaultTagline' => 'Gold partners · 1,000+ services'],
    ['id' => 'sa_a', 'source' => 'smsactivate', 'upstream' => 'provider_a', 'label' => 'SMS Activate · provider_a', 'defaultName' => 'Provider B', 'letter' => 'B', 'defaultTagline' => 'Biggest stock in Asia & Africa'],
    ['id' => 'sa_d', 'source' => 'smsactivate', 'upstream' => 'provider_d', 'label' => 'SMS Activate · provider_d', 'defaultName' => 'Provider C', 'letter' => 'C', 'defaultTagline' => 'Cheap real USA numbers'],
    ['id' => 'sa_v', 'source' => 'smsactivate', 'upstream' => 'provider_v', 'label' => 'SMS Activate · provider_v', 'defaultName' => 'Provider D', 'letter' => 'D', 'defaultTagline' => 'Lowest prices, huge stock'],
];
const EMAIL_PROVIDER = 'sbmail';

function provider_by_id(string $id): ?array
{
    foreach (PROVIDERS as $p) if ($p['id'] === $id) return $p;
    return null;
}

function provider_connected(array $p): bool
{
    return $p['source'] === 'smsbower' ? true : sa_configured();
}

function source_mode(array $p): string
{
    if ($p['source'] === 'smsbower') return cfg()['mock'] ? 'mock' : 'live';
    return cfg()['saMock'] ? 'mock' : (cfg()['saApiKey'] !== '' ? 'live' : 'not_configured');
}

/** Providers users can buy from right now, with their display names. */
function active_providers(?array $s = null): array
{
    $s ??= get_settings();
    $out = [];
    foreach (PROVIDERS as $p) {
        if (!provider_connected($p) || ($s["provider_{$p['id']}_enabled"] ?? '1') === '0') continue;
        $p['name'] = ($s["provider_{$p['id']}_name"] ?? '') ?: $p['defaultName'];
        $p['tagline'] = $s["provider_{$p['id']}_tagline"] ?? $p['defaultTagline'];
        $out[] = $p;
    }
    return $out;
}

function provider_name(string $id): string
{
    if ($id === EMAIL_PROVIDER) return 'Email';
    if ($id === 'sarent') return 'Rental';
    $p = provider_by_id($id);
    if (!$p) return $id;
    return (get_settings()["provider_{$p['id']}_name"] ?? '') ?: $p['defaultName'];
}

// ---------------------------------------------------------------- adapters
function adapter_kind(?string $providerId): string
{
    if ($providerId === EMAIL_PROVIDER) return 'mail';
    $p = provider_by_id($providerId ?: 'sb');
    return ($p['source'] ?? 'smsbower') === 'smsactivate' ? 'sa' : 'sb';
}

/** -> ['activationId', 'phoneNumber', 'activationCost'] */
function adapter_buy(string $providerId, string $service, string $country, array $offer): array
{
    switch (adapter_kind($providerId)) {
        case 'mail': return smsbower()->buyMail($service, $country, (float) $offer['cost']);
        case 'sa': return smsactivate()->getNumber($service, $country, (float) $offer['cost']);
        default: return smsbower()->getNumber($service, $country, (float) $offer['cost'], $offer['partnerId'] ?? null);
    }
}

/** -> ['state' => WAIT|RETRY|OK|CANCEL, 'code' => ?, 'text' => ?] */
function adapter_status(?string $providerId, string $id): array
{
    switch (adapter_kind($providerId)) {
        case 'mail': return smsbower()->getMailCode($id);
        case 'sa': return smsactivate()->getStatus($id);
        default: return smsbower()->getStatus($id);
    }
}

function adapter_cancel(?string $providerId, string $id): void
{
    try {
        switch (adapter_kind($providerId)) {
            case 'mail': smsbower()->setMailStatus($id, 2); break;
            case 'sa': smsactivate()->cancel($id); break;
            default: smsbower()->setStatus($id, 8);
        }
    } catch (ProviderError $e) {
        // Already gone on the provider's side -> still refund the user
        if (in_array($e->errCode, ['NO_ACTIVATION', 'NOT_FOUND', 'CANCELLED'], true)) return;
        throw $e;
    }
}

function adapter_retry(?string $providerId, string $id): void
{
    switch (adapter_kind($providerId)) {
        case 'mail': smsbower()->setMailStatus($id, 5); break;
        case 'sa': smsactivate()->resend($id); break;
        default: smsbower()->setStatus($id, 3);
    }
}

function adapter_finish(?string $providerId, string $id): void
{
    switch (adapter_kind($providerId)) {
        case 'mail': smsbower()->setMailStatus($id, 3); break;
        case 'sa': break; // SMS Activate closes orders on its own
        default: smsbower()->setStatus($id, 6);
    }
}

/** Balances of every connected source, for the admin panel. */
function source_balances(): array
{
    $out = [];
    try { $out['smsbower'] = ['balance' => smsbower()->getBalance(), 'mode' => source_mode(PROVIDERS[0])]; }
    catch (Throwable $e) { $out['smsbower'] = ['error' => $e instanceof ProviderError ? $e->errCode : $e->getMessage(), 'mode' => source_mode(PROVIDERS[0])]; }
    $sa = PROVIDERS[1];
    if (!provider_connected($sa)) $out['smsactivate'] = ['mode' => 'not_configured'];
    else {
        try { $out['smsactivate'] = ['balance' => smsactivate()->getBalance(), 'mode' => source_mode($sa)]; }
        catch (Throwable $e) { $out['smsactivate'] = ['error' => $e instanceof ProviderError ? $e->errCode : $e->getMessage(), 'mode' => source_mode($sa)]; }
    }
    return $out;
}
