-- Unify human and MIB text history; retain only text and media captions.
-- Media payloads, file identifiers, and media-only messages are intentionally not stored.

ALTER TABLE messages RENAME TO messages_legacy_001;
ALTER TABLE bot_messages RENAME TO bot_messages_legacy_001;

CREATE TABLE messages (
  chat_id BIGINT NOT NULL REFERENCES chats(chat_id) ON DELETE CASCADE,
  message_id BIGINT NOT NULL,
  user_id BIGINT REFERENCES users(user_id) ON DELETE SET NULL,
  sender_type TEXT NOT NULL CHECK (sender_type IN ('user', 'bot')),
  message_date TIMESTAMPTZ NOT NULL,
  edited_at TIMESTAMPTZ,
  text TEXT NOT NULL CHECK (btrim(text) <> ''),
  content_kind TEXT NOT NULL CHECK (content_kind IN ('text', 'caption')),
  reply_to_message_id BIGINT,
  is_edited BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chat_id, message_id)
);

-- Import only actual text and captions. Old slash commands are intentionally
-- excluded from the conversational history.
INSERT INTO messages (
  chat_id, message_id, user_id, sender_type, message_date, edited_at,
  text, content_kind, reply_to_message_id, is_edited
)
SELECT
  chat_id,
  message_id,
  user_id,
  'user',
  message_date::timestamptz,
  edited_at::timestamptz,
  text,
  CASE WHEN COALESCE(to_jsonb(messages_legacy_001)->>'content_type', 'text') = 'text' THEN 'text' ELSE 'caption' END,
  reply_to_message_id,
  (COALESCE(to_jsonb(messages_legacy_001)->>'is_edited', '0') IN ('1', 'true', 't', 'yes'))
FROM messages_legacy_001
WHERE text IS NOT NULL
  AND btrim(text) <> ''
  AND text !~ '^[[:space:]]*/';

-- Private Creator conversations were not represented in chats by the old
-- group-only message writer. Create placeholders for bot-only chats before
-- copying bot replies; group chats already have their metadata row.
INSERT INTO chats (chat_id, chat_type, title, username)
SELECT DISTINCT
  legacy.chat_id,
  CASE WHEN authorized.chat_id IS NOT NULL THEN authorized.chat_type ELSE 'private' END,
  authorized.title,
  NULL
FROM bot_messages_legacy_001 AS legacy
LEFT JOIN chats AS known ON known.chat_id = legacy.chat_id
LEFT JOIN authorized_chats AS authorized ON authorized.chat_id = legacy.chat_id
WHERE known.chat_id IS NULL
ON CONFLICT (chat_id) DO NOTHING;

-- MIB replies join the same history and consume the same per-chat retention cap.
INSERT INTO messages (
  chat_id, message_id, user_id, sender_type, message_date,
  text, content_kind, reply_to_message_id
)
SELECT
  chat_id,
  message_id,
  NULL,
  'bot',
  message_date::timestamptz,
  text,
  'text',
  reply_to_message_id
FROM bot_messages_legacy_001
WHERE text IS NOT NULL
  AND btrim(text) <> ''
ON CONFLICT (chat_id, message_id) DO NOTHING;

CREATE INDEX idx_messages_chat_date_v2
  ON messages (chat_id, message_date DESC, message_id DESC);
CREATE INDEX idx_messages_chat_user_date_v2
  ON messages (chat_id, user_id, message_date DESC)
  WHERE sender_type = 'user';
CREATE INDEX idx_messages_chat_sender_date_v2
  ON messages (chat_id, sender_type, message_date DESC);

-- Cumulative analytics are independent of message retention.
CREATE TABLE chat_daily_stats (
  chat_id BIGINT NOT NULL REFERENCES chats(chat_id) ON DELETE CASCADE,
  stat_date DATE NOT NULL,
  total_messages BIGINT NOT NULL DEFAULT 0,
  text_messages BIGINT NOT NULL DEFAULT 0,
  caption_messages BIGINT NOT NULL DEFAULT 0,
  unique_users INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chat_id, stat_date)
);

CREATE TABLE user_daily_stats (
  chat_id BIGINT NOT NULL REFERENCES chats(chat_id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  stat_date DATE NOT NULL,
  total_messages BIGINT NOT NULL DEFAULT 0,
  text_messages BIGINT NOT NULL DEFAULT 0,
  caption_messages BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chat_id, user_id, stat_date)
);

-- Seed statistics from the history available at migration time.
-- Messages already removed before this migration cannot be reconstructed.
INSERT INTO chat_daily_stats (
  chat_id, stat_date, total_messages, text_messages, caption_messages, unique_users
)
SELECT
  chat_id,
  (message_date AT TIME ZONE 'UTC')::date,
  COUNT(*),
  COUNT(*) FILTER (WHERE content_kind = 'text'),
  COUNT(*) FILTER (WHERE content_kind = 'caption'),
  COUNT(DISTINCT user_id)::integer
FROM messages
WHERE sender_type = 'user' AND user_id IS NOT NULL
GROUP BY chat_id, (message_date AT TIME ZONE 'UTC')::date;

INSERT INTO user_daily_stats (
  chat_id, user_id, stat_date, total_messages, text_messages, caption_messages
)
SELECT
  chat_id,
  user_id,
  (message_date AT TIME ZONE 'UTC')::date,
  COUNT(*),
  COUNT(*) FILTER (WHERE content_kind = 'text'),
  COUNT(*) FILTER (WHERE content_kind = 'caption')
FROM messages
WHERE sender_type = 'user' AND user_id IS NOT NULL
GROUP BY chat_id, user_id, (message_date AT TIME ZONE 'UTC')::date;

CREATE INDEX idx_chat_daily_stats_date
  ON chat_daily_stats (stat_date DESC, chat_id);
CREATE INDEX idx_user_daily_stats_leaderboard
  ON user_daily_stats (chat_id, stat_date DESC, total_messages DESC, user_id);

-- Thematic memory is tied to the lifetime of its source messages.
CREATE TABLE memory_topics (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  chat_id BIGINT NOT NULL REFERENCES chats(chat_id) ON DELETE CASCADE,
  topic_key TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'active', 'stale')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (chat_id, topic_key),
  UNIQUE (chat_id, id)
);

CREATE TABLE memory_topic_messages (
  chat_id BIGINT NOT NULL,
  topic_id BIGINT NOT NULL,
  message_id BIGINT NOT NULL,
  relevance REAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chat_id, topic_id, message_id),
  FOREIGN KEY (chat_id, topic_id)
    REFERENCES memory_topics(chat_id, id) ON DELETE CASCADE,
  FOREIGN KEY (chat_id, message_id)
    REFERENCES messages(chat_id, message_id) ON DELETE CASCADE
);

CREATE TABLE chat_memory_state (
  chat_id BIGINT PRIMARY KEY REFERENCES chats(chat_id) ON DELETE CASCADE,
  last_processed_message_id BIGINT,
  needs_rebuild BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_memory_topics_status
  ON memory_topics (chat_id, status);
CREATE INDEX idx_memory_topic_messages_source
  ON memory_topic_messages (chat_id, message_id);

-- This table was previously created dynamically by application code.
CREATE TABLE IF NOT EXISTS blocked_users (
  user_id BIGINT PRIMARY KEY,
  blocked_by BIGINT NOT NULL,
  blocked_at TEXT NOT NULL DEFAULT (to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
);

-- Keep the newest 25,000 text-bearing messages per chat after migration.
-- Analytics were seeded first and are intentionally not reduced by this trim.
WITH ranked AS (
  SELECT
    chat_id,
    message_id,
    ROW_NUMBER() OVER (
      PARTITION BY chat_id
      ORDER BY message_date DESC, message_id DESC
    ) AS position
  FROM messages
)
DELETE FROM messages AS stored
USING ranked
WHERE stored.chat_id = ranked.chat_id
  AND stored.message_id = ranked.message_id
  AND ranked.position > 25000;

DROP TABLE messages_legacy_001;
DROP TABLE bot_messages_legacy_001;
