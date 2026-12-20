CREATE TABLE IF NOT EXISTS daily_learning_runs (
  learning_date DATE PRIMARY KEY,
  workflow_run_id TEXT,
  status TEXT NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'running', 'completed', 'partial', 'missed')),
  snapshot_at TIMESTAMPTZ,
  deadline_at TIMESTAMPTZ NOT NULL,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  last_error TEXT CHECK (last_error IS NULL OR char_length(last_error) <= 240),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS daily_learning_chat_snapshots (
  learning_date DATE NOT NULL REFERENCES daily_learning_runs(learning_date) ON DELETE CASCADE,
  chat_id BIGINT NOT NULL REFERENCES authorized_chats(chat_id) ON DELETE CASCADE,
  max_message_id BIGINT NOT NULL DEFAULT 0 CHECK (max_message_id >= 0),
  personality_complete BOOLEAN NOT NULL DEFAULT FALSE,
  thematic_complete BOOLEAN NOT NULL DEFAULT FALSE,
  personality_error TEXT,
  thematic_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (learning_date, chat_id)
);

CREATE INDEX IF NOT EXISTS idx_daily_learning_snapshot_pending
  ON daily_learning_chat_snapshots (learning_date, personality_complete, thematic_complete);
