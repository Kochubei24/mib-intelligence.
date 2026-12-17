# MIB Intelligence

Telegram community assistant running on Node.js in Google Cloud Run, using PostgreSQL for persistent storage and external AI providers.

## Architecture

- **Hosting:** Google Cloud Run (Node.js container).
- **Database:** PostgreSQL, intended for Google Cloud SQL.
- **Primary AI provider:** Z.ai GLM-4.7-Flash.
- **Fallback AI provider:** Google Gemini.
- **Web search:** LangSearch.
- **Messaging:** Telegram webhook.

Cloudflare Workers, Workers AI, and D1 are not part of the target runtime architecture.

## Capabilities

- Natural-language conversation with a stable MIB identity.
- Creator recognition based only on the verified Telegram user ID.
- Local protection of internal instructions and credentials.
- Model-directed public web search when current or verifiable information is needed.
- Chat-scoped message history, activity statistics and discussion summaries.
- Provider fallback from Z.ai to Gemini.

## Repository structure

- `src/index.js` — Telegram webhook and bot logic.
- `src/cloud-run.js` — Node.js HTTP server adapter for Cloud Run.
- `src/postgres-db.js` — PostgreSQL adapter preserving the database interface used by the bot.
- `migrations/001_postgres.sql` — PostgreSQL schema.
- `src/ai-runtime.js` — Z.ai/Gemini inference, diagnostics and response normalization.
- `src/identity.js` — creator identity verification.
- `src/intelligence-core.js` — reasoning and evidence principles.
- `src/output-guard.js` — local outgoing disclosure guard.
- `src/skills.js` — deterministic handlers for community statistics and summaries.
- `src/source-quality.js` — validation and ranking of public search results.
- `Dockerfile` — production container image.

## Required runtime configuration

The Cloud Run service expects these environment variables or Secret Manager-backed values:

- `TELEGRAM_BOT_TOKEN`
- `WEBHOOK_SECRET`
- `CREATOR_TELEGRAM_ID`
- `LANGSEARCH_API_KEY`
- `ZAI_API_KEY`
- `GEMINI_API_KEY`
- `INSTANCE_CONNECTION_NAME` — Cloud SQL connection name in `project:region:instance` form.
- `DB_NAME`
- `DB_USER`
- `DB_PASS`

The database adapter connects through the Cloud SQL Unix socket when `INSTANCE_CONNECTION_NAME` is set. Do not place credentials in source control or model prompts.

## Deployment

The GitHub Actions workflow **Deploy MIB Intelligence to Google Cloud Run** is manual. It expects the following repository variables:

- `GCP_PROJECT_ID`
- `GCP_REGION`
- `GCP_ARTIFACT_REPOSITORY`
- `GCP_CLOUD_RUN_SERVICE`
- `GCP_CLOUD_SQL_INSTANCE`
- `GCP_DB_NAME`
- `GCP_DB_USER`

And these repository secrets for Workload Identity Federation:

- `GCP_WORKLOAD_IDENTITY_PROVIDER`
- `GCP_SERVICE_ACCOUNT`

The deploy workflow also expects the application credentials to exist in Google Secret Manager under the names referenced in `.github/workflows/deploy.yml`.

The **Connect Telegram webhook to Cloud Run** workflow is separate and manual. Run it only after the Cloud Run service is deployed and the `CLOUD_RUN_SERVICE_URL` repository variable points to the new service.

## Data migration status

The PostgreSQL schema and integration-tested database adapter are in place. Exporting the existing D1 records and importing them into Cloud SQL is a separate cutover task and must be completed before switching the Telegram webhook. The existing production bot should remain active until that migration and the Cloud Run smoke tests are complete.

## Telegram setup

The webhook endpoint is `/webhook`. Telegram must send the configured `WEBHOOK_SECRET` as its `secret_token`.

To collect ordinary group messages, disable privacy in BotFather and re-add the bot to the group, or make the bot an administrator.

## Commands

- `/stats` — activity over the last 24 hours.
- `/stats 6h`, `/stats 24h`, `/stats 7d`, `/stats 30d`.
- `/stats YYYY-MM-DD YYYY-MM-DD` — inclusive UTC date range.
- `/zai_status` — creator-only live Z.ai generation check.
- `/gemini_status` — creator-only Gemini API access and generation check.
- `/help` — available examples.

The bot answers ordinary messages conversationally; commands are not required for general questions.

## Local checks

```bash
npm install
npm test
docker build -t mib-intelligence .
```
