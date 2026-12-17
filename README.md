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

Google Cloud project, database, service-account, Workload Identity Federation, and Secret Manager setup: [docs/google-cloud-setup.md](docs/google-cloud-setup.md).

The GitHub Actions workflow **Deploy MIB Intelligence to Google Cloud Run** is manual. It expects the following repository variables:

- `GCP_PROJECT_ID`
- `GCP_REGION`
- `GCP_ARTIFACT_REPOSITORY`
- `GCP_CLOUD_RUN_SERVICE`
- `GCP_CLOUD_SQL_INSTANCE`
- `GCP_DB_NAME`
- `GCP_DB_USER`
- `GCP_RUNTIME_SERVICE_ACCOUNT` — runtime identity with Secret Manager access and Cloud SQL Client permissions

And these repository secrets for Workload Identity Federation:

- `GCP_WORKLOAD_IDENTITY_PROVIDER`
- `GCP_SERVICE_ACCOUNT`

The deploy workflow also expects the application credentials to exist in Google Secret Manager under the names referenced in `.github/workflows/deploy.yml`.

The deployment service account needs `roles/run.admin`, `roles/artifactregistry.writer`, `roles/serviceusage.serviceUsageConsumer`, `roles/iam.serviceAccountUser` on the runtime identity, and `roles/secretmanager.secretVersionAdder` on the six application secrets. The runtime service account needs `roles/cloudsql.client` and `roles/secretmanager.secretAccessor` on the seven runtime secrets. Use Workload Identity Federation for GitHub Actions rather than a long-lived service-account key.

The **Pause Telegram webhook for Cloud Run cutover** workflow temporarily stops webhook delivery without discarding Telegram's queued updates. Use it only after Cloud Run is deployed, healthy, and its database has been seeded. After pausing, wait for any in-flight processing to finish, perform one final D1 export and PostgreSQL import, and then run **Connect Telegram webhook to Cloud Run**. That workflow checks the Cloud Run health endpoint before changing Telegram's webhook. Pending Telegram updates are preserved because the pause explicitly uses `drop_pending_updates=false`.

## Data migration status

The PostgreSQL schema, integration-tested adapter, and one-time data migration utilities are included. The export is a local operation; the application itself does not use Cloudflare at runtime.

1. Export the existing D1 database using the isolated migration config:
   `npx wrangler --config migration/d1-export.wrangler.toml d1 export mib-intelligence-db --remote --output ./d1-export.sql --skip-confirmation`
2. Convert the SQL dump to JSON:
   `python3 scripts/convert-d1-export.py d1-export.sql --output d1-data.json`
3. Start the Cloud SQL Auth Proxy for the target instance:
   `cloud-sql-proxy PROJECT:REGION:INSTANCE --port 5432`
4. In another terminal, import the data into the already-created PostgreSQL database:
   `DB_HOST=127.0.0.1 DB_PORT=5432 DB_NAME=YOUR_DB DB_USER=YOUR_USER DB_PASS=YOUR_PASSWORD node scripts/import-postgres-data.js d1-data.json`

The JSON and SQL exports contain private chat history and are ignored by Git. Keep them local and delete them after validating the import. The importer is transactional and safe to re-run; it upserts the persistent application tables. Compare source and destination row counts before switching the Telegram webhook. The existing Cloudflare-hosted bot remains the live endpoint only until the cutover. To avoid losing messages between the initial export and webhook switch, perform a final export/import while Telegram webhook delivery is paused. The pause workflow preserves pending updates; do not leave the bot paused longer than necessary.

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
