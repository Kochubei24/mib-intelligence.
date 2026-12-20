CREATE TABLE IF NOT EXISTS control_sessions (
  session_id UUID PRIMARY KEY,
  user_id BIGINT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_control_sessions_active_user
  ON control_sessions (user_id, created_at DESC)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS control_global_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value JSONB NOT NULL,
  updated_by BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE control_audit_events
  DROP CONSTRAINT IF EXISTS control_audit_events_action_check;

ALTER TABLE control_audit_events
  ADD CONSTRAINT control_audit_events_action_check
  CHECK (action IN (
    'community_responses_paused',
    'community_responses_resumed',
    'manual_message_sent',
    'manual_message_failed',
    'manual_message_uncertain',
    'telegram_delivery_retried',
    'telegram_delivery_cancelled',
    'command_reply_updated',
    'control_session_revoked',
    'control_sessions_revoked',
    'global_setting_updated'
  ));
