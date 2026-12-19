ALTER TABLE chat_memory_state
  ADD COLUMN IF NOT EXISTS needs_processing BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_chat_memory_state_pending
  ON chat_memory_state (updated_at)
  WHERE needs_processing = TRUE;
