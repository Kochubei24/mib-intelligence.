# MIB Control Center — Production release checklist

This checklist prepares the standalone Creator Control Center for release. It does not authorize merging the PR, deploying to Production, or switching the Telegram bot webhook.

## Verified Production configuration

- Vercel project: `mib-intelligence`, team `MIB` (`mib16`).
- Production domain: `https://mib-intelligence.vercel.app` (verified on the project).
- Vercel Authentication / SSO protection: **Preview only**. The Production alias remains reachable by Telegram; Preview deployments remain protected.
- Vercel Node.js runtime: **24.x**, matching `package.json` (`node 24.x`).
- Project deployment region: Frankfurt (`fra1`), matching the Neon region.
- Existing Production environment variable names confirmed without decrypting or displaying their values: `DATABASE_URL`, `DB_POOL_MAX`, `TELEGRAM_BOT_TOKEN`, `WEBHOOK_SECRET`, `CREATOR_TELEGRAM_ID`, `GEMINI_API_KEY`, and `CRON_SECRET`.
- Production-only `TELEGRAM_LOGIN_REDIRECT_URI=https://mib-intelligence.vercel.app/api/control/callback` is present.
- `TELEGRAM_LOGIN_CLIENT_ID` and `TELEGRAM_LOGIN_CLIENT_SECRET` are present in Production with Vercel type **Sensitive**; their values were not decrypted or displayed.
- The user confirmed that the matching Origin and Redirect URI were registered in `@BotFather`.
- No Production deployment was created by this preparation.

## Telegram Login — setup completed

The user confirmed registering the following values in `@BotFather`:

- Allowed origin: `https://mib-intelligence.vercel.app`
- Exact redirect URI: `https://mib-intelligence.vercel.app/api/control/callback`
- Signing algorithm: RS256.

All three corresponding `TELEGRAM_LOGIN_*` variables are present in Vercel Production. The Client ID and Client Secret are marked **Sensitive**; their values are never read or displayed. Never put the Client Secret in Git, browser code, Telegram messages, or chat with ChatGPT. Do not reuse the bot token as the Login Client Secret.

## Pre-merge checks

- [x] Telegram Login origin and redirect URI registration confirmed by the user.
- [x] Client ID and Client Secret added to Vercel Production as sensitive variables.
- [x] All three `TELEGRAM_LOGIN_*` variables verified in Production metadata without reading their values.
- [x] Required Production variable names (`DATABASE_URL`, `DB_POOL_MAX`, `TELEGRAM_BOT_TOKEN`, `CREATOR_TELEGRAM_ID`, `GEMINI_API_KEY`, `WEBHOOK_SECRET`, and `CRON_SECRET`) verified. The sensitive `DB_POOL_MAX` value was not decrypted; confirm its effective value is `1` during the post-deployment configuration smoke test.
- [ ] Confirm the Production database is the intended clean Neon database and no historical D1 archive is imported; this requires runtime/deployment validation.
- [x] GitHub Actions passed for the code snapshot at `ba1ac28adc3a4380b3f6e67261d308a03d40680b` (217 passed, 0 failed, 0 skipped). The current PR head `4744d6d85a6442bac4022cfc61c1658454b9219` differs from that tested snapshot only in README and documentation files; no code changes followed the tested snapshot.
- [x] Reviewed the PR file/migration set; migrations 020–024 are included in the clean-database migration smoke test.
- [x] Production SSO remains Preview-only; the Preview protection setting remains enabled.
- [ ] Complete the post-deployment health, schema, and Telegram Login smoke tests after an explicitly approved merge/deployment.

## Separately approved release sequence

1. User reviews and explicitly approves merging PR #33 into `main`.
2. Merge the PR. Vercel may automatically build a Production deployment from `main`; do not trigger an additional manual deployment unless needed.
3. Inspect the resulting Production deployment and build logs; do not change the Telegram webhook yet.
4. Run clean-database/schema and public health checks. Verify the Control Center routes and Telegram Login callback configuration without exposing credentials.
5. User explicitly approves any Telegram webhook cutover. Keep the existing Cloudflare Worker and D1 intact as rollback until Vercel bot behavior is verified.
6. Only after explicit approval, perform the documented webhook cutover and verify the intended private chat and group.

## Remaining release gates

- Explicit user approval to merge PR #33. The PR remains open and in Draft state.
- After merge, inspect the automatically created Production deployment, run schema/health/Telegram Login smoke tests, and verify `DB_POOL_MAX=1` and the intended clean Neon database.
- Explicit user approval for any Telegram webhook cutover. Keep the legacy Cloudflare Worker and D1 intact until Vercel behavior is verified.
- No merge, Production deployment, or Telegram webhook cutover has been performed or is authorized by this checklist.
