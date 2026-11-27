<?php
// 6-digit email codes: confirm a new account ('verify') and reset a forgotten password ('reset').
// Codes are stored hashed, expire after 15 minutes, allow 5 tries, and a new one can be asked for once a minute.
declare(strict_types=1);

const CODE_TTL_MS = 900000;
const CODE_COOLDOWN_MS = 60000;
const CODE_MAX_TRIES = 5;

function email_verify_on(): bool
{
    return (get_settings()['email_verify'] ?? '1') !== '0';
}

function code_hash(int $uid, string $purpose, string $code): string
{
    return hash('sha256', "$uid|$purpose|$code|" . cfg()['webhookSecret'] . '|' . cfg()['cronSecret']);
}

/** Make a new code for the user and email it. */
function issue_code(array $user, string $purpose): void
{
    $uid = (int) $user['id'];
    $last = row('SELECT created_at FROM email_codes WHERE user_id = ? AND purpose = ? ORDER BY id DESC LIMIT 1', [$uid, $purpose]);
    if ($last && now() - (int) $last['created_at'] < CODE_COOLDOWN_MS) {
        throw new HttpError(429, 'We just sent you a code. Please wait a minute before asking for a new one.');
    }
    $code = str_pad((string) random_int(0, 999999), 6, '0', STR_PAD_LEFT);
    run('DELETE FROM email_codes WHERE user_id = ? AND purpose = ?', [$uid, $purpose]);
    q('INSERT INTO email_codes (user_id, purpose, code_hash, attempts, expires_at, created_at) VALUES (?, ?, ?, 0, ?, ?)',
        [$uid, $purpose, code_hash($uid, $purpose, $code), now() + CODE_TTL_MS, now()]);

    [$html, $text] = $purpose === 'verify'
        ? code_email('Confirm your email', 'Welcome! Enter this code on the website to finish creating your account.', $code,
            'The code works for 15 minutes. If you did not create an account, you can ignore this email.')
        : code_email('Reset your password', 'Someone (hopefully you) asked to reset the password of this account. Enter this code to choose a new password.', $code,
            'The code works for 15 minutes. If you did not ask for this, ignore this email: your password stays the same.');
    $subject = $purpose === 'verify' ? "Your verification code: $code" : "Your password reset code: $code";
    if (!send_mail((string) $user['email'], $subject, $html, $text)) {
        run('DELETE FROM email_codes WHERE user_id = ? AND purpose = ?', [$uid, $purpose]);
        throw new HttpError(502, 'We could not send the email right now. Please try again in a few minutes.');
    }
}

/** Check a code; throws a friendly error when it is wrong, used up or expired. Consumes it on success. */
function check_code(int $uid, string $purpose, string $code): void
{
    $code = preg_replace('/\D/', '', $code);
    $r = row('SELECT * FROM email_codes WHERE user_id = ? AND purpose = ? ORDER BY id DESC LIMIT 1', [$uid, $purpose]);
    if (!$r || (int) $r['expires_at'] < now()) throw new HttpError(400, 'This code has expired. Ask for a new one.');
    if ((int) $r['attempts'] >= CODE_MAX_TRIES) throw new HttpError(400, 'Too many wrong tries. Ask for a new code.');
    if (strlen($code) !== 6 || !hash_equals((string) $r['code_hash'], code_hash($uid, $purpose, $code))) {
        run('UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?', [(int) $r['id']]);
        $left = CODE_MAX_TRIES - (int) $r['attempts'] - 1;
        throw new HttpError(400, $left > 0 ? "Wrong code. $left " . ($left === 1 ? 'try' : 'tries') . ' left.' : 'Too many wrong tries. Ask for a new code.');
    }
    run('DELETE FROM email_codes WHERE user_id = ? AND purpose = ?', [$uid, $purpose]);
}
