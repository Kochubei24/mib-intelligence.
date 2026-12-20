CREATE TABLE IF NOT EXISTS participant_profile_revisions (
  revision_id BIGSERIAL PRIMARY KEY,
  chat_id BIGINT NOT NULL REFERENCES chats(chat_id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  profile_snapshot JSONB NOT NULL,
  change_source TEXT NOT NULL CHECK (change_source IN (
    'baseline',
    'memory_analysis',
    'creator_edit',
    'blocked_cleanup'
  )),
  changed_by BIGINT,
  change_note TEXT NOT NULL DEFAULT '' CHECK (char_length(change_note) <= 240),
  change_summary JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (chat_id, user_id, revision),
  CHECK (
    (change_source = 'creator_edit' AND changed_by IS NOT NULL) OR
    (change_source <> 'creator_edit' AND changed_by IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_participant_profile_revisions_history
  ON participant_profile_revisions (chat_id, user_id, revision DESC);

-- Preserve the currently known state as the starting point for revision history.
INSERT INTO participant_profile_revisions (
  chat_id, user_id, revision, profile_snapshot, change_source, change_note, created_at
)
SELECT
  chat_id,
  user_id,
  revision,
  profile,
  'baseline',
  'Исходная редакция на момент включения истории изменений',
  updated_at
FROM participant_profiles
ON CONFLICT (chat_id, user_id, revision) DO NOTHING;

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
    'global_setting_updated',
    'participant_profile_edited'
  ));
