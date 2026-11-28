<?php
// Sending email: SMTP (a mailbox from hPanel -> Emails) when set up in config.php, otherwise PHP mail().
// 'mail_driver' => 'log' writes emails to data/mail.log instead (for testing).
declare(strict_types=1);

function mail_from(): array
{
    $c = cfg();
    $host = preg_replace('/^www\./', '', strtolower((string) ($_SERVER['HTTP_HOST'] ?? 'localhost')));
    $host = preg_replace('/:\d+$/', '', $host);
    // Send from the main domain (e.g. smspenal.example.com -> example.com): that is where the
    // hosting's SPF/DKIM records live, so Gmail & co. accept the email instead of blocking it.
    $parts = explode('.', $host);
    if (count($parts) > 2 && !preg_match('/^\d+$/', end($parts))) {
        $two = implode('.', array_slice($parts, -2));
        // keep three labels for country domains like example.com.pk / example.co.uk
        $host = preg_match('/^(com|co|net|org|gov|edu|ac)\.[a-z]{2}$/', $two) ? implode('.', array_slice($parts, -3)) : $two;
    }
    $addr = $c['mail']['from'] ?: ($c['mail']['smtp_user'] ?: 'no-reply@' . $host);
    $name = $c['mail']['from_name'] ?: (get_settings()['site_name'] ?? 'SMS Panel');
    return [$addr, $name];
}

/** Send one email. Returns true when the mail server accepted it. */
function send_mail(string $to, string $subject, string $html, string $text): bool
{
    $c = cfg()['mail'];
    [$fromAddr, $fromName] = mail_from();
    $boundary = 'b' . bin2hex(random_bytes(12));
    $encName = '=?UTF-8?B?' . base64_encode($fromName) . '?=';
    $encSubject = '=?UTF-8?B?' . base64_encode($subject) . '?=';
    $headers = [
        "From: $encName <$fromAddr>",
        "Reply-To: $fromAddr",
        'MIME-Version: 1.0',
        "Content-Type: multipart/alternative; boundary=\"$boundary\"",
        'Date: ' . date('r'),
        'Message-ID: <' . bin2hex(random_bytes(10)) . '@' . substr(strrchr($fromAddr, '@') ?: '@localhost', 1) . '>',
    ];
    $body = "--$boundary\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" . chunk_split(base64_encode($text))
        . "--$boundary\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" . chunk_split(base64_encode($html))
        . "--$boundary--\r\n";

    try {
        if ($c['driver'] === 'log') {
            $dir = APP_ROOT . '/data';
            if (!is_dir($dir)) mkdir($dir, 0775, true);
            file_put_contents("$dir/mail.log", json_out(['to' => $to, 'subject' => $subject, 'text' => $text, 'at' => now()]) . "\n", FILE_APPEND | LOCK_EX);
            return true;
        }
        if ($c['driver'] === 'smtp') return smtp_send($c, $fromAddr, $to, "To: $to\r\nSubject: $encSubject\r\n" . implode("\r\n", $headers) . "\r\n\r\n" . $body);
        return mail($to, $encSubject, $body, implode("\r\n", $headers), '-f' . $fromAddr);
    } catch (Throwable $e) {
        log_warn('mail: ' . $e->getMessage());
        return false;
    }
}

/** Minimal SMTP client (SSL on port 465, STARTTLS otherwise) with AUTH LOGIN. */
function smtp_send(array $c, string $from, string $to, string $message): bool
{
    $port = (int) $c['smtp_port'];
    $remote = ($port === 465 ? 'ssl://' : 'tcp://') . $c['smtp_host'] . ':' . $port;
    $ctx = stream_context_create(['ssl' => ['verify_peer' => true, 'verify_peer_name' => true]]);
    $fp = stream_socket_client($remote, $errno, $errstr, 15, STREAM_CLIENT_CONNECT, $ctx);
    if (!$fp) throw new RuntimeException("SMTP connect failed: $errstr");
    stream_set_timeout($fp, 15);
    $read = function () use ($fp): string {
        $out = '';
        while (($line = fgets($fp, 1024)) !== false) {
            $out .= $line;
            if (strlen($line) < 4 || $line[3] === ' ') break;
        }
        return $out;
    };
    $cmd = function (string $line, array $ok) use ($fp, $read): string {
        if ($line !== '') fwrite($fp, $line . "\r\n");
        $r = $read();
        if (!in_array((int) substr($r, 0, 3), $ok, true)) throw new RuntimeException('SMTP: ' . trim(preg_replace('/\s+/', ' ', $r)));
        return $r;
    };
    $ehlo = 'EHLO ' . (gethostname() ?: 'localhost');
    $cmd('', [220]);
    $cmd($ehlo, [250]);
    if ($port !== 465) {
        $cmd('STARTTLS', [220]);
        if (!stream_socket_enable_crypto($fp, true, STREAM_CRYPTO_METHOD_TLS_CLIENT)) throw new RuntimeException('SMTP: TLS failed');
        $cmd($ehlo, [250]);
    }
    $cmd('AUTH LOGIN', [334]);
    $cmd(base64_encode($c['smtp_user']), [334]);
    $cmd(base64_encode($c['smtp_pass']), [235]);
    $cmd("MAIL FROM:<$from>", [250]);
    $cmd("RCPT TO:<$to>", [250, 251]);
    $cmd('DATA', [354]);
    // dot-stuffing: lines starting with "." get an extra dot
    $cmd(preg_replace('/^\./m', '..', $message) . "\r\n.", [250]);
    fwrite($fp, "QUIT\r\n");
    fclose($fp);
    return true;
}

/** Branded email with a big code. */
function code_email(string $title, string $intro, string $code, string $outro): array
{
    $site = get_settings()['site_name'] ?? 'SMS Panel';
    $esc = fn($s) => htmlspecialchars($s, ENT_QUOTES, 'UTF-8');
    $spaced = trim(chunk_split($code, 3, ' '));
    $html = '<!doctype html><html><body style="margin:0;background:#f4f5fb;font-family:Segoe UI,Roboto,Arial,sans-serif;color:#2a2d45">'
        . '<table width="100%" cellpadding="0" cellspacing="0" style="padding:32px 12px"><tr><td align="center">'
        . '<table width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:18px;overflow:hidden;border:1px solid #e7e8f3">'
        . '<tr><td style="background:linear-gradient(135deg,#5b47f5,#8b5cf6);background-color:#6047ec;padding:22px 28px;color:#fff;font-size:18px;font-weight:700">' . $esc($site) . '</td></tr>'
        . '<tr><td style="padding:28px">'
        . '<h1 style="margin:0 0 10px;font-size:21px;color:#0f1024">' . $esc($title) . '</h1>'
        . '<p style="margin:0 0 22px;font-size:14.5px;line-height:1.6;color:#2a2d45">' . $esc($intro) . '</p>'
        . '<div style="text-align:center;margin:0 0 22px"><span style="display:inline-block;padding:16px 26px;border-radius:14px;background:#efecff;color:#3d2bb5;font:700 32px/1 Consolas,Menlo,monospace;letter-spacing:6px">' . $esc($spaced) . '</span></div>'
        . '<p style="margin:0;font-size:13px;line-height:1.6;color:#6b6f8a">' . $esc($outro) . '</p>'
        . '</td></tr></table>'
        . '<p style="font-size:12px;color:#a0a4bd;margin:16px 0 0">' . $esc($site) . ' · this is an automatic email, please do not reply.</p>'
        . '</td></tr></table></body></html>';
    $text = "$title\n\n$intro\n\nYour code: $code\n\n$outro\n\n— $site";
    return [$html, $text];
}
