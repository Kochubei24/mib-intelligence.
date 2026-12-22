-- Agent Lab-only full-text index for Russian/English chat-history research.
-- The exact-match path remains available for IDs, names, product codes and rare tokens.
CREATE INDEX IF NOT EXISTS messages_research_fts_idx
ON messages
USING GIN (
  (
    to_tsvector('russian', COALESCE(text, '')) ||
    to_tsvector('english', COALESCE(text, ''))
  )
)
WHERE text IS NOT NULL;
