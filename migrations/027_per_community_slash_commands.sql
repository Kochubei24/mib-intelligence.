-- Per-community slash-command controls.
-- Existing authorized groups retain their current behavior; new groups default to disabled.
ALTER TABLE authorized_chats
  ADD COLUMN IF NOT EXISTS slash_commands_enabled BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE authorized_chats
SET slash_commands_enabled = TRUE
WHERE slash_commands_enabled IS DISTINCT FROM TRUE;

ALTER TABLE control_audit_events
  DROP CONSTRAINT IF EXISTS control_audit_events_action_check;

ALTER TABLE control_audit_events
  ADD CONSTRAINT control_audit_events_action_check CHECK (action IN (
    'community_responses_paused',
    'community_responses_resumed',
    'community_slash_commands_enabled',
    'community_slash_commands_disabled',
    'manual_message_sent',
    'manual_message_failed',
    'manual_message_uncertain',
    'telegram_delivery_retried',
    'telegram_delivery_cancelled',
    'command_reply_updated',
    'control_session_revoked',
    'control_sessions_revoked',
    'global_setting_updated',
    'participant_profile_edited'
  ));
