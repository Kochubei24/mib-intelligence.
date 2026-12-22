# MIB Intelligence v2 — controlled release checklist

This document tracks the controlled path from the Agent Core Preview lab to a possible Production rollout. It is a release checklist, not permission to merge, deploy, modify Production, or change the Telegram webhook. Each irreversible or externally visible step requires the Creator's explicit approval.

## Current release snapshot

- Repository: `Kochubei24/mib-intelligence.`
- Working branch: `feat/agent-core-preview-lab`.
- Pull request: [#55 — Add isolated Preview lab for Agent Core testing](https://github.com/Kochubei24/mib-intelligence./pull/55).
- PR state at the latest check: **open, unmerged**, base branch `main`.
- Latest checked implementation commit: `58dce7b30905642b1cf8ea2a3fc7483e6c5012a3`.
- Latest CI for that implementation commit: [run #51115674187](https://github.com/Kochubei24/mib-intelligence./actions/runs/51115674187) — **409 tests passed, 0 failed**; full and production npm audits reported zero vulnerabilities; Nitro Vercel build, protected-route checks, and clean-database migration smoke tests passed.
- The CI run includes a real PostgreSQL pool-saturation test: a queued query times out, is removed from the queue, and the pool serves a subsequent query after the held connection is released.
- No Vercel Preview deployment exists for commit `58dce7b...`. The previously deployed lab snapshot `f7cb39e148bb3183acbbc4a0121b958195fd7be6` predates the latest infrastructure changes and is not validation of the current commit.
- No live Gemini A/B request has been run against the current commit. Agent Core research quality therefore remains an open release gate.
- PR #55 must stay open and unmerged during the Preview laboratory phase. The Creator has not approved a Production rollout or Telegram webhook cutover.

## Scope and isolation

PR #55 contains the Agent Core changes and an isolated verification lab. The lab:

- Uses a dedicated Preview deployment, a dedicated Neon branch (`mib-agent-lab-20261221`), and the Arc2 test group data.
- Invokes the real Agent Core, Gemini runtime, and typed read-only SQL research tools.
- Provides single-agent history, experimental multi-agent history, ordinary conversation, and selected-topic follow-up modes.
- Does not write test prompts or answers to the ordinary `messages` table.
- Does not call the Telegram Bot API, deliver Telegram messages, or use the Production Neon branch.
- Is protected by a Preview-only environment guard and a separate bearer secret. The Agent Lab must remain unavailable in Production.
- Has no reason to enable Vercel Cron handlers or the Telegram webhook in its protected Preview.

The current candidate benchmark suite and review guide are in `benchmarks/arc2-candidate-suite.json` and `benchmarks/arc2-review-guide.md`. These are candidate fixtures, not an approved gold benchmark. Do not promote them to the gold set without the Creator's explicit review and approval.

## Preview gates — still required

- [x] PR #55 exists, targets `main`, and remains open/unmerged.
- [x] CI passed on implementation commit `58dce7b30905642b1cf8ea2a3fc7483e6c5012a3`: 409/409 tests; no dependency audit findings; Nitro build and clean-database migration smoke tests passed.
- [x] Agent Lab routes are guarded by the exact Preview branch/environment checks; selected-topic mode supplies only selected-topic read tools.
- [x] Pool saturation and queued-query timeout/recovery are covered by a PostgreSQL integration test.
- [ ] Create a deliberate protected Preview deployment for the latest reviewed commit, only after explicit approval. Git auto-deploy is disabled for `feat/**`; do not assume a push creates a deployment.
- [ ] Reconfirm Preview SSO protection and verify only the health and Agent Lab routes are exposed; do not expose webhook, Control Center APIs, or maintenance routes in this lab deployment.
- [ ] Verify the Preview deployment is connected only to the dedicated Agent Lab Neon branch and its Preview-scoped Gemini configuration. Never read, copy, or print secret values.
- [ ] Run the current single-agent and multi-agent A/B suite against the isolated Arc2 dataset. Record provider requests, retries, tool/search counts, token usage, elapsed time, source coverage, and any HTTP 503 failures.
- [ ] Independently inspect source IDs, author attribution, exact quotations, chronology, entity separation, every requested checklist aspect, and disclosures of missing or thin evidence. A successful HTTP response or a complete-looking heading list is not sufficient.
- [ ] Exercise selected-topic follow-up and verify every source stays inside the selected analysis snapshot.
- [ ] Review partial-failure behavior: one researcher failing, both researchers failing, coordinator failure, truncation/continuation, deadline exhaustion, and cancellation. The result must disclose incomplete research rather than imply completeness.
- [ ] Review candidate benchmark results with the Creator. Keep candidate data separate from any approved gold benchmark.
- [ ] Record the final tested commit SHA and resulting Preview deployment ID/URL. A test on an earlier SHA does not satisfy this gate.

## Database migration plan

The branch adds migrations `030`–`033`. The clean-database CI smoke test verifies the ordered migration runner, but Production schema changes must still be checked against the actual Production database after an explicitly approved Production deployment.

| Migration | Purpose | Production handling |
| --- | --- | --- |
| `030_profile_evidence_reconciliation.sql` | Extends allowed profile-revision change sources for edits/removals of source messages. | Apply through the normal ordered migration runner when the approved release is deployed. |
| `031_participant_interaction_events.sql` | Creates the bounded, text-free directed-reply journal, its coverage boundary, indexes, and blocked-participant purge trigger. | Apply through the normal ordered migration runner when the approved release is deployed. Verify the journal start boundary and block-purge behavior. |
| `032_chat_scoped_memory_migration_cascades.sql` | Restores the required cascading foreign keys for chat-scoped profile revisions and daily-learning snapshots. | Apply through the normal ordered migration runner when the approved release is deployed. |
| `033_agent_lab_execution_leases.sql` | Stores owner-token leases used only by the isolated Agent Lab when Neon is accessed through a pooled endpoint. | **Preview-only. Must not run in Production.** |

Migration `033` is included in the migration manifest with `agentLabPreviewOnly: true`. The initializer enables it only when all three conditions are exact: `VERCEL_ENV=preview`, `VERCEL_GIT_COMMIT_REF=feat/agent-core-preview-lab`, and `AGENT_LAB_ENABLED=1`. The negative Production/wrong-branch tests are part of CI. Recheck this condition before release; do not copy the lab flag into Production.

The intended Production database is a clean Neon database. Historical Cloudflare D1 conversations and test messages are **not** imported. The old D1/Cloudflare system remains intact only as a rollback target during cutover.

## Production configuration baseline — reverify before release

Previous read-only metadata inspections reported:

- Vercel project `mib-intelligence`, team `MIB`, Production domain `https://mib-intelligence.vercel.app`, Node.js `24.x`, and Frankfurt region `fra1`.
- Vercel SSO/Deployment Protection scoped to **Preview only**; Preview deployments remain protected and the Production URL remains reachable by Telegram.
- Git auto-deployment disabled for both `main` and `feat/**`. A merge does **not** imply a Production deployment; deployment must be initiated deliberately.
- Production variable names previously observed: `DATABASE_URL`, `DB_POOL_MAX`, `TELEGRAM_BOT_TOKEN`, `WEBHOOK_SECRET`, `CREATOR_TELEGRAM_ID`, `GEMINI_API_KEY`, `CRON_SECRET`, and the three `TELEGRAM_LOGIN_*` variables.
- The previously configured Telegram Login redirect URI was `https://mib-intelligence.vercel.app/api/control/callback`; the Creator had confirmed registering the matching origin/redirect in `@BotFather`.

These are historical metadata observations, not a live assertion about the present configuration. Recheck names, scopes, region, protection, and effective non-secret settings immediately before an approved deployment. Never decrypt, reveal, log, or copy secret values. The Production pool should remain deliberately configured with `DB_POOL_MAX=1` unless measured capacity evidence and a separate reviewed change justify otherwise; the application defaults to one connection per Production instance.

## Production release gates — not yet authorized

- [ ] Complete the protected Preview A/B and source-quality review on the exact candidate commit.
- [ ] Review the complete PR #55 diff and current CI result; confirm no unrelated or unsafe changes entered the branch.
- [ ] Review migrations `030`–`032` for the intended clean Production schema and confirm migration `033` remains excluded.
- [ ] Recheck Vercel Project settings, Deployment Protection, auto-deploy behavior, environment-variable names/scopes, Node.js version, and region without reading secrets.
- [ ] Confirm the Production `DATABASE_URL` points to the intended clean Neon database and that no D1 archive import is planned.
- [ ] Creator explicitly approves merging PR #55.
- [ ] Creator separately approves a deliberate Production deployment. Git auto-deployment for `main` is disabled; do not assume a merge deploys automatically.
- [ ] After deployment, verify the exact Production commit and build logs, public health endpoint, database connectivity, applied migrations, and that migration `033` was not applied.
- [ ] Smoke-test Creator Control Center login/routes and required server-side configuration without exposing credentials.
- [ ] Verify the effective Production pool size and check database/Workflow/maintenance health without making test changes to real community data.
- [ ] Creator explicitly approves Telegram webhook cutover as a separate action.

## Controlled release sequence

1. Finish and approve Preview A/B testing on the exact candidate commit. Keep PR #55 open and unmerged until the Creator decides the candidate is ready.
2. Review the complete PR diff, test report, benchmark results, and Production migration plan.
3. Obtain explicit approval to merge PR #55. No merge is implied by passing CI or finishing the checklist.
4. Obtain separate explicit approval for a deliberate Production deployment. Because Git auto-deployment is disabled for `main`, do not assume the merge creates a deployment.
5. Verify the exact Production deployment and the resulting Neon schema. Migrations `030`–`032` should be applied in order; migration `033` must remain excluded.
6. Verify the health endpoint, Control Center authentication, Gemini configuration, scheduled maintenance, database connection behavior, and operational queues. Do not change the webhook during these checks.
7. Obtain a separate explicit approval for Telegram webhook cutover. Preserve Telegram's pending updates (`drop_pending_updates=false`) and keep the existing Cloudflare Worker and D1 untouched as rollback until Vercel behavior is verified.
8. Restore authorized groups with `/authorize` and private users with `/allow TELEGRAM_ID`, then verify the intended private chat and isolated community group.
9. Only after successful verification may the Creator decide when to retire the legacy rollback target.

## Rollback and non-negotiable boundaries

- Keep the existing Cloudflare Worker and D1 intact through the Vercel stabilization period.
- Do not import historical D1 messages into the clean Neon database.
- Do not switch the Telegram webhook as part of a merge or deployment.
- Do not run Agent Lab in Production, use the Production Neon branch for tests, or allow Agent Lab requests to call Telegram.
- Do not merge, deploy, alter Production environment variables/settings, or change the Telegram webhook without the Creator's explicit approval.
- Do not introduce paid infrastructure, card-required services, alternative AI providers, or unnecessary external search services.
