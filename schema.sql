-- Pareto Book Extractor — library schema (PostgreSQL / Supabase)
-- The app creates this table automatically on first /api/library use
-- (ensureLibraryTable in api/extract.js). This file mirrors that DDL so
-- you can create/inspect it manually in the Supabase SQL Editor. Idempotent.
-- Connection: Supabase Project Settings -> Database -> Connection string
-- (use the Session/Transaction pooler URI as DATABASE_URL in Vercel).

CREATE TABLE IF NOT EXISTS extractions (
  id         BIGSERIAL PRIMARY KEY,
  user_id    UUID,              -- Supabase Auth user id; rows are account-scoped
  filename   TEXT NOT NULL,
  author     TEXT,
  genre      TEXT,
  subtype    TEXT,
  word_count INTEGER,
  chunks     INTEGER,
  read_position INTEGER DEFAULT 0,
  brief_meta TEXT,             -- JSON: { synthesis, concepts } for Brief
  text       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Migration for tables created before accounts existed (pre-user_id).
-- Idempotent; the app also runs this automatically on first library use.
ALTER TABLE extractions ADD COLUMN IF NOT EXISTS user_id UUID;
ALTER TABLE extractions ADD COLUMN IF NOT EXISTS read_position INTEGER DEFAULT 0;
ALTER TABLE extractions ADD COLUMN IF NOT EXISTS author TEXT;
ALTER TABLE extractions ADD COLUMN IF NOT EXISTS brief_meta TEXT;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint
             WHERE conname = 'extractions_filename_key'
               AND conrelid = 'extractions'::regclass) THEN
    ALTER TABLE extractions DROP CONSTRAINT extractions_filename_key;
  END IF;
END $$;

-- One row per (account, filename): re-extracting overwrites your copy only.
-- (Pre-account rows keep user_id NULL: invisible in the DB view, but their
--  on-device copies remain and sync up once re-saved while signed in.)

-- One row per (account, filename): re-extracting overwrites your copy only.
CREATE UNIQUE INDEX IF NOT EXISTS idx_extractions_user_filename
  ON extractions (user_id, filename);

-- Keep newest first: newest extraction on top in the Library view.
CREATE INDEX IF NOT EXISTS idx_extractions_updated_at
  ON extractions (updated_at DESC);

-- ---------------------------------------------------------------------------
-- Queries the app runs (parameterized $1, $2, ... via node-postgres —
-- values are bound as $1, $2, ... never string-interpolated):
--
-- List library (metadata only, signed-in account):
--   SELECT filename, genre, subtype, word_count, chunks, read_position, created_at, updated_at
--   FROM extractions
--   WHERE user_id = $1
--   ORDER BY updated_at DESC
--   LIMIT 50;
--
-- Read one extraction:
--   SELECT filename, genre, subtype, word_count, chunks, read_position, text, created_at, updated_at
--   FROM extractions
--   WHERE user_id = $1 AND filename = $2;
--
-- Save / overwrite (upsert per account + filename):
--   INSERT INTO extractions (user_id, filename, genre, subtype, word_count, chunks, read_position, text)
--   VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
--   ON CONFLICT (user_id, filename) DO UPDATE SET
--     genre      = EXCLUDED.genre,
--     subtype    = EXCLUDED.subtype,
--     word_count = EXCLUDED.word_count,
--     chunks     = EXCLUDED.chunks,
--     read_position = EXCLUDED.read_position,
--     text       = EXCLUDED.text,
--     updated_at = now()
--   RETURNING filename, genre, subtype, word_count, chunks, read_position, created_at, updated_at;
--
-- Delete:
--   DELETE FROM extractions WHERE user_id = $1 AND filename = $2 RETURNING filename;
--
-- Handy console checks:
--   SELECT filename, genre, word_count, updated_at FROM extractions ORDER BY updated_at DESC;
--   SELECT count(*) FROM extractions;
-- ---------------------------------------------------------------------------
