-- Durable operational journal for the Creator Control Center.
-- Event rows intentionally contain metadata only: no message text, request text,
-- Gemini output, Telegram payloads, or raw provider errors.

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
    'telegram_delivery_cancelled'
  ));

CREATE TABLE mib_operation_events (
  id BIGSERIAL PRIMARY KEY,
  event_source TEXT NOT NULL CHECK (
    event_source IN ('telegram_update', 'history_job', 'history_notification', 'control')
  ),
  entity_id TEXT NOT NULL,
  chat_id BIGINT,
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  attempt_count INTEGER,
  progress_completed INTEGER,
  progress_total INTEGER,
  scheduled_at TIMESTAMPTZ,
  has_error BOOLEAN NOT NULL DEFAULT FALSE,
  actor_telegram_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_mib_operation_events_created
  ON mib_operation_events (created_at DESC, id DESC);

CREATE INDEX idx_mib_operation_events_chat_created
  ON mib_operation_events (chat_id, created_at DESC, id DESC);

CREATE INDEX idx_mib_operation_events_source_entity
  ON mib_operation_events (event_source, entity_id, id DESC);

-- Preserve the existing Creator action history in the unified event stream.
INSERT INTO mib_operation_events (
  event_source, entity_id, chat_id, event_type, has_error, actor_telegram_id, created_at
)
SELECT
  'control',
  id::text,
  chat_id,
  action,
  action IN ('manual_message_failed', 'manual_message_uncertain'),
  actor_telegram_id,
  created_at
FROM control_audit_events
ORDER BY id ASC;

CREATE OR REPLACE FUNCTION log_mib_telegram_update_event()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $mib$
DECLARE
  event_kind TEXT;
  previous_status TEXT;
  total_parts INTEGER;
BEGIN
  IF TG_OP = 'INSERT' THEN
    event_kind := 'task_created';
  ELSE
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      event_kind := 'status_changed';
    ELSIF NEW.next_part_index IS DISTINCT FROM OLD.next_part_index THEN
      event_kind := 'delivery_progress';
    ELSIF NEW.next_attempt_at IS DISTINCT FROM OLD.next_attempt_at
      AND NEW.next_attempt_at IS NOT NULL THEN
      event_kind := 'retry_scheduled';
    ELSIF NEW.attempt_count IS DISTINCT FROM OLD.attempt_count THEN
      event_kind := 'attempt_incremented';
    ELSE
      RETURN NEW;
    END IF;
    previous_status := OLD.status;
  END IF;

  IF NEW.response_parts IS NOT NULL THEN
    total_parts := jsonb_array_length(NEW.response_parts);
  ELSIF TG_OP = 'UPDATE' AND OLD.response_parts IS NOT NULL THEN
    total_parts := jsonb_array_length(OLD.response_parts);
  END IF;

  INSERT INTO mib_operation_events (
    event_source, entity_id, chat_id, event_type, from_status, to_status,
    attempt_count, progress_completed, progress_total, scheduled_at, has_error
  ) VALUES (
    'telegram_update',
    NEW.update_id::text,
    NEW.chat_id,
    event_kind,
    previous_status,
    NEW.status,
    NEW.attempt_count,
    NEW.next_part_index,
    total_parts,
    NEW.next_attempt_at,
    NEW.last_error IS NOT NULL
  );

  RETURN NEW;
END;
$mib$;

CREATE TRIGGER trg_log_mib_telegram_update_event
AFTER INSERT OR UPDATE OF status, attempt_count, next_part_index, next_attempt_at
ON mib_telegram_update_tasks
FOR EACH ROW
EXECUTE FUNCTION log_mib_telegram_update_event();

CREATE OR REPLACE FUNCTION log_mib_history_job_event()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $mib$
DECLARE
  event_kind TEXT;
  previous_status TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    event_kind := 'job_created';
  ELSE
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      event_kind := 'status_changed';
    ELSIF NEW.workflow_start_attempts IS DISTINCT FROM OLD.workflow_start_attempts THEN
      event_kind := 'workflow_start_attempted';
    ELSIF NEW.workflow_start_next_attempt_at IS DISTINCT FROM OLD.workflow_start_next_attempt_at THEN
      event_kind := 'retry_scheduled';
    ELSE
      RETURN NEW;
    END IF;
    previous_status := OLD.status;
  END IF;

  INSERT INTO mib_operation_events (
    event_source, entity_id, chat_id, event_type, from_status, to_status,
    attempt_count, scheduled_at, has_error
  ) VALUES (
    'history_job',
    NEW.id::text,
    NEW.chat_id,
    event_kind,
    previous_status,
    NEW.status,
    NEW.workflow_start_attempts,
    NEW.workflow_start_next_attempt_at,
    NEW.error_code IS NOT NULL
  );

  RETURN NEW;
END;
$mib$;

CREATE TRIGGER trg_log_mib_history_job_event
AFTER INSERT OR UPDATE OF status, workflow_start_attempts, workflow_start_next_attempt_at
ON history_analysis_jobs
FOR EACH ROW
EXECUTE FUNCTION log_mib_history_job_event();

CREATE OR REPLACE FUNCTION log_mib_history_delivery_part_event()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $mib$
DECLARE
  job_chat_id BIGINT;
BEGIN
  SELECT chat_id INTO job_chat_id
  FROM history_analysis_jobs
  WHERE id = NEW.job_id;

  INSERT INTO mib_operation_events (
    event_source, entity_id, chat_id, event_type,
    progress_completed, progress_total
  ) VALUES (
    'history_job',
    NEW.job_id::text,
    job_chat_id,
    'result_part_delivered',
    NEW.part_index + 1,
    NEW.part_count
  );

  RETURN NEW;
END;
$mib$;

CREATE TRIGGER trg_log_mib_history_delivery_part_event
AFTER INSERT ON history_analysis_job_deliveries
FOR EACH ROW
EXECUTE FUNCTION log_mib_history_delivery_part_event();

CREATE OR REPLACE FUNCTION log_mib_history_notification_event()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $mib$
DECLARE
  event_kind TEXT;
  previous_status TEXT;
  job_chat_id BIGINT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    event_kind := 'notification_created';
  ELSE
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      event_kind := 'status_changed';
    ELSIF NEW.attempts IS DISTINCT FROM OLD.attempts THEN
      event_kind := 'attempt_incremented';
    ELSIF NEW.next_attempt_at IS DISTINCT FROM OLD.next_attempt_at THEN
      event_kind := 'retry_scheduled';
    ELSE
      RETURN NEW;
    END IF;
    previous_status := OLD.status;
  END IF;

  SELECT chat_id INTO job_chat_id
  FROM history_analysis_jobs
  WHERE id = NEW.job_id;

  INSERT INTO mib_operation_events (
    event_source, entity_id, chat_id, event_type, from_status, to_status,
    attempt_count, scheduled_at, has_error
  ) VALUES (
    'history_notification',
    NEW.job_id::text,
    job_chat_id,
    event_kind,
    previous_status,
    NEW.status,
    NEW.attempts,
    NEW.next_attempt_at,
    NEW.last_error IS NOT NULL
  );

  RETURN NEW;
END;
$mib$;

CREATE TRIGGER trg_log_mib_history_notification_event
AFTER INSERT OR UPDATE OF status, attempts, next_attempt_at
ON history_analysis_job_notifications
FOR EACH ROW
EXECUTE FUNCTION log_mib_history_notification_event();

CREATE OR REPLACE FUNCTION log_mib_control_audit_event()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $mib$
BEGIN
  INSERT INTO mib_operation_events (
    event_source, entity_id, chat_id, event_type,
    has_error, actor_telegram_id, created_at
  ) VALUES (
    'control',
    NEW.id::text,
    NEW.chat_id,
    NEW.action,
    NEW.action IN ('manual_message_failed', 'manual_message_uncertain'),
    NEW.actor_telegram_id,
    NEW.created_at
  );

  RETURN NEW;
END;
$mib$;

CREATE TRIGGER trg_log_mib_control_audit_event
AFTER INSERT ON control_audit_events
FOR EACH ROW
EXECUTE FUNCTION log_mib_control_audit_event();
