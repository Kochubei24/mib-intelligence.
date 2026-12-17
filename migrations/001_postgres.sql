-- PostgreSQL schema for MIB Intelligence on Google Cloud Run.
-- Telegram identifiers are BIGINT because chat IDs can exceed 32-bit integer range.

CREATE TABLE IF NOT EXISTS chats (
  chat_id BIGINT PRIMARY KEY,
  chat_type TEXT NOT NULL,
  title TEXT,
  username TEXT,
  first_seen_at TEXT NOT NULL DEFAULT (to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  updated_at TEXT NOT NULL DEFAULT (to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
);

CREATE TABLE IF NOT EXISTS users (
  user_id BIGINT PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  first_seen_at TEXT NOT NULL DEFAULT (to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  updated_at TEXT NOT NULL DEFAULT (to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
);

CREATE TABLE IF NOT EXISTS messages (
  message_id BIGINT NOT NULL,
  chat_id BIGINT NOT NULL REFERENCES chats(chat_id),
  user_id BIGINT REFERENCES users(user_id),
  message_date TEXT NOT NULL,
  edited_at TEXT,
  text TEXT,
  content_type TEXT NOT NULL DEFAULT 'text',
  reply_to_message_id BIGINT,
  is_edited SMALLINT NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_chat_date ON messages(chat_id, message_date);
CREATE INDEX IF NOT EXISTS idx_messages_user_date ON messages(user_id, message_date);

CREATE TABLE IF NOT EXISTS authorized_users (
  user_id BIGINT PRIMARY KEY,
  authorized_by BIGINT NOT NULL,
  authorized_at TEXT NOT NULL DEFAULT (to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
);

CREATE TABLE IF NOT EXISTS authorized_chats (
  chat_id BIGINT PRIMARY KEY,
  chat_type TEXT NOT NULL CHECK (chat_type IN ('group', 'supergroup')),
  title TEXT,
  authorized_by BIGINT NOT NULL,
  authorized_at TEXT NOT NULL DEFAULT (to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
);

CREATE TABLE IF NOT EXISTS bot_messages (
  chat_id BIGINT NOT NULL,
  message_id BIGINT NOT NULL,
  message_date TEXT NOT NULL,
  text TEXT NOT NULL,
  reply_to_message_id BIGINT,
  PRIMARY KEY (chat_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_bot_messages_chat_date ON bot_messages(chat_id, message_date);

CREATE TABLE IF NOT EXISTS mib_processing_lock (
  id BIGINT PRIMARY KEY CHECK (id = 1),
  token TEXT NOT NULL,
  lease_until BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS langsearch_control (
  id BIGINT PRIMARY KEY CHECK (id = 1),
  next_allowed_at BIGINT NOT NULL DEFAULT 0,
  lease_until BIGINT NOT NULL DEFAULT 0,
  blocked_until BIGINT NOT NULL DEFAULT 0,
  blocked_reason TEXT,
  usage_date TEXT,
  input_tokens BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0
);
