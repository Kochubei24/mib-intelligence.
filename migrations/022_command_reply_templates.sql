-- Creator-editable command response templates. The command router and permissions remain code-owned.
CREATE TABLE command_reply_templates (
  command_key TEXT PRIMARY KEY,
  template TEXT NOT NULL,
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
    'command_reply_updated'
  ));
