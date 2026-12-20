# MIB Control Center — security audit

Audit scope: PR #33, branch `feat/mib-control-center-foundation`, with particular attention to Creator authentication, browser sessions, protected APIs, global settings, command reply templates, operational health data and community/profile scoping.

## Controls reviewed

- Telegram Login uses Authorization Code, PKCE (S256), a short-lived signed login transaction, state and nonce validation, a fixed Telegram issuer/JWKS source, RS256 signature verification, client audience validation and exact Creator Telegram ID matching.
- OIDC claim validation rejects mismatched `azp`, invalid `nbf`, expired tokens and inconsistent issue/expiry timestamps.
- The browser session is an HttpOnly, Secure, SameSite=Strict cookie. Its signature is verified server-side and every protected Control Center API checks the corresponding active Neon session record. Session records expire after eight hours and can be revoked.
- Mutating browser APIs require HTTPS same-origin requests and JSON input. Request bodies have bounded sizes. Responses containing private data use no-store cache headers.
- Protected routes verify the configured Creator identity; session-management and global-setting mutations are audited.
- Community, participant, profile-evidence, delivery and event-journal queries are constrained to communities that remain in `authorized_chats`. Blocked users and their opinions are excluded from the participant/profile view.
- Command reply templates are restricted to a predefined key/placeholder catalog, bounded length and a small balanced Telegram HTML allowlist. Dynamic values are escaped; invalid stored templates fall back to code-owned defaults. Audit records store the key and a digest, not the template text.
- Operational APIs return bounded metadata rather than message bodies, model answers, Telegram payloads or raw provider errors. Delivery retry/cancel behavior preserves FIFO and exposes the documented uncertainty/duplicate caveat.
- Global settings are an allowlist of two bounded integers. Retention, access rules, busy-lock and delivery semantics remain outside the configurable surface.
- Gemini and Telegram health checks do not return API secrets, bot tokens or webhook URLs to the browser.

## Changes made during this audit

1. Scoped all four security-dashboard queue counters (incoming updates, history jobs, notification jobs and personality-memory backlog) to currently authorized communities. Added a unit test for that query boundary.
2. Hardened Telegram OIDC validation to check `azp` whenever supplied, reject invalid/future `nbf`, and reject an expiry that is not later than issue time. Added positive and negative claim tests.
3. Removed the unused Telegram Mini App `initData` POST login path from `/api/control/session`. The standalone site continues to use OIDC; the session endpoint now supports only status (`GET`) and logout (`DELETE`). Added method-guard tests.
4. Added durable, versioned participant profile snapshots with a per-participant limit of 50. Manual edits are Creator-only, HTTPS same-origin, bounded, allowlisted by category, sensitive-category filtered, require a reason and use optimistic revision checks.
5. Profile corrections remain visibly attributed to the Creator and are protected from automatic model removal. A profile revision conflict during Gemini processing causes a retry instead of a stale overwrite.
6. Blocking a participant deletes their own revision history and removes their opinions from the current profiles, historical snapshots and revision summaries of other participants. The memory worker also rechecks blocked owners/opinion authors before committing a model result.

## Final verification

GitHub Actions workflow #881, attempt 8, completed successfully. Its Checkout step resolved the current PR branch to commit `ba1ac28adc3a4380b3f6e67261d308a03d40680b`.

- Application and PostgreSQL integration tests: **217 passed, 0 failed, 0 skipped**.
- Dependency audit: **0 advisories** across all dependencies and **0 advisories** across production dependencies; the moderate-or-higher audit threshold passed.
- Nitro/Vercel build and clean-database smoke checks passed, including the complete 24-migration sequence and the `participant_profile_revisions` table.
- Gemini API verification returned HTTP 200 from `gemini-3.5-flash-lite`.
- Both live synthetic personality evaluations passed: the longitudinal profile evaluation and the edge-case evaluation.

The PR remains open and in draft state. No merge or Production deployment was performed. The user confirmed the BotFather Origin/Redirect URI registration. Vercel metadata confirms all three `TELEGRAM_LOGIN_*` variables are Production-only; Client ID and Client Secret are marked Sensitive and were not decrypted. The code snapshot tested above is followed only by README/documentation changes at the current PR head. Runtime Telegram Login, clean-Neon-database and health checks remain post-deployment gates requiring separately approved merge/deployment.
