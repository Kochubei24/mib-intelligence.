CREATE TABLE mib_telegram_update_tasks (
  update_id BIGINT PRIMARY KEY REFERENCES mib_telegram_update_receipts(update_id) ON DELETE CASCADE,
  chat_id BIGINT NOT NULL,
  reply_to_message_id BIGINT,
  command_name TEXT,
  persist_history BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'processing'
    CHECK (status IN ('processing', 'prepared', 'delivering', 'completed', 'failed', 'ignored')),
  lease_token TEXT,
  lease_until TIMESTAMPTZ,
  attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count > 0),
  response_parts JSONB,
  next_part_index INTEGER NOT NULL DEFAULT 0 CHECK (next_part_index >= 0),
  telegram_message_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  CHECK (
    (status IN ('processing', 'prepared', 'delivering') AND lease_token IS NOT NULL AND lease_until IS NOT NULL)
    OR (status IN ('completed', 'failed', 'ignored') AND lease_token IS NULL AND lease_until IS NULL)
  ),
  CHECK (
    (status IN ('prepared', 'delivering') AND response_parts IS NOT NULL)
    OR (status IN ('processing', 'completed', 'failed', 'ignored') AND response_parts IS NULL)
  )
);

CREATE INDEX idx_mib_telegram_update_tasks_recovery
  ON mib_telegram_update_tasks (lease_until, updated_at)
  WHERE status IN ('prepared', 'delivering');
