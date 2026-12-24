-- Persist the single reaction selected by MIB for each message.
-- Telegram remains the source of truth; this column mirrors MIB's last choice.
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS bot_reaction_emoji TEXT;

-- Preserve the complete Creator audit vocabulary from migration 027 and
-- extend it with message reaction events.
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
    'participant_profile_edited',
    'manual_message_reaction_set',
    'manual_message_reaction_cleared'
  ));
