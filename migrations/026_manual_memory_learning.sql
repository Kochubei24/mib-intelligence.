-- Disable automatic Gemini memory learning and release stale worker queues.
-- Keep participant profiles, topic summaries, source links, message history,
-- and the existing manual-review cursors intact.
UPDATE chat_personality_memory_state
SET needs_processing = FALSE,
    next_attempt_at = NULL,
    updated_at = NOW();

UPDATE chat_memory_state
SET needs_processing = FALSE,
    processing_token = NULL,
    processing_until = NULL,
    updated_at = NOW();
