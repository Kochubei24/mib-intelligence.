-- Long-lived participant profiles are independent from retained message history.
-- Only synthesized profile facts and opaque source message identifiers are stored here.

CREATE TABLE IF NOT EXISTS participant_profiles (
  chat_id BIGINT NOT NULL REFERENCES chats(chat_id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  profile JSONB NOT NULL DEFAULT
    '{"self_reported":[],"interests":[],"communication_style":[],"values":[],"observed_behaviors":[],"personality_traits":[],"third_party_opinions":[]}'::jsonb,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  analyzed_through_message_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chat_id, user_id)
);

CREATE TABLE IF NOT EXISTS chat_personality_memory_state (
  chat_id BIGINT PRIMARY KEY REFERENCES chats(chat_id) ON DELETE CASCADE,
  last_processed_message_id BIGINT,
  next_attempt_at TIMESTAMPTZ,
  needs_processing BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_personality_memory_pending
  ON chat_personality_memory_state (updated_at)
  WHERE needs_processing = TRUE;

CREATE INDEX IF NOT EXISTS idx_participant_profiles_updated
  ON participant_profiles (chat_id, updated_at DESC);

-- Backfill all group history that still exists after the existing retention migration.
INSERT INTO chat_personality_memory_state (chat_id, last_processed_message_id, needs_processing, updated_at)
SELECT chat.chat_id, NULL, TRUE, NOW()
FROM chats AS chat
WHERE chat.chat_type IN ('group', 'supergroup')
  AND EXISTS (
    SELECT 1 FROM messages AS message
    WHERE message.chat_id = chat.chat_id AND message.sender_type = 'user'
  )
ON CONFLICT (chat_id) DO UPDATE
SET needs_processing = TRUE, updated_at = NOW();
