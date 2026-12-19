CREATE TABLE history_analysis_job_notifications (
  job_id UUID PRIMARY KEY REFERENCES history_analysis_jobs(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_history_analysis_job_notifications_due
  ON history_analysis_job_notifications(status, next_attempt_at, claimed_at);

CREATE FUNCTION enqueue_history_analysis_failure_notification()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status = 'failed'
     AND OLD.status IS DISTINCT FROM 'failed'
     AND COALESCE(current_setting('mib.suppress_history_job_failure_notification', true), '') <> 'on'
     AND COALESCE(NEW.error_code, '') NOT IN ('empty_history', 'workflow_start_failed') THEN
    INSERT INTO history_analysis_job_notifications (job_id)
    VALUES (NEW.id)
    ON CONFLICT (job_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_enqueue_history_analysis_failure_notification
AFTER UPDATE OF status ON history_analysis_jobs
FOR EACH ROW
EXECUTE FUNCTION enqueue_history_analysis_failure_notification();
