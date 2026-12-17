# MIB Intelligence

Telegram community assistant built with Cloudflare Workers, Workers AI, Gemini API and D1.

## Capabilities

- Natural-language conversation with a stable MIB identity.
- Creator recognition based only on the verified Telegram user ID.
- Private protection of internal instructions and implementation details.
- Model-directed public web search when current or verifiable information is needed.
- Chat-scoped message history, activity statistics and discussion summaries.
- Resilient AI inference: Gemini Flash primary, Cloudflare Workers AI fallback (120B, then 20B for transient failures).

## Repository files

- `schema.sql` — D1 schema for chat history and access control.
- `src/index.js` — Cloudflare Worker webhook and Telegram bot logic.
- `src/ai-runtime.js` — Gemini-first inference, Cloudflare fallback routing and response normalization.
- `src/identity.js` — creator identity verification.
- `src/intelligence-core.js` — shared reasoning and evidence principles.
- `src/skills.js` — limited deterministic handlers for community statistics and summaries.
- `src/source-quality.js` — validation and ranking of public search results.
- `wrangler.toml` — Worker and D1 binding configuration.

## Cloudflare setup

1. Create a D1 database and apply `schema.sql`.
2. Set the database ID in `wrangler.toml`.
3. Configure Worker secrets: `TELEGRAM_BOT_TOKEN`, `WEBHOOK_SECRET`, `CREATOR_TELEGRAM_ID`, and `LANGSEARCH_API_KEY`. Primary model secret: `GEMINI_API_KEY`.
4. Ensure the Worker has a D1 binding named `DB` and a Workers AI binding named `AI`.
5. Deploy the Worker.

## Telegram setup

Set the Telegram webhook to:

`https://YOUR-WORKER-SUBDOMAIN.workers.dev/webhook`

Use the same value as `WEBHOOK_SECRET` for Telegram's `secret_token` parameter.

To collect ordinary group messages, disable privacy in BotFather and re-add the bot to the group, or make the bot an administrator.

## Commands

- `/stats` — activity over the last 24 hours.
- `/stats 6h`, `/stats 24h`, `/stats 7d`, `/stats 30d`.
- `/stats YYYY-MM-DD YYYY-MM-DD` — inclusive UTC date range.
- `/help` — available examples.

The bot answers ordinary messages conversationally; commands are not required for general questions.

## Security

Never commit bot tokens, webhook secrets, API keys or other credentials. Secrets are read from the Worker environment and must not be included in model prompts.
