ALTER TABLE authorized_chats
  ADD COLUMN IF NOT EXISTS responses_paused BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS control_audit_events (
  id BIGSERIAL PRIMARY KEY,
  actor_telegram_id BIGINT NOT NULL,
  chat_id BIGINT,
  action TEXT NOT NULL CHECK (action IN (
    'community_responses_paused',
    'community_responses_resumed',
    'manual_message_sent',
    'manual_message_failed',
    'manual_message_uncertain'
  )),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_control_audit_events_created_at
  ON control_audit_events (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_control_audit_events_chat_created
  ON control_audit_events (chat_id, created_at DESC);

-- Idempotency records prevent a duplicate send when a browser loses the
-- acknowledgement after Telegram may already have accepted the message.
-- Message text is intentionally not copied into this control table.
CREATE TABLE IF NOT EXISTS mib_control_message_requests (
  request_id UUID PRIMARY KEY,
  chat_id BIGINT NOT NULL,
  actor_telegram_id BIGINT NOT NULL,
  text_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'failed', 'uncertain')),
  telegram_message_id BIGINT,
  last_error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mib_control_message_requests_updated_at
  ON mib_control_message_requests (updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_mib_control_message_requests_sending_chat
  ON mib_control_message_requests (chat_id, created_at DESC)
  WHERE status = 'sending';
