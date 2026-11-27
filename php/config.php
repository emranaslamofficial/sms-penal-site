<?php
// ============================================================================
//  SMS Panel settings. Edit this file in Hostinger File Manager.
//  Keep it private: it holds your API keys and the admin password.
// ============================================================================
return [
    // Database: create one in hPanel -> Databases -> MySQL Databases, then fill these in.
    // While 'name' is empty the site uses a built-in SQLite file in /data instead (fine for testing).
    'db' => [
        'driver' => 'mysql',
        'host' => 'localhost',
        'name' => '',   // e.g. u123456789_sms
        'user' => '',   // e.g. u123456789_sms
        'pass' => '',
    ],

    // SMSBower API key (smsbower.app -> Profile -> API). Empty = MOCK mode (fake numbers, free testing).
    'smsbower_api_key' => '__SMSBOWER_API_KEY__',
    // SMS Activate API key (dashboard.smsactivate.uk -> API keys). Empty = Provider B, C, D stay off.
    'smsactivate_api_key' => '__SMSACTIVATE_API_KEY__',
    // Set to true to force fake numbers even with keys filled in
    'smsbower_mock' => false,
    'smsactivate_mock' => false,

    // Admin account, created automatically on the first visit
    'admin_email' => '__ADMIN_EMAIL__',
    'admin_password' => '__ADMIN_PASSWORD__',

    // SMSBower webhook (optional, codes arrive instantly). Set this URL in your SMSBower profile:
    //   https://YOUR-SITE/api/webhook/smsbower?token=<webhook_secret>
    'webhook_secret' => '__WEBHOOK_SECRET__',
    'webhook_ips' => [],

    // Only needed if you run the cron job as a URL: https://YOUR-SITE/cron.php?key=<cron_secret>
    'cron_secret' => '__CRON_SECRET__',

    // Email (verification codes, password reset). Leave smtp_host empty to use the server's PHP mail().
    // Better delivery: create a mailbox in hPanel -> Emails (e.g. no-reply@your-domain) and fill these in:
    'smtp_host' => '',            // smtp.hostinger.com
    'smtp_port' => 465,
    'smtp_user' => '',            // no-reply@your-domain.com
    'smtp_pass' => '',            // that mailbox's password
    'mail_from' => '',            // defaults to smtp_user, or no-reply@<site domain>
    'mail_from_name' => '',       // defaults to the site name

    // Minutes to wait for an SMS before auto-cancel + refund
    'order_ttl_minutes' => 20,
    'timezone' => 'Asia/Karachi',
];
