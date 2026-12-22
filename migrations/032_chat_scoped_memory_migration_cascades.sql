-- Keep post-019 chat-scoped memory records attached when Telegram changes a group ID.
-- These tables were created after migration 019 configured the original chat FK cascades.
ALTER TABLE participant_profile_revisions
  DROP CONSTRAINT IF EXISTS participant_profile_revisions_chat_id_fkey;
ALTER TABLE participant_profile_revisions
  ADD CONSTRAINT participant_profile_revisions_chat_id_fkey
  FOREIGN KEY (chat_id) REFERENCES chats(chat_id)
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE daily_learning_chat_snapshots
  DROP CONSTRAINT IF EXISTS daily_learning_chat_snapshots_chat_id_fkey;
ALTER TABLE daily_learning_chat_snapshots
  ADD CONSTRAINT daily_learning_chat_snapshots_chat_id_fkey
  FOREIGN KEY (chat_id) REFERENCES authorized_chats(chat_id)
  ON DELETE CASCADE ON UPDATE CASCADE;
