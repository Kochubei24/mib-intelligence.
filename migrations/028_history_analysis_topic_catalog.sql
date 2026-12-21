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

-- Invalidate an unsent catalog whenever any retained source message expires.
CREATE OR REPLACE FUNCTION invalidate_history_analysis_after_source_expiry()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('mib.skip_history_job_invalidation', true) = OLD.job_id::text THEN
    RETURN OLD;
  END IF;

  UPDATE history_analysis_jobs
     SET status = 'failed',
         error_code = 'source_history_changed',
         result_text = NULL,
         question = '',
         send_claimed_at = NULL,
         topic_catalog = NULL,
         topic_catalog_expires_at = NULL,
         send_claimed_at = NULL,
         updated_at = NOW()
   WHERE id = OLD.job_id
     AND status IN ('queued', 'running', 'completed', 'sending');

  IF FOUND THEN
    DELETE FROM history_analysis_job_summaries
     WHERE job_id = OLD.job_id;
  END IF;

  RETURN OLD;
END;
$$;
