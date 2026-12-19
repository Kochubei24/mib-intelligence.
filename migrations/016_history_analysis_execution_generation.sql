ALTER TABLE history_analysis_jobs
  ADD COLUMN execution_generation BIGINT NOT NULL DEFAULT 1;

ALTER TABLE history_analysis_jobs
  ADD CONSTRAINT history_analysis_jobs_execution_generation_positive
  CHECK (execution_generation >= 1);
