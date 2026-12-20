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

## Remaining verification

- Run the complete GitHub Actions workflow against the updated PR head, including PostgreSQL-backed integration tests, dependency audit, build/smoke checks and live Gemini evaluation.
- Review test results and any new findings before marking the PR ready.
- Production login setup and deployment validation remain a later, separately approved release activity. No merge or Production deployment is authorized by this audit.
