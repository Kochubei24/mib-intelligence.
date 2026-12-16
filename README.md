# MIB Intelligence

Telegram group activity collector built with Cloudflare Workers and D1.

## Features

- Stores group and supergroup messages, authors, timestamps, edits and content type.
- Maintains a separate, chat-scoped knowledge memory with creator review and clear pending/accepted/disputed/archive states.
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
- `/knowledge` — show the MIB knowledge memory (latest 12 entries).
- `/remember факт: ...` — add a pending knowledge entry (creator only); also supports `свидетельство:` and `версия:`.
- `/knowledge accept ID`, `/knowledge dispute ID`, `/knowledge archive ID` — review a memory entry (creator only).
- `/help`

## Knowledge memory

The Worker creates the `knowledge_entries` table and its index automatically when it receives a group message. The matching SQL is also included in `schema.sql` for fresh installations. New entries are pending by default and are not used in answers until the creator accepts them. Acceptance means the entry is approved as a shared community memory record; it does not independently prove an external claim to be objectively true. Accepted entries are scoped to their originating group, with the creator's private review inbox available as shared memory.

## Notes

Never commit bot tokens, webhook secrets, or other credentials. The Worker expects the D1 binding and both secrets to be configured before it can process webhook updates.
