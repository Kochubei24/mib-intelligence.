# Vusan intelligence transfer

## Purpose

Reuse selected, verified engineering ideas from [Helltar/Vusan](https://github.com/Helltar/vusan) inside MIB's existing Node.js/JavaScript + Neon architecture. MIB remains the product, runtime, database owner, and Telegram integration. Vusan is a reference implementation, not a dependency or runtime.

The source was reviewed at Vusan commit `1ecdd33f71b2f82710edb94c58e774c1f06801aa` (2026-12-18). Its repository declares the MIT License, copyright (c) 2026 Helltar.

## Adopted in this PR

### Bounded, cursor-paginated group history reads

Reference design:
- `GroupLogRepository.page` uses a bounded page and continuation cursor rather than sending a full log at once.
- `LogCursor` makes continuation explicit and keeps the query tied to one chat.
- `GroupLogReader` treats transcript reading and keyword search as separate operations and renders each page under a bounded output budget.

MIB adaptation:
- Added the read-only `read_chat_history_page` agent tool in `src/agent-tools.js`.
- It reads only the already-authorized current chat from MIB's existing Neon `messages` table.
- The current Telegram request is an exclusive upper boundary. A continuation cursor must refer to an earlier message.
- Each page is capped at 10 messages; the default is 8. The tool fetches one extra row to determine whether more history exists, returns messages in chronological order, and supplies `next_before_message_id` for the next page.
- An optional author filter is applied inside the same chat-scoped SQL query.
- Existing message formatting caps each returned text at 500 characters; existing agent serialization also applies its 9,000-character result limit.
- Keyword search, adjacent-message context, selected-topic snapshot tools, and full-history topic analysis remain separate and unchanged.

This is an adaptation of the pagination pattern, not a port of Vusan's Kotlin/Exposed code. No Vusan dependency, database, storage layer, or network service is introduced. Only the page selected by MIB's own agent tool can be included in the Gemini request.

## Deliberately not adopted

- **Telegram runtime and SQLite/Exposed storage:** incompatible with MIB's existing webhook and Neon architecture; would also create an unnecessary second data store.
- **Daily/weekly/monthly diaries and autonomous initiative:** would trigger persistent processing of group transcripts beyond an explicit user request and introduce derived records with separate retention implications.
- **Conversation queues and admission policy:** Vusan queues later turns. MIB's existing busy behavior intentionally does not queue new requests while a turn is active, while it continues storing incoming messages.
- **Generic 20-entry memory:** MIB already has a richer participant-profile system with source distinctions, revisions, and Creator controls.
- **Tool-result compaction:** Vusan's implementation relies on a result shelf that retains the full payload behind a compact label. MIB does not currently have that storage contract; dropping results without it could erase evidence from an in-progress answer.
- **Kotlin/Gradle, Exposed, SQLite, TelegramBots, Regolith SDK, and Vusan-specific provider clients:** no new runtime or dependency tree is added.

## Data and operational boundaries

- No MIB messages are copied to Vusan or to its maintainers.
- No Neon schema, retention policy, credentials, webhook, Vercel configuration, or production runtime is changed by this feature.
- Gemini remains the only configured model provider. The normal model boundary remains task-specific context sent by MIB; the full database is not exported.
- The new tool is read-only and scopes every query to the active `chatId`; no caller-supplied chat identifier is accepted.

## License and attribution

Vusan: [MIT License](https://github.com/Helltar/vusan/blob/1ecdd33f71b2f82710edb94c58e774c1f06801aa/LICENSE), Copyright (c) 2026 Helltar.

This PR adapts the described pagination approach and does not copy Vusan source files or introduce its dependencies. If a later change copies or adapts substantial portions of Vusan source code, the MIT copyright and permission notice must accompany those portions.

## Validation

The automated test suite covers:
- chat and current-request isolation;
- bounded page size and chronological ordering;
- continuation from the previous page's cursor;
- detection of additional older messages;
- author filtering, including `@username` and username without `@`;
- rejection of a cursor at or after the current request;
- real PostgreSQL 16 integration coverage for multi-page traversal, chat isolation, the exclusive request boundary, page-size caps, empty results, and author filters; and
- an agent-loop test that consumes three real database-backed pages using the same 4-model-call / 3-tool-call budget used by MIB's chat path.

The PostgreSQL integration test runs only against the disposable PostgreSQL service in GitHub Actions, or an explicitly supplied `MIB_TEST_DATABASE_URL`; it does not use the production Neon URL. The agent loop is exercised with a deterministic test runner, not a live Gemini request. No live Neon, Gemini, or Telegram integration test is implied.
