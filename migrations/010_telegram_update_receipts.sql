ALTER TABLE mib_ignored_telegram_updates
  RENAME TO mib_telegram_update_receipts;

ALTER INDEX idx_mib_ignored_telegram_updates_created_at
  RENAME TO idx_mib_telegram_update_receipts_created_at;

ALTER TABLE mib_telegram_update_receipts
  ADD COLUMN status TEXT NOT NULL DEFAULT 'ignored'
    CHECK (status IN ('processing', 'completed', 'ignored')),
  ADD COLUMN lease_until TIMESTAMPTZ,
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

