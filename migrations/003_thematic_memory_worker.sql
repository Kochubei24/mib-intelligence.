-- Per-chat lease fields keep thematic memory workers from processing the same
-- conversation concurrently without holding a database transaction during Gemini calls.

ALTER TABLE chat_memory_state
  ADD COLUMN IF NOT EXISTS processing_token TEXT;

ALTER TABLE chat_memory_state
  ADD COLUMN IF NOT EXISTS processing_until TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_chat_memory_state_processing
  ON chat_memory_state (processing_until)
  WHERE processing_token IS NOT NULL;
