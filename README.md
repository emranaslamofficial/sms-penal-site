# SMS Panel: virtual number reseller site (SMSBower API)

Users sign up, add balance, buy a temporary number for any service and country, and get the SMS code live on screen.
Numbers come from SMSBower; your profit margin is added automatically.

## Run locally

```powershell
npm install
copy .env.example .env   # then edit .env
npm start
```

Open http://localhost:3000. With no `SMSBOWER_API_KEY` set, the site runs in **mock mode**: numbers are fake and a code
"arrives" after ~15 seconds, so you can test everything for free.

Admin login = `ADMIN_EMAIL` / `ADMIN_PASSWORD` from `.env` (created on first start). Admin panel: `/admin`.

## Go live

1. Put your SMSBower API key in `.env` → `SMSBOWER_API_KEY=...`, then restart.
2. Top up your SMSBower balance (that is where numbers are paid from).
3. In **Admin → Settings**, set the currency, USD rate, margin % and your payment details.
4. Host on a VPS behind Nginx + HTTPS, set `TRUST_PROXY=1` and `SECURE_COOKIES=1`.
5. In your SMSBower profile, set the webhook URL to
   `https://YOUR-DOMAIN/api/webhook/smsbower?token=<WEBHOOK_SECRET>` (optional: codes are also fetched by polling every 5s).

## How money flows

| Step | What happens |
|---|---|
| Deposit | User pays you (JazzCash/Easypaisa/etc.) and submits the transaction ID. Admin checks it and clicks **Approve**, which adds the balance. |
| Buy | Price = SMSBower cost × (1 + margin%) × USD rate. Balance is deducted first, then the number is bought with `maxPrice` = the quoted cost, so you never pay more than you charged for. |
| Buy fails | Money is refunded instantly. |
| No SMS | User can cancel after 2 min, or the number auto-cancels after `ORDER_TTL_MINUTES` (default 20). Refund is automatic. |
| Code received | User can ask for another code (free) or **Finish**. Unfinished orders auto-complete when they expire. |

Every balance change is written to the `transactions` ledger, and refunds/deposit approvals can never be paid twice.

## Files

- `src/smsbower.js`: SMSBower API client (and mock)
- `src/orders.js`: buy / cancel / refund logic and the background status poller
- `src/catalog.js`: cached services, countries and prices with margin
- `src/server.js`: all HTTP routes (user, admin, webhook)
- `src/db.js`: SQLite schema (`data/app.db`), settings
- `public/`: login page, user dashboard (`app.html`) and admin panel (`admin.html`)

## Next steps

- Automatic payment gateway (e.g. crypto via SMSBower-style wallet, or a local PSP) instead of manual approval
- Email verification and password reset
- Daily backup of `data/app.db`
