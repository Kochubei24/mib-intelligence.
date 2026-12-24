-- Store Telegram file references and descriptors, never the media bytes.
-- The chat console proxies downloads from Telegram through an authenticated route.
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS media_metadata JSONB;
