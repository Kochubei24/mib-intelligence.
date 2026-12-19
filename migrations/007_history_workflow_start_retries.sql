ALTER TABLE history_analysis_jobs
  ADD COLUMN workflow_start_attempts INTEGER NOT NULL DEFAULT 0
    CHECK (workflow_start_attempts >= 0),
  ADD COLUMN workflow_start_next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX idx_history_analysis_workflow_start_recovery
  ON history_analysis_jobs (workflow_start_next_attempt_at, created_at)
  WHERE status IN ('queued', 'running') AND workflow_run_id IS NULL;
