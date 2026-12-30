-- Knowledge base and ticket log for the triage agent (PostgreSQL 15+ with pgvector).
-- Applied by `npm run db:load`. :dim is replaced with the embedding model's dimension.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS kb_categories (
  code  text PRIMARY KEY,          -- '01' .. '10', plus '00' for general imports
  name  text NOT NULL
);

CREATE TABLE IF NOT EXISTS kb_cases (
  id          text PRIMARY KEY,    -- SF-04-001
  kba         text,
  category    text NOT NULL REFERENCES kb_categories(code),
  module      text,
  subject     text NOT NULL,
  symptoms    text NOT NULL,
  cause       text,
  fix         text NOT NULL,
  url         text,
  embedding   vector(:dim),        -- embedding of subject + symptoms + cause
  embed_model text,                -- model that produced the embedding
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- The CSV loader manages source cases only. Apply this also to existing databases.
ALTER TABLE kb_cases ADD COLUMN IF NOT EXISTS imported boolean NOT NULL DEFAULT false;

-- Approximate nearest-neighbour index for cosine distance
CREATE INDEX IF NOT EXISTS kb_cases_embedding_hnsw ON kb_cases USING hnsw (embedding vector_cosine_ops);

CREATE TABLE IF NOT EXISTS tickets (
  id          bigserial PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now(),
  text        text NOT NULL,
  raised_by   text,
  mode        text,                -- 'RAG' or 'Retrieval only'
  decision    text,                -- auto | review | escalate | blocked
  confidence  int,
  priority    text,
  case_ids    text[],              -- cases cited in the answer
  feedback    text                 -- Resolved | Wrong answer | Escalated
);
CREATE INDEX IF NOT EXISTS tickets_created_at ON tickets (created_at DESC);

-- Gate 1 review queue and live monitor (see backend/src/gate1-feedback.js, which also creates these tables
-- when the server starts). gate1_feedback holds tickets where a person disagreed with Gate 1, one
-- row per wording (text_key = sha256 of the normalised text); an administrator labels or dismisses
-- them, and labelled rows go into the next retrain. gate1_daily counts Gate 1 decisions per day and
-- model (the model is gate1.joblib's modification time) without storing ticket text.
CREATE TABLE IF NOT EXISTS gate1_feedback (
  id          bigserial PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_seen   timestamptz NOT NULL DEFAULT now(),
  text        text NOT NULL,
  text_key    text NOT NULL UNIQUE,
  predicted   text NOT NULL,       -- Gate 1's label when the disagreement was recorded
  probability real NOT NULL,
  signal      text NOT NULL,       -- proceed_anyway | wrong_answer | escalated | flagged_nonsense | flagged_unsafe | admin_report
  ticket_id   bigint,
  hits        int NOT NULL DEFAULT 1,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'labelled', 'dismissed')),
  label       text CHECK (label IN ('genuine', 'unrelated', 'nonsense', 'unsafe')),
  reviewed_by text,
  reviewed_at timestamptz,
  trained_at  timestamptz          -- set once a retrain has used the label; cleared when the label changes
);
CREATE INDEX IF NOT EXISTS gate1_feedback_status ON gate1_feedback (status, last_seen DESC);
CREATE TABLE IF NOT EXISTS gate1_daily (
  day   date NOT NULL,
  model text NOT NULL,
  label text NOT NULL,
  n     int  NOT NULL DEFAULT 0,
  PRIMARY KEY (day, model, label)
);

-- Accounts (see backend/src/users.js, which also creates this table when the server starts).
-- password_hash holds "scrypt$N$r$p$<salt>$<hash>": a random salt per user, never the password.
-- verified is set by an administrator on /admin. It restricts nothing yet.
CREATE TABLE IF NOT EXISTS users (
  id            bigserial PRIMARY KEY,
  username      text NOT NULL,
  role          text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  password_hash text NOT NULL,
  verified      boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_username_key ON users (lower(username));
