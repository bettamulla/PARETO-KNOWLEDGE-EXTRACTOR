-- Pareto Knowledge Extractor — library schema (PostgreSQL / Supabase)
-- The app creates this table automatically on first /api/library use
-- (ensureLibraryTable in api/extract.js). This file mirrors that DDL so
-- you can create/inspect it manually in the Supabase SQL Editor. Idempotent.
-- Connection: Supabase Project Settings -> Database -> Connection string
-- (use the Session/Transaction pooler URI as DATABASE_URL in Vercel).

CREATE TABLE IF NOT EXISTS extractions (
  id         BIGSERIAL PRIMARY KEY,
  filename   TEXT NOT NULL UNIQUE,
  genre      TEXT,
  subtype    TEXT,
  word_count INTEGER,
  chunks     INTEGER,
  text       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Keep newest first: newest extraction on top in the Library view.
CREATE INDEX IF NOT EXISTS idx_extractions_updated_at
  ON extractions (updated_at DESC);

-- ---------------------------------------------------------------------------
-- Queries the app runs (parameterized $1, $2, ... via node-postgres —
-- values are bound as $1, $2, ... never string-interpolated):
--
-- List library (metadata only):
--   SELECT filename, genre, subtype, word_count, chunks, created_at, updated_at
--   FROM extractions
--   ORDER BY updated_at DESC
--   LIMIT 50;
--
-- Read one extraction:
--   SELECT filename, genre, subtype, word_count, chunks, text, created_at, updated_at
--   FROM extractions
--   WHERE filename = $1;
--
-- Save / overwrite (upsert by filename):
--   INSERT INTO extractions (filename, genre, subtype, word_count, chunks, text)
--   VALUES ($1, $2, $3, $4, $5, $6)
--   ON CONFLICT (filename) DO UPDATE SET
--     genre      = EXCLUDED.genre,
--     subtype    = EXCLUDED.subtype,
--     word_count = EXCLUDED.word_count,
--     chunks     = EXCLUDED.chunks,
--     text       = EXCLUDED.text,
--     updated_at = now()
--   RETURNING filename, genre, subtype, word_count, chunks, created_at, updated_at;
--
-- Delete:
--   DELETE FROM extractions WHERE filename = $1 RETURNING filename;
--
-- Handy console checks:
--   SELECT filename, genre, word_count, updated_at FROM extractions ORDER BY updated_at DESC;
--   SELECT count(*) FROM extractions;
-- ---------------------------------------------------------------------------
