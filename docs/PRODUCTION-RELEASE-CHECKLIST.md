# MIB Control Center — Production release checklist

This checklist prepares the standalone Creator Control Center for release. It does not authorize merging the PR, deploying to Production, or switching the Telegram bot webhook.

## Verified Production configuration

- Vercel project: `mib-intelligence`, team `MIB` (`mib16`).
- Production domain: `https://mib-intelligence.vercel.app` (verified on the project).
- Vercel Authentication / SSO protection: **Preview only**. The Production alias remains reachable by Telegram; Preview deployments remain protected.
- Vercel Node.js runtime: **24.x**, matching `package.json` (`node 24.x`).
- Project deployment region: Frankfurt (`fra1`), matching the Neon region.
- Existing Production environment variable names confirmed without decrypting or displaying their values: `DATABASE_URL`, `DB_POOL_MAX`, `TELEGRAM_BOT_TOKEN`, `WEBHOOK_SECRET`, `CREATOR_TELEGRAM_ID`, `GEMINI_API_KEY`, and `CRON_SECRET`.
- Added the known Production-only `TELEGRAM_LOGIN_REDIRECT_URI=https://mib-intelligence.vercel.app/api/control/callback`.
- No Production deployment was created by this preparation.

## Telegram Login — one-time BotFather setup

In `@BotFather`, open the bot's Telegram Login / Login Widget configuration and register:

- Allowed origin: `https://mib-intelligence.vercel.app`
- Exact redirect URI: `https://mib-intelligence.vercel.app/api/control/callback`
- Signing algorithm: RS256 (Telegram's default).

After Telegram issues the website client credentials, add these as **Production-only, server-side, sensitive** Vercel environment variables:

- `TELEGRAM_LOGIN_CLIENT_ID`
- `TELEGRAM_LOGIN_CLIENT_SECRET`

The redirect URI is already configured separately. Never put the Client Secret in Git, browser code, Telegram messages, or chat with ChatGPT. Do not reuse the bot token as the Login Client Secret.

## Pre-merge checks

- [ ] Telegram Login origin and redirect URI registered in BotFather.
- [ ] Client ID and Client Secret added to Vercel Production as sensitive variables.
- [ ] Verify all three `TELEGRAM_LOGIN_*` Production variables exist; never reveal secret values.
- [ ] Confirm `DATABASE_URL`, `TELEGRAM_BOT_TOKEN`, `CREATOR_TELEGRAM_ID`, `GEMINI_API_KEY`, `WEBHOOK_SECRET`, `CRON_SECRET`, and `DB_POOL_MAX=1` are present in Production.
- [ ] Confirm Production database is the intended clean Neon database and no historical D1 archive is imported.
- [ ] Re-run GitHub Actions against the final PR head after any code changes.
- [ ] Review the final PR diff and migration order; confirm no Preview deployment was created.
- [ ] Confirm Production SSO remains Preview-only and Preview protection remains enabled.

## Separately approved release sequence

1. User reviews and explicitly approves merging PR #33 into `main`.
2. Merge the PR. Vercel may automatically build a Production deployment from `main`; do not trigger an additional manual deployment unless needed.
3. Inspect the resulting Production deployment and build logs; do not change the Telegram webhook yet.
4. Run clean-database/schema and public health checks. Verify the Control Center routes and Telegram Login callback configuration without exposing credentials.
5. User explicitly approves any Telegram webhook cutover. Keep the existing Cloudflare Worker and D1 intact as rollback until Vercel bot behavior is verified.
6. Only after explicit approval, perform the documented webhook cutover and verify the intended private chat and group.

## Current blockers

- Telegram BotFather registration has not yet been performed.
- The Telegram Login Client ID and Client Secret have not yet been issued or configured.
- No merge, Production deployment, or Telegram webhook cutover is authorized by this checklist.
