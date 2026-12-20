ALTER TABLE mib_telegram_update_tasks
  ADD COLUMN next_attempt_at TIMESTAMPTZ;

CREATE INDEX idx_mib_telegram_update_tasks_due_recovery
  ON mib_telegram_update_tasks (next_attempt_at, lease_until, created_at)
  WHERE status IN ('prepared', 'delivering');
