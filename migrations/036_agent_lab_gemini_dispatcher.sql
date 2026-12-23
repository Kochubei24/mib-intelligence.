-- Shared Gemini request gate for Agent Lab Preview only.
-- No prompt or message content is stored; this table contains timing and usage telemetry.
CREATE TABLE IF NOT EXISTS agent_lab_gemini_dispatch_requests (
  request_id UUID PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('queued', 'active', 'completed', 'failed', 'abandoned')),
  stage TEXT NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  lease_expires_at TIMESTAMPTZ,
  estimated_input_tokens INTEGER NOT NULL CHECK (estimated_input_tokens >= 0),
  actual_input_tokens INTEGER CHECK (actual_input_tokens IS NULL OR actual_input_tokens >= 0),
  queue_wait_ms INTEGER CHECK (queue_wait_ms IS NULL OR queue_wait_ms >= 0),
  latency_ms INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
  provider_status INTEGER,
  concurrent_at_start INTEGER CHECK (concurrent_at_start IS NULL OR concurrent_at_start >= 1)
);

CREATE INDEX IF NOT EXISTS agent_lab_gemini_dispatch_queue_idx
ON agent_lab_gemini_dispatch_requests (requested_at, request_id)
WHERE status = 'queued';

CREATE INDEX IF NOT EXISTS agent_lab_gemini_dispatch_active_idx
ON agent_lab_gemini_dispatch_requests (lease_expires_at)
WHERE status = 'active';

CREATE INDEX IF NOT EXISTS agent_lab_gemini_dispatch_started_idx
ON agent_lab_gemini_dispatch_requests (started_at)
WHERE started_at IS NOT NULL;
