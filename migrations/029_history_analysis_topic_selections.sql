-- Remember the most recently selected history topic per requester and chat.
-- Selections expire with their source topic catalog and never cross chat boundaries.
CREATE TABLE history_analysis_topic_selections (
  chat_id BIGINT NOT NULL,
  requester_user_id BIGINT NOT NULL,
  job_id UUID NOT NULL REFERENCES history_analysis_jobs(id) ON DELETE CASCADE,
  topic_number INTEGER NOT NULL CHECK (topic_number > 0),
  selected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (chat_id, requester_user_id)
);

CREATE INDEX idx_history_analysis_topic_selections_expiry
  ON history_analysis_topic_selections (expires_at);
