-- Each authorized group has an explicit interaction-observation boundary.
-- Telegram message dates have one-second precision, so the boundary is rounded
-- forward to the next whole second. Older periods are outside the journal's coverage.
CREATE TABLE IF NOT EXISTS participant_interaction_journal_state (
  chat_id BIGINT PRIMARY KEY REFERENCES authorized_chats(chat_id) ON UPDATE CASCADE ON DELETE CASCADE,
  started_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO participant_interaction_journal_state (chat_id, started_at)
SELECT chat_id, date_trunc('second', NOW()) + INTERVAL '1 second' FROM authorized_chats
ON CONFLICT (chat_id) DO NOTHING;

CREATE OR REPLACE FUNCTION start_participant_interaction_journal_for_authorized_chat()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $mib_journal$
BEGIN
  INSERT INTO participant_interaction_journal_state (chat_id, started_at, updated_at)
  VALUES (NEW.chat_id, date_trunc('second', NEW.authorized_at::timestamptz) + INTERVAL '1 second', NOW())
  ON CONFLICT (chat_id) DO UPDATE SET
    started_at = EXCLUDED.started_at,
    updated_at = NOW();
  RETURN NEW;
END;
$mib_journal$;

DROP TRIGGER IF EXISTS trg_start_participant_interaction_journal ON authorized_chats;
CREATE TRIGGER trg_start_participant_interaction_journal
AFTER INSERT ON authorized_chats
FOR EACH ROW EXECUTE FUNCTION start_participant_interaction_journal_for_authorized_chat();

-- Durable, text-free evidence of explicit user-to-user Telegram replies.
-- Source message IDs deliberately have no FK to messages: ordinary retention
-- may remove message text while the observed reply edge remains historically true.
CREATE TABLE IF NOT EXISTS participant_interaction_events (
  chat_id BIGINT NOT NULL REFERENCES chats(chat_id) ON UPDATE CASCADE ON DELETE CASCADE,
  source_message_id BIGINT NOT NULL,
  target_message_id BIGINT NOT NULL,
  actor_user_id BIGINT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  target_user_id BIGINT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  occurred_at TIMESTAMPTZ NOT NULL,
  interaction_type TEXT NOT NULL DEFAULT 'telegram_reply'
    CHECK (interaction_type = 'telegram_reply'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chat_id, source_message_id, interaction_type),
  CHECK (actor_user_id <> target_user_id)
);

CREATE INDEX IF NOT EXISTS idx_participant_interaction_events_directed
  ON participant_interaction_events (chat_id, actor_user_id, target_user_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_participant_interaction_events_reverse
  ON participant_interaction_events (chat_id, target_user_id, actor_user_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_participant_interaction_events_source
  ON participant_interaction_events (chat_id, source_message_id);

-- Blocking a participant permanently removes their interaction evidence.
CREATE OR REPLACE FUNCTION purge_blocked_participant_interaction_events()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  DELETE FROM participant_interaction_events
  WHERE actor_user_id = NEW.user_id OR target_user_id = NEW.user_id;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_purge_blocked_participant_interaction_events ON blocked_users;
CREATE TRIGGER trg_purge_blocked_participant_interaction_events
AFTER INSERT OR UPDATE ON blocked_users
FOR EACH ROW EXECUTE FUNCTION purge_blocked_participant_interaction_events();

-- Apply the same exclusion to any blocks that existed before this migration.
DELETE FROM participant_interaction_events AS event
WHERE EXISTS (
  SELECT 1 FROM blocked_users AS blocked
  WHERE blocked.user_id IN (event.actor_user_id, event.target_user_id)
);
