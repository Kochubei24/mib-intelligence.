# MIB Intelligence

Telegram community assistant running as Vercel Functions with Neon PostgreSQL and Google Gemini.

## Architecture

- **Hosting:** Vercel Hobby, Node.js Functions.
- **Database:** Neon PostgreSQL, pooled connection in Frankfurt.
- **Function region:** Frankfurt (`fra1`), colocated with Neon.
- **AI provider:** Google Gemini 3.5 Flash-Lite.
- **Optional integrations:** LangSearch is disabled unless `LANGSEARCH_API_KEY` is configured.
- **Messaging:** Telegram webhook at `/webhook`.

Cloudflare Workers and D1 are not part of the target runtime architecture. The existing Cloudflare deployment remains active until the Telegram webhook is deliberately switched.

## Capabilities

- Natural-language conversation with a stable MIB identity.
- Creator recognition based only on the verified Telegram user ID.
- Protection of internal instructions and credentials.
- Optional model-directed public web search when LangSearch is configured.
- Fresh chat-scoped message history and activity statistics.

## Repository structure

- `src/index.js` — Telegram webhook and bot logic.
- `api/webhook.js` — Vercel Function adapter for Telegram updates.
- `api/health.js` — health endpoint, including a database connectivity check.
- `src/vercel-runtime.js` — reusable Neon connection and schema initialization.
- `src/postgres-db.js` — PostgreSQL adapter preserving the D1-compatible query interface.
- `migrations/001_postgres.sql` — PostgreSQL application schema.
- `src/ai-runtime.js` — Gemini inference and diagnostics.
- `src/identity.js` — creator identity verification.
- `src/intelligence-core.js` — reasoning and evidence principles.
- `src/output-guard.js` — outgoing disclosure guard.

## Vercel project configuration

Use the Vercel Hobby plan and set the production branch to `main` after the migration PR is merged.

Required Vercel Production environment variables:

- `DATABASE_URL` — Neon pooled PostgreSQL connection string.
- `DB_POOL_MAX=1`
- `TELEGRAM_BOT_TOKEN`
- `WEBHOOK_SECRET`
- `CREATOR_TELEGRAM_ID`
- `GEMINI_API_KEY`

Optional:

- `LANGSEARCH_API_KEY` — leave unset to keep public web search disabled.

Keep credentials in Vercel Environment Variables. Never commit them or paste them into chat. Redeploy after changing environment variables.

The root health endpoint `/` checks both the Vercel Function and its Neon database connection. The schema is initialized automatically on the first request.

## Fresh database migration — no conversation history

The new Neon database is intentionally initialized empty. We are **not** exporting or importing old chat history, user-message records, bot replies, or test conversations from Cloudflare D1.

The application schema still includes the tables needed for new conversations and runtime operation. The following persistent access lists are also intentionally empty on first startup:

- `authorized_users` — people allowed to use MIB in private chat.
- `authorized_chats` — groups where MIB is allowed to operate.

After Telegram is switched to Vercel, the creator can restore access directly in Telegram:

- In each MIB group, send `/authorize` to register that group.
- In the creator's private chat with MIB, send `/allow TELEGRAM_ID` for each person who should retain private-chat access.

Creator identity itself is not stored in D1; it is verified from `CREATOR_TELEGRAM_ID` in the Vercel environment.

## Telegram webhook cutover

The GitHub Actions workflows are manual:

1. Confirm the Vercel Production deployment is healthy and the Neon schema is initialized.
2. Run **Pause Telegram webhook for Vercel cutover**. It removes the existing webhook with `drop_pending_updates=false`, preserving Telegram's queued updates.
3. Run **Connect Telegram webhook to Vercel**. It checks the Vercel health endpoint before registering the webhook.
4. Restore the authorized groups and private users using `/authorize` and `/allow`.
5. Verify MIB responds in the intended private chat and group.

Keep the current Cloudflare Worker and D1 database intact as a rollback target until the Vercel bot is verified. No D1 export, SQL dump, JSON conversion, or historical data import is required.

## Commands

- `/stats` — activity over the last 24 hours (new conversations only).
- `/stats 6h`, `/stats 24h`, `/stats 7d`, `/stats 30d`.
- `/gemini_status` — creator-only Gemini API access and generation check.
- `/allow TELEGRAM_ID` — grant private-chat access.
- `/deny TELEGRAM_ID` — revoke private-chat access.
- `/authorize` — authorize the current group.
- `/revoke` — revoke the current group.
- `/users` and `/access` — list private users and authorized groups.
- `/help` — available examples.

The bot answers ordinary messages conversationally; commands are not required for general questions.

## Local checks

```bash
npm install
npm test
```
