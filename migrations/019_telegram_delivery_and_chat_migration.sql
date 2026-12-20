-- Preserve delivery payloads when Telegram permanently rejects a prepared response.
ALTER TABLE mib_telegram_update_tasks
  DROP CONSTRAINT mib_telegram_update_tasks_status_check;
ALTER TABLE mib_telegram_update_tasks
  ADD CONSTRAINT mib_telegram_update_tasks_status_check
  CHECK (status IN ('processing', 'prepared', 'delivering', 'blocked', 'completed', 'failed', 'ignored'));

-- When Telegram upgrades a basic group to a supergroup, one parent key update
-- carries chat-scoped child rows with it in the same PostgreSQL transaction.
DO $mib$
DECLARE
  item RECORD;
  old_constraint TEXT;
BEGIN
  FOR item IN
    SELECT * FROM (VALUES
      ('messages', 'chats'),
      ('chat_daily_stats', 'chats'),
      ('user_daily_stats', 'chats'),
      ('memory_topics', 'chats'),
      ('memory_topic_messages', 'memory_topics'),
      ('memory_topic_messages', 'messages'),
      ('chat_memory_state', 'chats'),
      ('history_analysis_jobs', 'chats'),
      ('history_analysis_job_messages', 'messages'),
      ('participant_profiles', 'chats'),
      ('chat_personality_memory_state', 'chats')
    ) AS relations(child_table, parent_table)
  LOOP
    SELECT constraint_row.conname INTO old_constraint
    FROM pg_constraint AS constraint_row
    WHERE constraint_row.contype = 'f'
      AND constraint_row.conrelid = to_regclass('public.' || item.child_table)
      AND constraint_row.confrelid = to_regclass('public.' || item.parent_table)
    LIMIT 1;

    IF old_constraint IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', item.child_table, old_constraint);
    END IF;
    old_constraint := NULL;
  END LOOP;
END;
$mib$;

ALTER TABLE messages ADD CONSTRAINT messages_chat_id_fkey
  FOREIGN KEY (chat_id) REFERENCES chats(chat_id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE chat_daily_stats ADD CONSTRAINT chat_daily_stats_chat_id_fkey
  FOREIGN KEY (chat_id) REFERENCES chats(chat_id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE user_daily_stats ADD CONSTRAINT user_daily_stats_chat_id_fkey
  FOREIGN KEY (chat_id) REFERENCES chats(chat_id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE memory_topics ADD CONSTRAINT memory_topics_chat_id_fkey
  FOREIGN KEY (chat_id) REFERENCES chats(chat_id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE memory_topic_messages ADD CONSTRAINT memory_topic_messages_chat_id_topic_id_fkey
  FOREIGN KEY (chat_id, topic_id) REFERENCES memory_topics(chat_id, id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE memory_topic_messages ADD CONSTRAINT memory_topic_messages_chat_id_message_id_fkey
  FOREIGN KEY (chat_id, message_id) REFERENCES messages(chat_id, message_id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE chat_memory_state ADD CONSTRAINT chat_memory_state_chat_id_fkey
  FOREIGN KEY (chat_id) REFERENCES chats(chat_id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE history_analysis_jobs ADD CONSTRAINT history_analysis_jobs_chat_id_fkey
  FOREIGN KEY (chat_id) REFERENCES chats(chat_id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE history_analysis_job_messages ADD CONSTRAINT history_analysis_job_messages_chat_id_message_id_fkey
  FOREIGN KEY (chat_id, message_id) REFERENCES messages(chat_id, message_id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE participant_profiles ADD CONSTRAINT participant_profiles_chat_id_fkey
  FOREIGN KEY (chat_id) REFERENCES chats(chat_id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE chat_personality_memory_state ADD CONSTRAINT chat_personality_memory_state_chat_id_fkey
  FOREIGN KEY (chat_id) REFERENCES chats(chat_id) ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE mib_telegram_chat_migrations (
  old_chat_id BIGINT PRIMARY KEY,
  new_chat_id BIGINT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  CHECK (old_chat_id <> new_chat_id)
);
CREATE INDEX idx_mib_telegram_chat_migrations_pending
  ON mib_telegram_chat_migrations (updated_at) WHERE status = 'pending';
