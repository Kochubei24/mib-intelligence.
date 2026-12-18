CREATE TABLE history_analysis_jobs (
  id UUID PRIMARY KEY,
  chat_id BIGINT NOT NULL REFERENCES chats(chat_id) ON DELETE CASCADE,
  request_message_id BIGINT NOT NULL,
  requester_user_id BIGINT REFERENCES users(user_id) ON DELETE SET NULL,
  question TEXT NOT NULL,
  is_creator BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'sending', 'sent', 'failed')),
  message_count INTEGER NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  reduction_levels INTEGER NOT NULL DEFAULT 0,
  workflow_run_id TEXT,
  result_text TEXT,
  error_code TEXT,
  send_claimed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  UNIQUE (chat_id, request_message_id)
);

CREATE INDEX idx_history_analysis_jobs_status
  ON history_analysis_jobs(status, created_at);

CREATE INDEX idx_history_analysis_jobs_stale
  ON history_analysis_jobs(status, updated_at);

CREATE TABLE history_analysis_job_messages (
  job_id UUID NOT NULL REFERENCES history_analysis_jobs(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  chat_id BIGINT NOT NULL,
  message_id BIGINT NOT NULL,
  PRIMARY KEY (job_id, ordinal),
  UNIQUE (job_id, chat_id, message_id),
  FOREIGN KEY (chat_id, message_id)
    REFERENCES messages(chat_id, message_id) ON DELETE CASCADE
);

CREATE INDEX idx_history_analysis_job_messages_source
  ON history_analysis_job_messages(chat_id, message_id);

CREATE TABLE history_analysis_job_summaries (
  job_id UUID NOT NULL REFERENCES history_analysis_jobs(id) ON DELETE CASCADE,
  level INTEGER NOT NULL,
  item_index INTEGER NOT NULL,
  message_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  source_parts JSONB NOT NULL DEFAULT '[]'::jsonb,
  summary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (job_id, level, item_index)
);

CREATE INDEX idx_history_analysis_job_summaries_level
  ON history_analysis_job_summaries(job_id, level, item_index);

CREATE FUNCTION invalidate_history_analysis_after_source_expiry()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('mib.skip_history_job_invalidation', true) = 'on' THEN
    RETURN OLD;
  END IF;

  UPDATE history_analysis_jobs
     SET status = CASE
           WHEN status IN ('queued', 'running') THEN 'failed'
           ELSE status
         END,
         error_code = CASE
           WHEN status IN ('queued', 'running') THEN 'source_history_changed'
           ELSE error_code
         END,
         result_text = CASE
           WHEN status IN ('queued', 'running') THEN NULL
           ELSE result_text
         END,
         question = '',
         updated_at = NOW()
   WHERE id = OLD.job_id
     AND (
       status IN ('queued', 'running') OR
       (status IN ('completed', 'sending', 'sent') AND question <> '')
     );

  IF FOUND THEN
    DELETE FROM history_analysis_job_summaries
     WHERE job_id = OLD.job_id;
  END IF;

  RETURN OLD;
END;
$$;

CREATE TRIGGER trg_invalidate_history_analysis_after_source_expiry
AFTER DELETE ON history_analysis_job_messages
FOR EACH ROW
EXECUTE FUNCTION invalidate_history_analysis_after_source_expiry();
