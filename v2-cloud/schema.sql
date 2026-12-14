-- Cloudflare D1 / SQLite schema for V2 Cloud Sync & Anonymized Wrong-Rate Stats
CREATE TABLE IF NOT EXISTS sync_profiles (
  sync_code TEXT PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS question_stats (
  bank TEXT NOT NULL,
  qid TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  wrongs INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (bank, qid)
);

CREATE INDEX IF NOT EXISTS idx_question_stats_bank_wrongs
  ON question_stats (bank, wrongs DESC, attempts DESC);
