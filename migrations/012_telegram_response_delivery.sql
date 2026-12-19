ALTER TABLE mib_telegram_update_receipts
  ADD COLUMN response_delivered BOOLEAN NOT NULL DEFAULT FALSE;
