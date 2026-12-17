PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS chats (
  chat_id INTEGER PRIMARY KEY,
  chat_type TEXT NOT NULL,
  title TEXT,
  username TEXT,
  first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS users (
  user_id INTEGER PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS messages (
  message_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  user_id INTEGER,
  message_date TEXT NOT NULL,
  edited_at TEXT,
  text TEXT,
  content_type TEXT NOT NULL DEFAULT 'text',
  reply_to_message_id INTEGER,
  is_edited INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, message_id),
  FOREIGN KEY (chat_id) REFERENCES chats(chat_id),
  FOREIGN KEY (user_id) REFERENCES users(user_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_chat_date ON messages(chat_id, message_date);
CREATE INDEX IF NOT EXISTS idx_messages_user_date ON messages(user_id, message_date);


-- Individually authorized users who may chat with MIB in private messages.
CREATE TABLE IF NOT EXISTS authorized_users (
  user_id INTEGER PRIMARY KEY,
  authorized_by INTEGER NOT NULL,
  authorized_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
