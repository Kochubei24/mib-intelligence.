CREATE TABLE IF NOT EXISTS mib_ignored_telegram_updates (
  update_id BIGINT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mib_ignored_telegram_updates_created_at
  ON mib_ignored_telegram_updates (created_at);
