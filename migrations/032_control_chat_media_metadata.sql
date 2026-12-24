-- Keep only lightweight Telegram metadata in Postgres; media bytes stay on Telegram.
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS media_metadata JSONB;

ALTER TABLE messages
  DROP CONSTRAINT IF EXISTS messages_content_kind_check;

ALTER TABLE messages
  ADD CONSTRAINT messages_content_kind_check
  CHECK (content_kind = ANY (ARRAY['text'::text, 'caption'::text, 'media'::text]));
