-- Persist the single reaction selected by MIB for each message.
-- Telegram remains the source of truth; this column mirrors MIB's last choice.
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS bot_reaction_emoji TEXT;
