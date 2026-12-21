-- Short-lived, per-requester topic catalogs for interactive history analysis.
-- Topic details are precomputed in the history Workflow and are selectable only
-- after every catalog message has been durably delivered to Telegram.
ALTER TABLE history_analysis_jobs
  ADD COLUMN analysis_mode TEXT NOT NULL DEFAULT 'full_report'
    CHECK (analysis_mode IN ('full_report', 'topic_catalog')),
  ADD COLUMN topic_catalog JSONB,
  ADD COLUMN topic_catalog_expires_at TIMESTAMPTZ;

CREATE INDEX idx_history_analysis_topic_catalog_sessions
  ON history_analysis_jobs (chat_id, requester_user_id, created_at DESC)
  WHERE status = 'sent' AND topic_catalog IS NOT NULL;
