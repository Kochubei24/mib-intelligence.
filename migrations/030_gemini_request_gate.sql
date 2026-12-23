CREATE TABLE IF NOT EXISTS mib_gemini_request_queue_slots (
  slot_id INTEGER PRIMARY KEY
);

INSERT INTO mib_gemini_request_queue_slots (slot_id)
SELECT generate_series(1, 5)
ON CONFLICT (slot_id) DO NOTHING;
