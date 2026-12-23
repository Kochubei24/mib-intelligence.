CREATE OR REPLACE FUNCTION enqueue_history_analysis_failure_notification()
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
