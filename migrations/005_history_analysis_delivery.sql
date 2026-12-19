CREATE TABLE history_analysis_job_deliveries (
  job_id UUID NOT NULL REFERENCES history_analysis_jobs(id) ON DELETE CASCADE,
  part_index INTEGER NOT NULL CHECK (part_index >= 0),
  part_count INTEGER NOT NULL CHECK (part_count > 0),
  telegram_message_id BIGINT NOT NULL,
  delivered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (job_id, part_index),
  UNIQUE (job_id, telegram_message_id),
  CHECK (part_index < part_count)
);

ALTER TABLE history_analysis_jobs
  ADD COLUMN delivery_part_count INTEGER;
