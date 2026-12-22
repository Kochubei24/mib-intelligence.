-- Agent Lab-only trigram index for typo-tolerant message search.
-- pg_trgm is a supported PostgreSQL extension and remains scoped to the lab schema.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS messages_research_trgm_idx
ON messages
USING GIN (lower(text) gin_trgm_ops)
WHERE text IS NOT NULL;
