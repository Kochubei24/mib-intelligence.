CREATE TABLE IF NOT EXISTS mib_gemini_request_queue_slots (
  slot_id INTEGER PRIMARY KEY,
  reservation_token TEXT UNIQUE,
  reserved_until TIMESTAMPTZ
);

INSERT INTO mib_gemini_request_queue_slots (slot_id)
SELECT generate_series(1, 5)
ON CONFLICT (slot_id) DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_mib_gemini_request_queue_reserved_until
  ON mib_gemini_request_queue_slots (reserved_until)
  WHERE reservation_token IS NOT NULL;
