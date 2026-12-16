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


-- Curated, chat-scoped knowledge memory.
-- New entries remain pending until the creator reviews them.
CREATE TABLE IF NOT EXISTS knowledge_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('fact', 'testimony', 'claim')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'disputed', 'archived')),
  content TEXT NOT NULL,
  attribution TEXT,
  source_url TEXT,
  created_by INTEGER,
  reviewed_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  reviewed_at TEXT,
  embedding TEXT,
  importance INTEGER NOT NULL DEFAULT 3,
  confidence REAL,
  source_message_id INTEGER,
  origin TEXT NOT NULL DEFAULT 'manual',
  tags TEXT,
  last_accessed_at TEXT,
  access_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_knowledge_chat_status
  ON knowledge_entries(chat_id, status, created_at);

CREATE INDEX IF NOT EXISTS idx_knowledge_memory_retrieval
  ON knowledge_entries(chat_id, status, importance, id);

-- Individually authorized users who may chat with MIB in private messages.
CREATE TABLE IF NOT EXISTS authorized_users (
  user_id INTEGER PRIMARY KEY,
  authorized_by INTEGER NOT NULL,
  authorized_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
