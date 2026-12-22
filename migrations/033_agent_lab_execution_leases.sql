-- Serialize Agent Lab runs without depending on session affinity from PgBouncer.
-- Expired leases can be atomically taken over; owner tokens fence stale releases.
CREATE TABLE IF NOT EXISTS agent_lab_execution_leases (
  lock_key TEXT PRIMARY KEY,
  owner_token UUID NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
