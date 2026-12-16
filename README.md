# MIB Intelligence

Telegram group activity collector built with Cloudflare Workers and D1.

## Features

- Stores group and supergroup messages, authors, timestamps, edits and content type.
- Tracks message counts and active authors.
- Provides activity summaries for 6h, 24h, 7d, 30d and custom date ranges.
- Uses a Telegram webhook secret and Cloudflare secrets for credentials.

## Repository files

- `schema.sql` — D1 database schema.
- `src/index.js` — Cloudflare Worker webhook and Telegram bot logic.
- `wrangler.toml` — Worker and D1 binding configuration.
- `.gitignore` — local secret and build-file exclusions.

## Cloudflare setup

1. Create a D1 database named `mib-intelligence-db`.
2. Open the database's SQL console and execute the contents of `schema.sql`.
3. Copy the D1 database ID into `wrangler.toml`, replacing `REPLACE_WITH_D1_DATABASE_ID`.
4. In the Worker settings, add these secrets:
   - `TELEGRAM_BOT_TOKEN` — token from BotFather.
   - `WEBHOOK_SECRET` — a random secret string (1–256 characters; use letters, numbers, underscores or hyphens).
5. Make sure the Worker has a D1 binding named `DB` pointing to `mib-intelligence-db`.
6. Deploy the Worker.

## Telegram setup

Set the webhook URL to:

`https://YOUR-WORKER-SUBDOMAIN.workers.dev/webhook`

Use the same value as `WEBHOOK_SECRET` for Telegram's `secret_token` parameter when calling Bot API `setWebhook`.

To collect ordinary group messages, use BotFather's `/setprivacy` → `Disable`, then remove and add the bot to the group again. Alternatively, make the bot an administrator in the group.

## Bot commands

- `/stats` — last 24 hours
- `/stats 6h`
- `/stats 24h`
- `/stats 7d`
- `/stats 30d`
- `/stats YYYY-MM-DD YYYY-MM-DD` — inclusive UTC date range
- `/help`

## Notes

Never commit bot tokens, webhook secrets, or other credentials. The Worker expects the D1 binding and both secrets to be configured before it can process webhook updates.
