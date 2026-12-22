# MIB Intelligence

Telegram community assistant running on Vercel with the Nitro v3 Vercel preset, durable Vercel Workflows, Neon PostgreSQL, and Google Gemini.

## Architecture

- **Hosting:** Vercel Hobby, Nitro v3 Vercel preset, Node.js 24 runtime.
- **HTTP runtime:** Nitro-native Telegram POST handler at `/webhook`; the Workflow SDK is compiled into the same server bundle.
- **Durable processing:** Vercel Workflow SDK for resumable full-history analysis; a PostgreSQL response outbox also checkpoints synchronous Telegram webhook replies fragment by fragment.
- **Database:** Neon PostgreSQL, pooled connection in Frankfurt.
- **Function region:** Frankfurt (`fra1`), colocated with Neon.
- **AI provider:** Google Gemini 3.5 Flash-Lite only. Z.ai code is dormant and is never selected as an automatic fallback in MIB v1.
- **Agent runtime:** a bounded Gemini function-calling loop. The model can choose from typed, read-only tools; application code validates and executes each tool call, then returns its result to Gemini. Each request is limited to four model calls and three tool calls.
- **Public web search:** intentionally disabled in v1; no external search provider is configured.
- **Messaging:** Telegram webhook at `/webhook`.
- **Maintenance:** Vercel Schedules in `Europe/Kyiv`; cleanup runs every 6 hours and recovery every 15 minutes.

Cloudflare Workers and D1 are not part of the target runtime architecture. The existing Cloudflare deployment remains active until the Telegram webhook is deliberately switched.

## Agent Core Preview lab

PR #55 adds an isolated laboratory for validating the Agent Core before any Production rollout. It is deliberately separate from the normal Telegram runtime:

- The lab is available only on the exact `feat/agent-core-preview-lab` Vercel Preview branch when `AGENT_LAB_ENABLED=1`; it is protected by Preview access control and a separate bearer secret.
- The browser console is `/agent-lab.html`; its API is POST-only at `/api/agent-lab`. The Preview Nitro deployment exposes the health check and Agent Lab routes, not the Telegram webhook, Control Center APIs, or maintenance handlers.
- It uses a dedicated Neon branch and the isolated Arc2 test-group dataset. The lab calls the real Agent Core, Gemini runtime, and typed read-only history tools, but does not call the Telegram Bot API or write prompts/results to the ordinary `messages` table.
- Supported experiments include single-agent history research, two-researcher multi-agent research with coordinator synthesis, ordinary conversation, and follow-up within a selected historical-topic snapshot.
- Lab request budgets are intentionally different from live Telegram requests. Single-agent lab modes allow up to seven model calls; history mode allows up to seven evidence-tool calls, while other single-agent modes allow up to five. Multi-agent history uses one shared ceiling of 19 actual Gemini provider requests across the researchers, any bounded handoff, and coordinator, with at most two provider requests in flight. These experimental limits do not change the normal Telegram route, which explicitly retains its four-model-call / three-tool-call budget.
- The lab uses a branch-scoped Gemini model override. Production does not receive that Preview-only override or the Agent Lab execution-lease migration.

A successful CI build validates code and migration behavior, not live Gemini research quality. Agent Core A/B testing, source/author/quotation review, evidence-coverage review, and provider-reliability checks must be completed against a protected Preview deployment before the candidate can pass its release gates. PR #55 remains unmerged during this laboratory phase.

## Capabilities

- Natural-language conversation with a stable MIB identity.
- Agentic, read-only research of the current authorized group, including message search, adjacent-message context, and exact counts for explicitly matched message sets.
- Source-backed follow-up research for a selected history-analysis topic, restricted to the recorded message set of that analysis job.
- Creator recognition based only on the verified Telegram user ID.
- Protection of internal instructions and credentials.
- `/search` fails closed while public web search is disabled; MIB will not present model-only output as a fresh web search.
- Chat-scoped message history and activity statistics.
- Durable, resumable analysis of retained community history.
- Durable webhook-response delivery: persist the complete reply before sending, checkpoint each Telegram fragment, and resume only unsent fragments. A permanent Telegram rejection or exhausted delivery deadline moves the response to a blocked state without deleting its text or accepted-fragment checkpoints. The Creator can inspect, retry, or explicitly cancel the oldest blocked delivery; a blocked response remains at the head of the queue.
- Telegram group migration: update the chat ID and all group-scoped state atomically, including messages, statistics, thematic and participant memory, daily-learning snapshots, history-analysis state, and Control Center idempotency/audit records. Migrations wait for active Telegram tasks, history workflows, shared memory workers, and Creator manual sends. Independent destination data is never merged automatically; this includes durable task, profile, interaction, and audit metadata even when the destination has no `chats` row.
- Chat-history policy: ordinary conversation and `/search` requests/replies are stored in `messages`; other slash-command inputs and bot replies are excluded. Temporary Workflow state, update receipts, and delivery outbox fragments remain in service tables where required; completed response text is cleared immediately. Terminal task metadata and old receipts are pruned after seven days, while pending processing/delivery tasks and their receipts are retained for recovery.


## MIB Control Center

The standalone, Creator-only browser dashboard is served at `/control`. It is designed for desktop and mobile browsers and does not depend on Telegram Mini Apps.

- Browser sign-in uses Telegram OpenID Connect Authorization Code Flow with PKCE.
- The server validates the signed ID token, issuer, audience, subject, nonce, expiry, and Telegram user ID against `CREATOR_TELEGRAM_ID`.
- Browser sessions are stored and revocable in Neon. Every protected API verifies both the signed HttpOnly cookie and its active server-side session record; logout and Creator revocation invalidate the record immediately. Expired and revoked session records are pruned after 30 days by the existing six-hour maintenance job.
- The bot token and Telegram Login Client Secret stay server-side. The browser receives only a short-lived HttpOnly session cookie.
- The Communities module reads the live authorized-group list and exposes Creator-only per-group controls.
- The Users and Personality Memory modules provide a Creator-only participant directory per authorized community and profiles built only from messages received after MIB starts operating there. Profile and group-memory synthesis is manual and Creator-triggered; Gemini is not used for memory construction.
- The Operations and Delivery module reads live incoming-update, history-analysis, and failure-notification queues; it shows state counts, attempts, deadlines, delivery-part progress, and the global processing lock. The personality-memory panel identifies its Creator-triggered manual update mode rather than reporting an automatic backlog.
- The Operations module provides Creator-only retry/cancel actions for blocked Telegram response deliveries. A retry resumes at the first uncheckpointed fragment and requires explicit browser confirmation because Telegram may have accepted an unacknowledged fragment; cancellation discards only the remaining fragments.
- The «Реплики команд» module lets the Creator preview and edit 105 fixed service replies across `/start`, `/help`, `/whoami`, `/id`, `/authorize`, `/revoke`, `/allow`, `/deny`, `/users`, `/access`, `/block`, `/unblock`, `/blocked`, `/deliveries`, `/delivery_retry`, `/delivery_cancel`, `/chat_migrations`, and `/gemini_status`, plus usage/error replies and fixed report headings/empty states for `/ask`, `/search`, `/stats`, and `/summary`. It also covers generic technical-failure and timeout notices, plus background history-analysis failure notices, deadline handling, editable list rows and Gemini diagnostic detail formats, skill availability messages, history-analysis states, empty-report and malformed-answer messages, and the safety-filter notice (without changing the filter). Dynamic reports and queue contents remain data-driven. Server validation restricts placeholders and Telegram HTML; dynamic values are escaped, defaults remain available, and changes are audited without copying template text into the journal.
- A PostgreSQL-triggered operational journal records queue transitions, attempts, report-part delivery, and Creator actions without storing message text, request text, Gemini results, Telegram payloads, or raw errors. Journal rows are retained for 180 days and pruned by the existing six-hour cleanup job.
- The Security module shows current browser sessions and allows the Creator to revoke one session or all other sessions. It reports bounded health indicators for Neon, Gemini, Telegram webhook and background queues without returning API keys or the webhook URL.
- Two server-validated global settings are available: ordinary reply delay (0–15 seconds, default 7) and conversation context size (20–100 messages, default 50). Retention, access rules, busy-lock and delivery guarantees remain non-configurable invariants.
- History-analysis Workflow starts and failure notifications continue to use their existing automatic recovery paths; the Control Center does not bypass their deadlines or manually rerun them.
- Profile sections distinguish self-reports, interests, communication style, expressed values, observed behavior, cautious repeated-pattern assessments, and unverified third-party opinions with their authors.
- Available source messages are shown beside profile summaries; evidence removed by normal retention is identified as unavailable rather than fabricated.
- In group conversations, MIB can retrieve another participant’s saved profile by username or name. Ambiguous names require clarification; third-party opinions are hidden unless explicitly requested and remain attributed, unverified statements. When no profile is available, the agent falls back to searching that participant’s retained primary messages rather than treating the missing profile as proof that no history exists. This lookup is unavailable in selected historical-topic analysis, where the agent must stay within the selected message snapshot. Participant discovery uses both retained group messages and durable profile rows, so an older profile remains discoverable even after the person's source messages are removed by ordinary retention. Source IDs must still be checked against current message availability; missing sources are identified as unavailable, not reconstructed.
- For ordinary group conversations, MIB can inspect durable metadata-only records of explicit user-to-user Telegram replies and report directional counts with up to five early and five late examples. Reply metadata is recorded transactionally, remains available after ordinary message retention removes source text, and is reconciled when the source reply is edited or removed. The journal stores message/user IDs and timestamps, never message text; examples show text only while the original messages remain retained. Records are purged when either participant is blocked; unblocking does not recreate them. The journal begins when this feature is enabled and does not backfill older reply relationships. This is a narrow measure of direct Telegram replies, not a social-relationship score or evidence of friendship, conflict, or emotion. The tool is unavailable in historical-topic analysis to preserve snapshot boundaries.
- The Creator can correct or remove individual profile facts and unverified opinions with a required reason. Each change creates a durable profile revision with before/after details; MIB cannot automatically remove a Creator-corrected fact, and stale model work cannot overwrite a newer edit. The latest 50 revisions are retained per participant.
- When a stored source message is edited or removed, every affected current profile loses that evidence, recalculates confidence/trait eligibility, and records a dedicated revision in the same database transaction. Empty profile rows are retained as revision-sequence anchors so a later refresh cannot restart at an already-used revision number.
- Blocking a participant removes their own profile and revision history and purges their authored opinions from other participants' current profiles and retained revision snapshots/summaries.
- Automatic replies can be paused per group while incoming messages continue to be stored. This pause does not trigger or suspend memory synthesis.
- The Creator can send a manual message as MIB to a selected group even while automatic replies are paused. Manual message attempts are idempotency-protected and the resulting MIB message is saved in conversation history.
- Control actions are checked on the server, tied to the verified Creator Telegram ID, and recorded in an audit table. Raw manual message text is not copied into the audit log.
- Personality and group memory are refreshed only when the Creator explicitly requests it. The refresh is performed outside MIB's automatic request and maintenance workers; the bot continues storing messages and reading the latest saved memory. Historical archive import is not part of the Control Center.

The current roadmap is documented in [docs/CONTROL-CENTER-ROADMAP.md](docs/CONTROL-CENTER-ROADMAP.md), and the verified Production preparation steps are tracked in [docs/PRODUCTION-RELEASE-CHECKLIST.md](docs/PRODUCTION-RELEASE-CHECKLIST.md). Before enabling browser login, register the Production origin and exact callback URL in the Telegram Login settings through `@BotFather`, then configure `TELEGRAM_LOGIN_CLIENT_ID`, `TELEGRAM_LOGIN_CLIENT_SECRET`, and `TELEGRAM_LOGIN_REDIRECT_URI` as server-only Vercel environment variables. Do not configure these credentials in Git or browser code.

## Dependency security

The locked dependency tree pins minimatch 11.0.18 for all ranges `>=7.0.0` (the old `filelist`-scoped 5.1.9 stays unchanged). CI enforces `npm audit --audit-level=moderate`.

## Repository structure

- `nitro.config.ts` — Nitro routes, Vercel preset, and Workflow module registration.
- `server/webhook.js` — public Nitro-native Telegram webhook and Vercel `waitUntil` integration.
- `server/cleanup-history-jobs.js` — authenticated six-hour cleanup of expired Workflow artifacts, Telegram response tasks, and old update receipts.
- `server/recover-history-jobs.js` — authenticated 15-minute recovery of history-analysis Workflow starts, failure notifications, and abandoned Telegram response deliveries.
- `api/webhook.js` — legacy Node adapter retained as a fallback for `/api/webhook`.
- `api/health.js` — health endpoint, including a database connectivity check.
- `api/control/operations.js` — Creator-only operational queues, event journal, and guarded blocked-delivery controls.
- `src/operation-events.js` — bounded 180-day operational journal cleanup.
- `src/index.js` — Telegram command handling and bot logic.
- `src/vercel-runtime.js` — reusable Neon connection and schema initialization.
- `src/postgres-db.js` — PostgreSQL adapter and ordered migration runner.
- `migrations/` — versioned PostgreSQL application schema and durable processing state.
- `workflows/history-analysis.js` and `workflows/history-analysis-steps.js` — resumable full-history analysis and report delivery.
- `src/history-analysis-jobs.js` — durable job state, source snapshots, and cleanup.
- `src/telegram-update-receipts.js` — Telegram update deduplication and response-delivery receipts.
- `src/telegram-update-tasks.js` — durable webhook execution tasks, prepared response fragments, delivery leases, and per-fragment checkpoints.
- `src/telegram-update-recovery.js` — scheduled recovery of partially delivered webhook replies under the global processing lock.
- Recovery preserves Telegram update order: an expired later reply is not sent while an earlier request or prepared reply still owns the response slot.
- `src/ai-runtime.js` — AI inference, provider diagnostics, and Gemini function-call transcript handling.
- `src/agent-core.js` — bounded model/tool loop and per-request reasoning limits.
- `src/agent-tools.js` — typed, read-only research tools scoped to the active chat or selected history-analysis job.
- `src/identity.js` — creator identity verification.
- `src/intelligence-core.js` — reasoning and evidence principles.
- `src/output-guard.js` — outgoing disclosure guard.
- `scripts/nitro-smoke.mjs` — clean-database Nitro and scheduled-route smoke tests.

## Memory updates

Participant profiles and group-topic summaries are durable records in Neon. Incoming messages are stored normally, but they do not enqueue automatic Gemini memory work. The Creator explicitly requests a refresh in ChatGPT; ChatGPT reviews retained messages from the saved per-community cursors, writes source-linked profile and topic updates to Neon, and advances those cursors only after successful persistence. Gemini remains dedicated to MIB's user-facing conversations and user-initiated analysis commands.

The ordinary 25,000-message retention policy continues independently of memory cursors. A manual refresh can therefore use only messages still retained when it is requested. Existing profiles and topic records are not deleted when automatic learning is disabled.

## Vercel project configuration

Use the Vercel Hobby plan and set the production branch to `main` after the migration PR is merged.

Required Vercel Production environment variables:

- `DATABASE_URL` — Neon pooled PostgreSQL connection string.
- `DB_POOL_MAX=1`
- `TELEGRAM_BOT_TOKEN`
- `WEBHOOK_SECRET`
- `CREATOR_TELEGRAM_ID`
- `GEMINI_API_KEY`
- `CRON_SECRET` — at least 16 random characters; authenticates both scheduled maintenance routes.

Optional:

- No Z.ai or LangSearch API keys are required or used by MIB v1.

Configure `CRON_SECRET` in every environment where scheduled routes may run. Use separate random values for Preview and Production if both are enabled. Vercel sends it to path schedules as `Authorization: Bearer <CRON_SECRET>`; both routes return HTTP 401 when it is missing or incorrect.

Keep credentials in Vercel Environment Variables. Never commit them or paste them into chat. Redeploy after changing environment variables.

The root health endpoint `/` checks both the Vercel Function and its Neon database connection. The schema is initialized automatically on the first request.

### Scheduled maintenance

The static schedules in `vercel.json` are:

| Schedule | Route | Cadence |
| --- | --- | --- |
| `history-artifact-cleanup` | `/api/cron/cleanup-history-jobs` | Every 6 hours |
| `history-workflow-recovery` | `/api/cron/recover-history-jobs` | Every 15 minutes |

The recovery route also resumes abandoned webhook replies from their saved response fragments without re-running the command. Expired execution leases are marked terminal rather than replaying commands with uncertain side effects. Both schedules use `GET` and the `Europe/Kyiv` timezone.

Vercel Schedules is currently in public Beta and is available on Hobby. Hobby uses a 15-minute jitter window, so the 15-minute recovery schedule is the most frequent interval allowed and is not guaranteed to start at the exact cron minute. Hobby allows up to 100 static schedules per deployment and 5,000 scheduled/manual runs per team per billing period. These two schedules generate about 100 runs per day (roughly 3,000 per 30-day month), below that allowance. See the [Schedules limits](https://vercel.com/docs/schedules/limits) and [timing model](https://vercel.com/docs/schedules#schedules-and-cron-jobs).

Static schedules are deployed with the application and can run in Production, Preview, or custom environments. This repository intentionally disables automatic Vercel deployments for `feat/**` branches to preserve the Hobby Preview deployment allowance, so the current feature branch does not create a Preview schedule. Production schedules become available when this configuration is deployed to Production. Configure `CRON_SECRET` in each enabled environment; handlers reject requests with a missing or incorrect bearer token.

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

1. Before cutover, scope Vercel Authentication to **Preview only** (`ssoProtection.deploymentType: "preview"`). The current `all_except_custom_domains` scope also protects the default `.vercel.app` Production alias, so Telegram cannot reach the webhook without an interactive Vercel login. Preview-only protection keeps Preview deployments protected while allowing the Production domain to receive Telegram requests. Do not set `ssoProtection: null`, which makes all deployment URLs public. See [Vercel Deployment Protection](https://vercel.com/docs/deployment-protection).
2. Confirm the Vercel Production deployment is healthy and the Neon schema is initialized.
3. Run **Pause Telegram webhook for Vercel cutover**. It removes the existing webhook with `drop_pending_updates=false`, preserving Telegram's queued updates.
4. Run **Connect Telegram webhook to Vercel**. It checks that the Production health endpoint is publicly reachable before registering the webhook.
5. Restore the authorized groups and private users using `/authorize` and `/allow`.
6. Verify MIB responds in the intended private chat and group.

Keep the current Cloudflare Worker and D1 database intact as a rollback target until the Vercel bot is verified. No D1 export, SQL dump, JSON conversion, or historical data import is required.

## Commands

- `/search QUERY` — currently returns an explicit notice that public web search is disabled; the command and notice are stored in chat history.
- `/ask QUESTION` — durable analysis of retained community history; temporary processing state is cleared after delivery and neither the command nor report is stored in the `messages` history table.
- `/summary` — community summary.
- `/stats` — activity over the last 24 hours (new conversations only).
- `/stats 6h`, `/stats 24h`, `/stats 7d`, `/stats 30d`.
- `/gemini_status` — creator-only Gemini API access and generation check.
- `/deliveries` — list blocked Telegram responses.
- `/delivery_retry UPDATE_ID` — retry from the first unconfirmed fragment.
- `/delivery_cancel UPDATE_ID` — explicitly cancel a blocked response.
- `/chat_migrations` — list group migrations requiring attention.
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
