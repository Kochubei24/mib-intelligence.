# MIB Intelligence

Telegram community assistant running as Vercel Functions with Neon PostgreSQL and external AI providers.

## Architecture

- **Hosting:** Vercel Hobby, Node.js Functions with Fluid Compute.
- **Database:** Neon PostgreSQL, pooled connection in Frankfurt.
- **Function region:** Frankfurt (`fra1`), colocated with Neon.
- **AI provider:** Google Gemini (the current deployment is configured to use Gemini only).
- **Optional integrations:** Z.ai and LangSearch are disabled unless their respective API keys are configured.
- **Messaging:** Telegram webhook at `/webhook`.

Cloudflare Workers and D1 are not part of the target runtime architecture. Cloudflare D1 is used only for the one-time historical data export during migration.

## Capabilities

- Natural-language conversation with a stable MIB identity.
- Creator recognition based only on the verified Telegram user ID.
- Protection of internal instructions and credentials.
- Model-directed public web search when LangSearch is configured and current or verifiable information is needed.
- Chat-scoped message history, activity statistics and discussion summaries.

## Repository structure

- `src/index.js` — Telegram webhook and bot logic.
- `api/webhook.js` — Vercel Function adapter for Telegram updates.
- `api/health.js` — health endpoint, including a database connectivity check.
- `src/vercel-runtime.js` — reusable Neon connection and schema initialization.
- `src/postgres-db.js` — PostgreSQL adapter preserving the D1-compatible query interface.
- `migrations/001_postgres.sql` — PostgreSQL schema.
- `src/ai-runtime.js` — AI inference and provider diagnostics.
- `src/identity.js` — creator identity verification.
- `src/intelligence-core.js` — reasoning and evidence principles.
- `src/output-guard.js` — outgoing disclosure guard.
- `src/skills.js` — community statistics and summaries.
- `src/source-quality.js` — public search-result validation.
- `scripts/convert-d1-export.py` and `scripts/import-postgres-data.js` — one-time historical data migration.

## Vercel project configuration

Import the repository through the Vercel GitHub integration. Use the Hobby plan and set the production branch to `main`. The repository's `vercel.json` configures the Telegram Function for up to 300 seconds and the Frankfurt region (`fra1`).

Required environment variables:

- `DATABASE_URL` — Neon pooled PostgreSQL connection string.
- `DB_POOL_MAX` — set to `1` for the serverless connection pool.
- `TELEGRAM_BOT_TOKEN`
- `WEBHOOK_SECRET`
- `CREATOR_TELEGRAM_ID`
- `GEMINI_API_KEY`

Optional integrations (leave unset when not used):

- `ZAI_API_KEY` — enables the Z.ai provider.
- `LANGSEARCH_API_KEY` — enables model-directed public web search.

Keep all credentials in Vercel Environment Variables. Never commit them or paste them into chat. Redeploy after changing environment variables.

The root health endpoint `/` checks both the Vercel Function and its Neon database connection. Telegram receives updates at `/webhook`.

## Telegram webhook cutover

The GitHub Actions workflows are manual:

1. **Pause Telegram webhook for Vercel cutover** removes the existing webhook with `drop_pending_updates=false`, preserving Telegram's queued updates.
2. Export the existing D1 database, convert it to JSON, and import it into Neon.
3. Validate table row counts and test the Vercel health endpoint.
4. Set the GitHub repository variable `VERCEL_PROJECT_URL` to the production URL shown by Vercel.
5. Run **Connect Telegram webhook to Vercel**. It checks health before registering Telegram's webhook.

Do not pause the live webhook until the Vercel deployment is healthy and the initial data import is ready. Keep the current Cloudflare Worker deployed as a rollback target until the Vercel bot has been verified.

## One-time D1 to Neon data migration

The export contains private chat history. Keep the SQL and JSON files private and do not commit them.

1. Export D1 using the isolated Wrangler configuration:
   `npx wrangler --config migration/d1-export.wrangler.toml d1 export mib-intelligence-db --remote --output ./d1-export.sql --skip-confirmation`
2. Convert the SQL dump:
   `python3 scripts/convert-d1-export.py d1-export.sql --output d1-data.json`
3. Import into Neon using the pooled connection string:
   `DATABASE_URL='YOUR_NEON_CONNECTION_STRING' node scripts/import-postgres-data.js d1-data.json`

The importer creates the schema, imports the persistent application tables in a transaction, and is safe to re-run. Compare source and destination row counts before cutover. For the final sync, pause webhook delivery without dropping queued updates, wait for in-flight processing to finish, export D1 again, and repeat the import.

## Commands

- `/stats` — activity over the last 24 hours.
- `/stats 6h`, `/stats 24h`, `/stats 7d`, `/stats 30d`.
- `/stats YYYY-MM-DD YYYY-MM-DD` — inclusive UTC date range.
- `/gemini_status` — creator-only Gemini API access and generation check.
- `/zai_status` — creator-only Z.ai diagnostic (available only when Z.ai is configured).
- `/help` — available examples.

The bot answers ordinary messages conversationally; commands are not required for general questions.

## Local checks

```bash
npm install
npm test
```
