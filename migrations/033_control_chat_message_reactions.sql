-- Persist the single reaction selected by MIB for each message.
-- Telegram remains the source of truth; this column mirrors MIB's last choice.
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS bot_reaction_emoji TEXT;

-- Extend the Creator audit vocabulary without modifying the already-applied
-- baseline migration. Only reaction metadata is recorded.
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
    'manual_message_reaction_set',
    'manual_message_reaction_cleared',
    'telegram_delivery_retried',
    'telegram_delivery_cancelled'
  ));
