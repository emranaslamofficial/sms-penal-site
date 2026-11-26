<?php
// SMSBower country names -> ISO 3166 two-letter codes (for flag images). Table built from the
// standard English region names (countries.json) plus SMSBower ids whose names don't match.
declare(strict_types=1);

function country_norm(string $s): string
{
    $s = strtolower($s);
    $s = preg_replace('/\(.*?\)/', '', $s);
    $s = preg_replace('/\band\b|&/', '', $s);
    return preg_replace('/[^a-z]/', '', $s);
}

function country_iso(string $id, string $name): ?string
{
    static $map = null;
    if ($map === null) $map = json_decode((string) file_get_contents(__DIR__ . '/countries.json'), true);
    return $map['aliases'][$id] ?? $map['byName'][country_norm($name)] ?? null;
}

/** Slug SMSBower uses in getTopCountriesByService, e.g. "united-states-virtual". */
function country_slug(string $name): string
{
    return trim(preg_replace('/[^a-z0-9]+/', '-', strtolower(trim($name))), '-');
}
