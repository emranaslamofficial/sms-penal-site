<?php
// Background jobs. Set up a Hostinger Cron Job that runs every minute:
//   php /home/USER/domains/YOUR-DOMAIN/public_html/SUBDOMAIN-FOLDER/cron.php
// Each run lasts ~55 seconds and checks active orders every 5 seconds, so codes and
// refunds keep flowing even when nobody has the site open. It also refreshes exchange
// rates and keeps SMS Activate prices warm.
// It can also be opened as a URL: https://YOUR-SITE/cron.php?key=CRON_SECRET
declare(strict_types=1);

require __DIR__ . '/lib/bootstrap.php';

if (PHP_SAPI !== 'cli') {
    $secret = cfg()['cronSecret'];
    if ($secret === '' || !hash_equals($secret, (string) ($_GET['key'] ?? ''))) {
        http_response_code(403);
        exit('forbidden');
    }
    header('Content-Type: text/plain');
    ignore_user_abort(true);
}
@set_time_limit(90);

if (!acquire_lock('cron', 70000)) exit("another cron run is active\n");

$started = microtime(true);
$runFor = min(55.0, max(1.0, (float) ($argv[1] ?? $_GET['seconds'] ?? 55)));
try {
    // housekeeping
    run('DELETE FROM sessions WHERE expires_at < ?', [now()]);
    run('DELETE FROM hits WHERE reset_at < ?', [now()]);
    run("DELETE FROM cache WHERE at < ? AND k NOT LIKE 'mock:%'", [now() - 2 * 86400000]);

    maybe_refresh_rates();

    $lastWarm = 0.0;
    do {
        $loop = microtime(true);
        try { worker_tick(); } catch (Throwable $e) { log_warn('cron tick: ' . $e->getMessage()); }
        // Use spare time in each 5-second slot to keep SMS Activate prices warm (once every ~3 minutes)
        if ($loop - $lastWarm > 170 || $lastWarm === 0.0) {
            try { warm_sms_activate(3.5); } catch (Throwable $e) { log_warn('cron warm: ' . $e->getMessage()); }
            $lastWarm = $loop;
        }
        $sleep = 5 - (microtime(true) - $loop);
        if (microtime(true) - $started + max(0, $sleep) >= $runFor) break;
        if ($sleep > 0) usleep((int) ($sleep * 1e6));
    } while (microtime(true) - $started < $runFor);
} finally {
    release_lock('cron');
}
echo "ok\n";
