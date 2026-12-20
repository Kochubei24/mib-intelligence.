-- Absolute processing and delivery deadlines are distinct from renewable execution leases.
-- Legacy active tasks receive deadlines based on their last durable stage transition;
-- new tasks set these values explicitly in application code.
ALTER TABLE mib_telegram_update_tasks
  ADD COLUMN processing_deadline_at TIMESTAMPTZ,
  ADD COLUMN delivery_deadline_at TIMESTAMPTZ,
  ADD COLUMN processing_lock_token TEXT;

UPDATE mib_telegram_update_tasks
   SET processing_deadline_at = created_at + INTERVAL '30 seconds',
       delivery_deadline_at = CASE
         WHEN status IN ('prepared', 'delivering')
           THEN COALESCE(next_attempt_at, updated_at) + INTERVAL '30 seconds'
         ELSE NULL
       END;

CREATE INDEX idx_mib_telegram_update_tasks_processing_deadline
  ON mib_telegram_update_tasks (processing_deadline_at)
  WHERE status = 'processing';

CREATE INDEX idx_mib_telegram_update_tasks_delivery_deadline
  ON mib_telegram_update_tasks (delivery_deadline_at)
  WHERE status IN ('prepared', 'delivering');

ALTER TABLE history_analysis_jobs
  ADD COLUMN telegram_update_id BIGINT REFERENCES mib_telegram_update_tasks(update_id) ON DELETE SET NULL,
  ADD COLUMN processing_deadline_at TIMESTAMPTZ,
  ADD COLUMN delivery_deadline_at TIMESTAMPTZ;

UPDATE history_analysis_jobs
   SET processing_deadline_at = created_at + INTERVAL '5 minutes',
       delivery_deadline_at = CASE
         WHEN status = 'sending'
           THEN COALESCE(delivery_deadline_at, send_claimed_at, updated_at) + INTERVAL '30 seconds'
         WHEN status = 'completed'
           THEN COALESCE(completed_at, updated_at) + INTERVAL '30 seconds'
         ELSE NULL
       END;

CREATE INDEX idx_history_analysis_jobs_telegram_update
  ON history_analysis_jobs (telegram_update_id)
  WHERE telegram_update_id IS NOT NULL;

CREATE INDEX idx_history_analysis_jobs_processing_deadline
  ON history_analysis_jobs (processing_deadline_at)
  WHERE status IN ('queued', 'running');

CREATE INDEX idx_history_analysis_jobs_delivery_deadline
  ON history_analysis_jobs (delivery_deadline_at)
  WHERE status IN ('completed', 'sending');
